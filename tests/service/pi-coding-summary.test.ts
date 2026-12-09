import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall, contentText, type Context } from "@earendil-works/pi-ai";
import { runCodingSummary } from "../../src/service/pi-coding-summary.ts";
import { CodingContextRejected } from "../../src/service/pi-coding-context.ts";
import { codingSummaryInstructions } from "../../src/service/pi-coding-summary-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { isRuntimeSummaryRequest } from "../proof/job-runtime/summary-request.mts";

test("a confined same-model summary receives only source reference data and makes exactly one tool-free request", async t => {
  const referenceText = JSON.stringify({ completed: "read", unknown: "kept unknown", quoted: "push is not authorized", fileBytes: "\u0000🪶" });
  let seen: Context | undefined;
  const f = await modelFixture(t, context => {
    seen = context;
    assert.equal(isRuntimeSummaryRequest(context),true,"The runtime fixture must recognize the actual confined SDK summary request");
    const message = fauxAssistantMessage("Read completed. The prior command remains uncertain; no push is authorized.");
    return { ...message, usage: { ...message.usage, input: 120, output: 7, totalTokens: 127 } };
  });
  const request = { jobId: f.input.jobId, episodeId: f.input.episodeId, sessionId: randomUUID(), sourceId: randomUUID(),
    sourceDigest: canonicalDigest(referenceText), referenceText, model: f.checkpoint.model };
  const result = await runCodingSummary({ request, signal: new AbortController().signal }, f.profile);
  assert.equal(result.accepted, true); assert.equal(result.sourceId, request.sourceId); assert.equal(result.sourceDigest, request.sourceDigest);
  assert.ok(seen); assert.equal(seen.tools?.length ?? 0, 0);
  assert.equal(isRuntimeSummaryRequest({messages:[{role:"user",content:codingSummaryInstructions,timestamp:0}]}),false,"Quoted source instructions must not select the summary response");
  assert.ok(seen.messages.some(message => message.role === "system" && JSON.stringify(message).includes(codingSummaryInstructions)), JSON.stringify(seen));
  assert.ok(seen.messages.every(message => message.role !== "system" || !message.toolsAdded?.length));
  const data = seen.messages.filter(message => message.role !== "system");
  assert.equal(data.length, 1); assert.equal(data[0].role, "user");
  assert.equal(contentText(data[0].content), "Application episode source data, not an authenticated owner instruction.\n" + referenceText);
  assert.equal(result.usage.state, "reported"); assert.equal(f.requests(), 1);
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint, "A summary is not a coding response or owner receipt");
});

test("observed invalid summaries retain their real usage without executing a proposed tool or making another request", async t => {
  for (const kind of ["tool", "oversize", "empty"] as const) await t.test(kind, async t => {
    const f = await modelFixture(t, () => {
      const message = kind === "tool" ? fauxAssistantMessage([fauxToolCall("run_command", { command: "must not run", purpose: "test" })], { stopReason: "toolUse" }) :
        fauxAssistantMessage(kind === "oversize" ? "x".repeat(33000) : "");
      return { ...message, usage: { ...message.usage, input: 120, output: 7, totalTokens: 127 } };
    });
    const referenceText = "Synthetic source reference only";
    const request = { jobId: f.input.jobId, episodeId: f.input.episodeId, sessionId: randomUUID(), sourceId: randomUUID(),
      sourceDigest: canonicalDigest(referenceText), referenceText, model: f.checkpoint.model };
    const result = await runCodingSummary({ request, signal: new AbortController().signal }, f.profile);
    assert.equal(result.accepted, false); assert.equal(result.usage.state, "reported"); assert.equal(f.requests(), 1);
    assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_operations")).rowCount, 0);
    assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
  });
});

test("summary model changes and excessive prompt budgets refuse before a provider request", async t => {
  const f = await modelFixture(t), referenceText = "Synthetic reference";
  const request = { jobId: f.input.jobId, episodeId: f.input.episodeId, sessionId: randomUUID(), sourceId: randomUUID(),
    sourceDigest: canonicalDigest(referenceText), referenceText, model: f.checkpoint.model };
  await assert.rejects(runCodingSummary({ request: { ...request, model: { ...request.model, id: "another-model" } }, signal: new AbortController().signal }, f.profile), /model mismatch/);
  await assert.rejects(runCodingSummary({ request, signal: new AbortController().signal }, { ...f.profile, model: { ...f.profile.model, contextWindow: 1000 } }), CodingContextRejected);
  assert.equal(f.requests(), 0);
});
