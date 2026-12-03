import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { nativeResultBytes, projectNativeResult } from "../../src/service/job-native-results.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { readyCodingCheckpoint, settleCodingTool, codingCheckpointBytes } from "../../src/service/pi-coding-state.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { codingToolRequest } from "../../src/service/job-tools.ts";

const identity = () => ({ jobId: randomUUID(), episodeId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(),
  inputDigest: "a".repeat(64), artifactId: randomUUID(), message: { role: "toolResult", toolCallId: "native-call", toolName: "read_file", timestamp: 1 } });

test("Native runtime projections bound the entire message, preserve small results, and never shorten owner answers", () => {
  const input = identity(), small = { text: "Exact e\u0301 and é.\u0000\n", isError: false };
  const exact = projectNativeResult({ ...input, result: small });
  assert.equal(exact.content[0].text, small.text); assert.equal(exact.isError, false);
  for (const text of ["\u0000".repeat(32768), "\\\"\n".repeat(10000), "🪶".repeat(8192), "\ud800".repeat(10000)]) {
    const result = { text, isError: true };
    const message = projectNativeResult({ ...input, result });
    assert.ok(Buffer.byteLength(JSON.stringify(message)) <= nativeResultBytes);
    const reference = JSON.parse(message.content[0].text);
    assert.equal(reference.kind, "tool_result_reference"); assert.equal(reference.truncated, true);
    assert.equal(reference.resultDigest, canonicalDigest(result)); assert.equal(reference.artifactId, input.artifactId);
    assert.equal(reference.originalBytes, Buffer.byteLength(text)); assert.equal(message.isError, true);
    assert.deepEqual(projectNativeResult({ ...input, result }), message);
  }
  const longId = projectNativeResult({ ...input, message: { ...input.message, toolCallId: "\u0001".repeat(256) }, result: { text: "\u0000".repeat(32768), isError: false } });
  assert.ok(Buffer.byteLength(JSON.stringify(longId)) <= nativeResultBytes);
  assert.throws(() => projectNativeResult({ ...input, result: small, message: { ...input.message, toolName: "ask_owner" } }), /Owner answers cannot be projected/);
});

test("24 complete NUL results deliver and replay through their saved representation without changing full results or runtime acknowledgments", async t => {
  const f = await modelFixture(t, () => fauxAssistantMessage(Array.from({ length: 24 }, (_, i) =>
    fauxToolCall("read_file", { path: `source-${i}.txt` }, { id: `read-${i}` })), { stopReason: "toolUse" }));
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  const scope = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation };
  const journal = new JobOperations(), text = "\u0000".repeat(32768), result = { text, isError: false };
  const exit = { containerId: "a".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) };
  const targets: Array<typeof scope & { operationId: string; attemptId: string }> = [];
  for (let i = 0; i < 24; i++) {
    const request = { ...scope, episodeId: f.input.episodeId, nativeCallId: `read-${i}`, kind: "read", input: codingToolRequest.parse({ kind: "read", path: `source-${i}.txt` }) };
    const operation = await f.store.transaction(db => journal.reserve(db, request));
    const target = { ...scope, operationId: operation.operationId, attemptId: operation.attemptId };
    targets.push(target);
    await f.store.transaction(db => journal.claimStart(db, target));
    await f.store.transaction(db => journal.complete(db, { ...target, result, exit }));
    const checkpoint = await f.store.transaction(db => deliverCodingResult(db, target));
    assert.deepEqual(await f.store.transaction(db => deliverCodingResult(db, target)), checkpoint);
  }
  const checkpoint = readyCodingCheckpoint(await f.readCheckpoint());
  assert.ok(Buffer.byteLength(JSON.stringify(checkpoint)) < codingCheckpointBytes);
  const results = checkpoint.messages.filter(message => message.role === "toolResult"); assert.equal(results.length, 24);
  const { rows } = await f.pool.query(`SELECT n.message_json,n.result_digest,n.artifact_id,a.body,o.state,o.delivered_at,o.runtime_result_receipt
    FROM birbcrew_ts.job_native_results n JOIN birbcrew_ts.job_operations o USING(operation_id)
    JOIN birbcrew_ts.job_artifacts a ON a.artifact_id=n.artifact_id ORDER BY n.operation_id`);
  assert.equal(rows.length, 24);
  for (const row of rows) {
    assert.deepEqual(codingJson.read(row.state), { kind: "completed", result, exit });
    assert.equal(row.result_digest, canonicalDigest(result)); assert.ok(row.delivered_at); assert.equal(row.runtime_result_receipt, null);
    assert.ok(Buffer.byteLength(row.message_json) <= nativeResultBytes);
    const message = JSON.parse(row.message_json), reference = JSON.parse(message.content[0].text);
    assert.equal(reference.artifactId, row.artifact_id); assert.equal(reference.resultDigest, row.result_digest);
    const label = "Output shown as a JSON string:\n"; assert.ok(row.body.content.startsWith(label));
    assert.equal(JSON.parse(row.body.content.slice(label.length)), text); assert.equal(row.body.truncated, false);
  }
  assert.equal(f.requests(), 1);
  await assert.rejects(f.store.transaction(db => journal.complete(db, { ...targets[0], result: { ...result, text: "changed" }, exit })), { code: "operation_conflict" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_native_results SET message_json='{}' WHERE operation_id=$1", [targets[0].operationId]), { code: "23514" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET state=jsonb_set(state,'{result,text}',to_jsonb('changed'::text)) WHERE operation_id=$1", [targets[0].operationId]), { code: "23514" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_artifacts SET body=jsonb_set(body,'{content}',to_jsonb('changed'::text)) WHERE artifact_id=$1", [rows[0].artifact_id]), { code: "23514" });
  const answer = "\u0000".repeat(65536);
  const pending = started.completion.checkpoint.pending; assert.ok(pending);
  const proposal = { ...pending.proposal, content: [fauxToolCall("ask_owner", { question: "Exact answer?" }, { id: "answer" })] };
  const question = { ...started.completion.checkpoint, pending: { proposal, slots: [{ kind: "proposed", nativeCallId: "answer", toolName: "ask_owner" }] } };
  const answered = settleCodingTool(question, { role: "toolResult", toolCallId: "answer", toolName: "ask_owner", timestamp: 1, content: [{ type: "text", text: answer }], isError: false });
  assert.equal(answered.pending?.slots[0].kind, "settled");
  const ready = readyCodingCheckpoint(answered), last = ready.messages.at(-1);
  assert.equal(last?.role === "toolResult" && last.content[0].text, answer);
});

test("previous completed results gain one representation before first delivery; an old delivered result keeps its exact message", async t => {
  for (const delivered of [false, true]) await t.test(delivered ? "already delivered" : "not delivered", async t => {
    const f = await modelFixture(t, true), started = await f.start();
    await f.store.transaction(db => f.models.complete(db, started.completion));
    const journal = new JobOperations(), scope = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation };
    const operation = await f.store.transaction(db => journal.reserve(db, { ...scope, episodeId: f.input.episodeId, nativeCallId: "native-read",
      kind: "read", input: codingToolRequest.parse({ kind: "read", path: "source.txt" }) }));
    const target = { ...scope, operationId: operation.operationId, attemptId: operation.attemptId };
    const exit = { containerId: "a".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) };
    const text = "\u0000".repeat(32768);
    await f.store.transaction(db => journal.claimStart(db, target));
    await f.store.transaction(db => journal.complete(db, { ...target, result: { text, isError: false }, exit }));
    // Owned disposable database: represent an older installation whose completed
    // results predate the delivery-representation table.
    await f.pool.query("TRUNCATE birbcrew_ts.job_native_results");
    if (delivered) await f.store.transaction(async db => {
      const checkpoint = settleCodingTool(await f.readCheckpoint(), { role: "toolResult", toolCallId: "native-read", toolName: "read_file",
        timestamp: Date.parse(exit.finishedAt), content: [{ type: "text", text }], isError: false });
      await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [f.input.episodeId,codingJson.stringify(checkpoint)]);
      await journal.delivered(db, target);
    });
    const next = await f.store.transaction(db => deliverCodingResult(db, target));
    assert.deepEqual(await f.store.transaction(db => deliverCodingResult(db, target)), next);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_artifacts")).rows[0].n, 1);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_native_results")).rows[0].n, delivered ? 0 : 1);
    const pending = next.pending; assert.ok(pending); const slot = pending.slots[0]; assert.equal(slot.kind, "settled");
    if (slot.kind !== "settled") throw new Error("Missing saved Native delivery");
    if (delivered) assert.equal(slot.result.content[0].text, text);
    else assert.equal(JSON.parse(slot.result.content[0].text).kind, "tool_result_reference");
    assert.equal(f.requests(), 1);
  });
});
