import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { codingGoProfiles } from "../../src/service/job-profiles.ts";
import { ModelCatalog } from "../../src/service/model-catalog.ts";
import { goModelIdSchema } from "../../src/service/go-models.ts";
import { appendCodingOwnerMessage, createCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { nativeDatabase } from "./native-fixtures.ts";
import { configureGo } from "../../src/service/live-profiles.ts";

test("coding profiles keep the exact selected model, stable job session, and captured owner context", async t => {
  const { store } = await nativeDatabase(t), account = "job-profile-fixture", sessions: string[] = [], bodies: unknown[] = [];
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init); assert.equal(request.headers.get("authorization"), "Bearer synthetic-profile-key"); assert.equal(request.redirect, "error");
    if (request.url.endsWith("/models")) return Response.json({ data: goModelIdSchema.options.map(id => ({ id })) });
    const body = await request.json(); bodies.push(body); sessions.push(request.headers.get("x-opencode-session") ?? "");
    assert.equal(JSON.stringify(body).includes("synthetic-profile-key"), false);
    assert.ok(JSON.stringify(body).includes("Captured owner instructions.")); assert.ok(JSON.stringify(body).includes("Saved memory"));
    const frame = { id: "profile-fixture", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta: { content: "Selected model response." }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } };
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  };
  const credentials = { read: async () => "synthetic-profile-key" };
  const catalog = await new ModelCatalog(store, account, goModelIdSchema.options, credentials, transport).refresh();
  const resolve = codingGoProfiles({ store, account, credentials, transport });
  for (const selected of catalog) {
    const jobId = randomUUID(), key = { ownerId: "fixture-owner", jobId }, memoryId = randomUUID();
    const saved = { profile: selected.profileId, instructions: "Captured owner instructions.\n", memorySnapshot: [{ memory_id: memoryId, body: "Saved memory \u2028 exact." }] };
    const profile = await resolve(key, saved); assert.equal(profile.model.id, selected.modelId);
    assert.ok(profile.instructions?.includes(saved.instructions)); assert.ok(profile.instructions?.includes("\\u2028"));
    const checkpoint = appendCodingOwnerMessage(createCodingCheckpoint({ jobId, episodeId: randomUUID(), model: { id: profile.model.id, api: profile.model.api, provider: profile.model.provider } }),
      { commandId: randomUUID(), text: "Use the saved context.", timestamp: Date.now() });
    const result = await runCodingPiSegment({ checkpoint, segmentId: randomUUID(), signal: AbortSignal.timeout(15_000) }, profile); assert.equal(result.kind, "complete");
    const reply = result.checkpoint.messages.at(-1); assert.equal(reply?.role, "assistant"); if (reply?.role === "assistant") assert.equal(reply.thinkingLevel, "low");
    assert.equal(sessions.at(-1), "coding-job:" + jobId);
  }
  assert.equal(new Set(sessions).size, 2); assert.equal(bodies.length, 2);
});

test("missing/stale/foreign selected profiles block before credential reads, with no fallback or provider request", async t => {
  const { store, pool } = await nativeDatabase(t), account = "job-profile-fixture";
  const catalog = await new ModelCatalog(store, account, goModelIdSchema.options, { read: async () => "synthetic-profile-key" }, async () => Response.json({ data: goModelIdSchema.options.map(id => ({ id })) })).refresh();
  let reads = 0, requests = 0;
  const credentials = { async read() { reads++; return "synthetic-profile-key"; } }, transport: typeof fetch = async () => { requests++; throw new Error("No provider request authorized"); };
  const key = { ownerId: "fixture-owner", jobId: randomUUID() }, saved = { profile: catalog[0].profileId, instructions: null, memorySnapshot: [] };
  await assert.rejects(codingGoProfiles({ store, account: "wrong-account", credentials, transport })(key, saved), { code: "selected_model_unavailable" });
  await assert.rejects(codingGoProfiles({ store, account, credentials, transport })(key, { ...saved, profile: "removed-profile" }), { code: "selected_model_unavailable" });
  await pool.query("UPDATE birbcrew_ts.model_readiness SET checked_at=clock_timestamp()-interval '16 minutes'");
  await assert.rejects(codingGoProfiles({ store, account, credentials, transport })(key, saved), { code: "selected_model_unavailable" });
  assert.equal(reads, 0); assert.equal(requests, 0);
  await pool.query("UPDATE birbcrew_ts.model_readiness SET checked_at=clock_timestamp()");
  await assert.rejects(codingGoProfiles({ store, account, credentials: { async read() { throw new Error("synthetic-secret-location"); } }, transport })(key, saved), { message: "missing_credentials" });
  assert.equal(requests, 0);
});

test("the actual Go preflight bounds its response body and never exposes invalid provider data", async () => {
  let cancelled = false;
  const large = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(1_048_577)); }, cancel() { cancelled = true; } });
  const oversized = await configureGo("synthetic-profile-key", async () => new Response(large), "glm-5.3", "coding-job:" + randomUUID());
  await assert.rejects(oversized.prepare(), { message: "Go preflight did not confirm the approved model" }); assert.equal(cancelled, true);
  const malformed = await configureGo("synthetic-profile-key", async () => new Response("synthetic-private-provider-body"), "glm-5.3", "coding-job:" + randomUUID());
  await assert.rejects(malformed.prepare(), { message: "Go preflight did not confirm the approved model" });
  const failed = await configureGo("synthetic-profile-key", async () => { throw new Error("synthetic-private-transport-error"); }, "glm-5.3", "coding-job:" + randomUUID());
  await assert.rejects(failed.prepare(), { message: "Go preflight did not confirm the approved model" });
});
