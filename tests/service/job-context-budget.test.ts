import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { codingInputBudget, CodingContextRejected, requireCodingInput } from "../../src/service/pi-coding-context.ts";
import { configureGo } from "../../src/service/live-profiles.ts";
import { goModelIdSchema, qualifiedGoDescriptor, type GoModelId } from "../../src/service/go-models.ts";
import { appendCodingOwnerMessage, appendCodingReference, createCodingCheckpoint, settleCodingTool, parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { createCodingEpisodeReference } from "../../src/service/pi-coding-episode-reference.ts";
import { planCodingSettlement } from "../../src/service/pi-coding-capacity.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { createCodingReference } from "../../src/service/pi-coding-references.ts";
import { codingJobWorkflowId } from "../../src/service/job-workflow-protocol.ts";
import { runCodingSummary } from "../../src/service/pi-coding-summary.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { WatchModelRefused } from "../../src/service/job-watch-limit.ts";

async function goFixture(modelId: GoModelId, proposeTool = false, ownerQuestions = 0) {
  const jobId = randomUUID();
  const requests: Array<{ method: string; url: string; body: string; session: string | null }> = [];
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init), body = await request.text();
    requests.push({ method: request.method, url: request.url, body, session: request.headers.get("x-opencode-session") });
    if (request.method === "GET") return Response.json({ data: [{ id: modelId }] });
    const tool = (proposeTool || ownerQuestions > 0) && requests.filter(request => request.method === "POST").length === 1;
    const calls = ownerQuestions ? Array.from({ length: ownerQuestions }, (_, index) => ({ index, id: `context-question-${index}`, type: "function",
      function: { name: "ask_owner", arguments: JSON.stringify({ question: "\u0001".repeat(4096) }) } })) : [{ index: 0, id: "context-read", type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: "source.txt" }) } }];
    const frame = { id: "offline-context-fixture", object: "chat.completion.chunk", created: 1, model: modelId,
      choices: [{ index: 0, delta: tool ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: "Fixture reply." },
        finish_reason: tool ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } };
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const profile = { ...await configureGo("synthetic-fixture-key", transport, modelId, codingJobWorkflowId(jobId)),
    instructions: "Owner instructions: preserve e\u0301 and é.\nMemory reference: 🪶\u0000 remains data." };
  const checkpoint = appendCodingOwnerMessage(createCodingCheckpoint({ jobId, episodeId: randomUUID(),
    model: { api: profile.model.api, provider: profile.model.provider, id: profile.model.id } }),
    { commandId: randomUUID(), timestamp: 1, text: "Inspect the workspace. Keep \u0000 exact." });
  const input = { checkpoint, segmentId: randomUUID(), signal: new AbortController().signal };
  return { profile, requests, input };
}

test("repair budget refusal at either actual Go input boundary sends no model POST",async t=>{
  for(const id of goModelIdSchema.options)for(const stage of ["rendered","payload"] as const)await t.test(`${id} ${stage}`,async()=>{
    const f=await goFixture(id),observed:string[]=[],refusal=new WatchModelRefused({cycleId:randomUUID(),reason:"token_limit"});
    await assert.rejects(runCodingPiSegment({...f.input,onCodingInput:async budget=>{
      observed.push(budget.stage);assert.ok(budget.inputBytes>0);assert.ok(budget.responseTokens>0);
      if(budget.stage===stage)throw refusal;
    }},f.profile),error=>error===refusal);
    assert.deepEqual(observed,stage==="rendered"?["rendered"]:["rendered","payload"]);
    assert.equal(f.requests.filter(request=>request.method==="POST").length,0);
  });
});

test("episode summaries cannot bypass a repair refusal at either model input boundary",async t=>{
  for(const stage of ["rendered","payload"] as const)await t.test(stage,async()=>{
    const f=await goFixture(goModelIdSchema.options[0]),checkpoint=f.input.checkpoint,referenceText=JSON.stringify({checkpoint,instructions:f.profile.instructions});
    const request={jobId:checkpoint.jobId,episodeId:checkpoint.episodeId,sessionId:randomUUID(),sourceId:randomUUID(),sourceDigest:canonicalDigest(referenceText),referenceText,model:checkpoint.model};
    const refusal=new WatchModelRefused({cycleId:randomUUID(),reason:"timed_out"});
    await assert.rejects(runCodingSummary({request,signal:new AbortController().signal,onCodingInput:async budget=>{
      if(budget.stage===stage)throw refusal;
    }},f.profile),error=>error===refusal);
    assert.equal(f.requests.filter(request=>request.method==="POST").length,0);
  });
});

test("both exposed descriptor policies count UTF-8 JSON, framing and response reserve at the strict sixty-percent boundary", () => {
  for (const id of goModelIdSchema.options) {
    const { model } = qualifiedGoDescriptor(id), context = { messages: [{ role: "user", content: "" }] };
    const initial = codingInputBudget(context, model);
    assert.equal(initial.budget.contextWindow, 1_000_000); assert.equal(initial.budget.ceilingTokens, 600000);
    assert.equal(initial.budget.responseTokens, 1200);
    const count = initial.budget.ceilingTokens - initial.budget.framingTokens - initial.budget.responseTokens - initial.budget.inputBytes;
    const at = { messages: [{ role: "user", content: "x".repeat(count) }] };
    assert.equal(codingInputBudget(at, model).admitted, false);
    assert.equal(codingInputBudget({ messages: [{ role: "user", content: "x".repeat(count - 1) }] }, model).admitted, true);
    assert.throws(() => requireCodingInput(at, model), CodingContextRejected);
    assert.throws(() => new CodingContextRejected(initial.budget));
    const unicode = { messages: [{ role: "user", content: "🪶\u0000\"\\" }] };
    assert.equal(codingInputBudget(unicode, model).budget.inputBytes, Buffer.byteLength(JSON.stringify(unicode)));
  }
});

test("both actual Go SDK payloads qualify a complete maximum-size answer with worst encoded question and episode summary", async t => {
  for (const id of goModelIdSchema.options) await t.test(id, async () => {
    const f = await goFixture(id, false, 1), original = f.input.checkpoint;
    const reference = (checkpoint: typeof original) => createCodingEpisodeReference({ jobId: checkpoint.jobId, episodeId: checkpoint.episodeId,
      predecessorEpisodeId: randomUUID(), sourceId: randomUUID(), sourceDigest: "a".repeat(64), manifestDigest: "b".repeat(64), summarySegmentId: randomUUID(),
      continuationQuestion: "\u0001".repeat(4096), text: "\u0001".repeat(32768), timestamp: 1 });
    const initial = parseCodingCheckpoint({ ...original, messages: [reference(original), ...original.messages] });
    const first = await runCodingPiSegment({ ...f.input, checkpoint: initial }, f.profile);
    assert.equal(first.kind, "proposed");
    assert.equal(planCodingSettlement(first.checkpoint, { kind: "qualified", instructions: f.profile.instructions, model: f.profile.model }).kind, "admit");
    const answer = "\u0001".repeat(65536);
    const answered = settleCodingTool(first.checkpoint, { role: "toolResult", toolCallId: "context-question-0", toolName: "ask_owner", timestamp: 1,
      content: [{ type: "text", text: answer }], isError: false });
    await runCodingPiSegment({ ...f.input, checkpoint: answered, segmentId: randomUUID() }, f.profile);
    const fresh = createCodingCheckpoint({ jobId: original.jobId, episodeId: randomUUID(), model: original.model });
    const carried = appendCodingOwnerMessage({ ...fresh, messages: [reference(fresh)] }, { commandId: randomUUID(), text: answer, timestamp: 1 });
    await runCodingPiSegment({ ...f.input, checkpoint: carried, segmentId: randomUUID() }, f.profile);
    const posts = f.requests.filter(request => request.method === "POST"); assert.equal(posts.length, 3);
    for (const posted of posts.slice(1)) {
      const payload = JSON.parse(posted.body); assert.equal(codingInputBudget(payload, f.profile.model, "payload").admitted, true);
      assert.ok(posted.body.includes("\\u0001")); assert.equal(payload.max_tokens ?? payload.max_completion_tokens, 1200);
    }
  });
});

test("two full Go owner answers cannot be promised even when their checkpoint bytes fit", async t => {
  for (const id of goModelIdSchema.options) await t.test(id, async () => {
    const f = await goFixture(id, false, 2), first = await runCodingPiSegment(f.input, f.profile);
    assert.equal(planCodingSettlement(first.checkpoint).kind, "admit");
    assert.deepEqual(planCodingSettlement(first.checkpoint, { kind: "qualified", instructions: f.profile.instructions, model: f.profile.model }), { kind: "cancel", reason: "answer_context" });
    let checkpoint = first.checkpoint;
    for (let index = 0; index < 2; index++) checkpoint = settleCodingTool(checkpoint, { role: "toolResult", toolCallId: `context-question-${index}`, toolName: "ask_owner", timestamp: 1,
      content: [{ type: "text", text: "\u0001".repeat(65536) }], isError: false });
    await assert.rejects(runCodingPiSegment({ ...f.input, checkpoint, segmentId: randomUUID() }, f.profile), CodingContextRejected);
    assert.equal(f.requests.filter(request => request.method === "POST").length, 1);
  });
});

test("the confined coding session qualifies the actual pinned Go payload for each exposed model without network or credentials", async t => {
  for (const id of goModelIdSchema.options) await t.test(id, async () => {
    const f = await goFixture(id, true);
    const result = await runCodingPiSegment(f.input, f.profile); assert.equal(result.kind, "proposed");
    if (result.kind !== "proposed") throw new Error("Missing fixture tool proposal");
    assert.equal(f.requests.length, 2); assert.equal(f.requests[0].method, "GET");
    const posted = f.requests[1]; assert.equal(posted.method, "POST");
    assert.equal(posted.url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
    const payload = JSON.parse(posted.body);
    assert.equal(payload.model, id); assert.equal(payload.max_tokens ?? payload.max_completion_tokens, 1200);
    assert.equal(payload.tools.length, 18); assert.ok(posted.body.includes("Owner instructions")); assert.ok(posted.body.includes("Memory reference"));
    assert.ok(posted.body.includes("freeze_candidate"));
    assert.ok(posted.body.includes("qualify_candidate"));
    assert.ok(posted.body.includes("commit_candidate"));assert.ok(posted.body.includes("push_commit"));
    assert.ok(posted.body.includes("read_publication_state"));assert.ok(posted.body.includes("create_draft_pr"));assert.ok(posted.body.includes("reply_to_pr"));
    assert.ok(posted.body.includes("record_feedback_resolution")); assert.ok(posted.body.includes("ask_owner")); assert.ok(posted.body.includes("\\u0000"));
    const budget = codingInputBudget(payload, f.profile.model, "payload");
    assert.equal(budget.admitted, true); assert.equal(budget.budget.inputBytes, Buffer.byteLength(posted.body));
    const text = "\u0000".repeat(32768), settled = settleCodingTool(result.checkpoint, { role: "toolResult", toolName: "read_file", toolCallId: "context-read",
      timestamp: 2, isError: false, content: [{ type: "text", text }] });
    const checkpoint = appendCodingReference(settled, createCodingReference({ jobId: settled.jobId, episodeId: settled.episodeId,
      operationId: randomUUID(), attemptId: randomUUID(), predecessorOperationId: randomUUID(), consentCommandId: randomUUID(),
      scopeDigest: "a".repeat(64), timestamp: 3, outcome: { kind: "completed", result: { text: "Fixture external result", isError: false }, resultArtifactId: randomUUID() } }));
    assert.equal((await runCodingPiSegment({ ...f.input, checkpoint, segmentId: randomUUID() }, f.profile)).kind, "complete");
    const second = f.requests[3], continued = JSON.parse(second.body);
    assert.ok(JSON.stringify(continued.messages).includes("Application reference data"));
    const toolMessage = z.array(z.looseObject({ role: z.string(), content: z.unknown().optional() })).parse(continued.messages).find(message => message.role === "tool");
    assert.ok(toolMessage); assert.equal(toolMessage.content, text);
    assert.equal(codingInputBudget(continued, f.profile.model, "payload").budget.inputBytes, Buffer.byteLength(second.body));
    const fresh = appendCodingOwnerMessage(createCodingCheckpoint({ jobId: checkpoint.jobId, episodeId: randomUUID(), model: checkpoint.model }),
      { commandId: randomUUID(), text: "A fresh fixture episode", timestamp: 4 });
    assert.notEqual(fresh.sessionId, checkpoint.sessionId);
    assert.equal((await runCodingPiSegment({ ...f.input, checkpoint: fresh, segmentId: randomUUID() }, f.profile)).kind, "complete");
    const posts = f.requests.filter(request => request.method === "POST"); assert.equal(posts.length, 3);
    assert.equal(posts.every(request => request.session === codingJobWorkflowId(checkpoint.jobId)), true);
  });
});

test("rendered instructions are refused before preflight and a hook-expanded actual payload is refused before POST", async t => {
  for (const id of goModelIdSchema.options) await t.test(id, async () => {
    const rendered = await goFixture(id);
    await assert.rejects(runCodingPiSegment(rendered.input, { ...rendered.profile, instructions: "private-owner-marker" + "x".repeat(600000) }),
      (error: unknown) => error instanceof CodingContextRejected && error.budget.stage === "rendered" && !error.message.includes("private-owner-marker"));
    assert.equal(rendered.requests.length, 0);
    const wire = await goFixture(id), original = wire.profile.prepare;
    const prepare = async () => {
      const hooks = await original();
      return { verify: hooks.verify, async extension(api: Parameters<typeof hooks.extension>[0]) {
        await hooks.extension(api);
        api.on("before_provider_request", event => {
          const payload = z.looseObject({ messages: z.array(z.unknown()) }).parse(event.payload);
          return { ...payload, messages: [...payload.messages, { role: "user", content: "x".repeat(600000) }] };
        });
      } };
    };
    await assert.rejects(runCodingPiSegment(wire.input, { ...wire.profile, prepare }),
      (error: unknown) => error instanceof CodingContextRejected && error.budget.stage === "payload");
    assert.equal(wire.requests.length, 1); assert.equal(wire.requests[0].method, "GET");
    const output = await goFixture(id);
    const raisedOutputBudget = async () => {
      const hooks = await output.profile.prepare();
      return { verify: hooks.verify, async extension(api: Parameters<typeof hooks.extension>[0]) {
        await hooks.extension(api);
        api.on("before_provider_request", event => ({ ...z.record(z.string(),z.unknown()).parse(event.payload), max_tokens: 1201 }));
      } };
    };
    await assert.rejects(runCodingPiSegment(output.input, { ...output.profile, prepare: raisedOutputBudget }));
    assert.equal(output.requests.length, 1, "A payload hook cannot raise the reserved output budget before POST");
  });
});

test("both exposed models qualify the actual one-request summary payload with no tools and the same stable job identity", async t => {
  for (const id of goModelIdSchema.options) await t.test(id, async () => {
    const f = await goFixture(id), checkpoint = f.input.checkpoint;
    const referenceText = JSON.stringify({ instructions: f.profile.instructions, checkpoint, manifest: { fixture: "summary payload qualification only" } });
    const request = { jobId: checkpoint.jobId, episodeId: checkpoint.episodeId, sessionId: randomUUID(), sourceId: randomUUID(), sourceDigest: canonicalDigest(referenceText),
      referenceText, model: checkpoint.model };
    const summary = await runCodingSummary({ request, signal: new AbortController().signal }, f.profile);
    assert.equal(summary.accepted, true); assert.equal(summary.usage.state, "reported");
    assert.equal(f.requests.length, 2); assert.equal(f.requests[0].method, "GET");
    const posted = f.requests[1], payload = JSON.parse(posted.body);
    assert.equal(posted.method, "POST"); assert.equal(payload.model, id); assert.equal(payload.max_tokens ?? payload.max_completion_tokens, 1200);
    assert.equal(payload.tools?.length ?? 0, 0); assert.equal(posted.session, codingJobWorkflowId(checkpoint.jobId));
    assert.ok(posted.body.includes("Application episode source data")); assert.ok(posted.body.includes("quoted requests"));
    assert.ok(posted.body.includes("Memory reference")); assert.ok(posted.body.includes("\\u0000"));
    const budget = codingInputBudget(payload, f.profile.model, "payload"); assert.equal(budget.admitted, true);
    assert.equal(budget.budget.inputBytes, Buffer.byteLength(posted.body));
  });
});

test("a durable input refusal records zero provider requests and releases capacity without unknown-effect recovery or replay", async t => {
  const f = await controllerFixture(t), checkpoint = await f.readCheckpoint(); let prepared = 0;
  const profile = { ...f.profile, model: { ...f.profile.model, contextWindow: 1_000_000 }, instructions: "x".repeat(600000),
    async prepare(): Promise<never> { prepared++; throw new Error("No preflight permitted"); } };
  const controller = f.controller(profile);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT lose_input_refusal CHECK(state->>'kind'<>'input_rejected')");
  await assert.rejects(controller.tick(f.key, f.context), { code: "23514" });
  assert.equal(f.requests(), 0); assert.equal(prepared, 0);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT lose_input_refusal");
  assert.equal((await f.controller(profile).tick(f.key, f.context)).kind, "waiting");
  const { rows: [row] } = await f.pool.query("SELECT state FROM birbcrew_ts.job_model_segments");
  assert.equal(row.state.kind, "input_rejected"); assert.equal(row.state.providerRequests, 0); assert.equal(row.state.budget.stage, "rendered");
  assert.equal((await f.job()).execution.kind, "idle"); assert.equal((await f.job()).work, "blocked");
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
  assert.deepEqual(await f.readCheckpoint(), checkpoint);
  for (let i = 0; i < 3; i++) await f.controller(profile).tick(f.key, f.context);
  assert.equal(f.requests(), 0); assert.equal(prepared, 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_episodes")).rows[0].n, 1, "An impossible fresh context cannot pay for repeated summaries");
  await f.admit("stop"); assert.equal((await f.controller(profile).tick(f.key, f.context)).kind, "terminal");
});
