import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { codingToolRequest, type CodingToolRequest } from "@birbcrew/client/contract";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobObservation } from "../../src/service/job-observation.ts";
import { JobToolProgress } from "../../src/service/job-tool-progress.ts";
import { modelFixture } from "./job-model-fixtures.ts";

async function fixture(t: TestContext, request: CodingToolRequest = codingToolRequest.parse({ kind: "read", path: "source.txt" })) {
  const nativeCallId = "observed-native-tool";
  const name = request.kind === "command" ? "run_command" : "read_file";
  const { kind: _kind, ...arguments_ } = request;
  const f = await modelFixture(t, () => fauxAssistantMessage([fauxToolCall(name, arguments_, { id: nativeCallId })], { stopReason: "toolUse" }));
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  const journal = new JobOperations(), key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId };
  const operation = await f.store.transaction(db => journal.reserve(db, { ...key, generation: f.scope.generation, episodeId: f.input.episodeId, nativeCallId, kind: request.kind, input: request }));
  const target = { ...key, generation: f.scope.generation, operationId: operation.operationId, attemptId: operation.attemptId };
  // SQL projection fixture. The real runtime suite qualifies physical exits.
  const exit = { containerId: "a".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) };
  return { ...f, journal, key, target, exit,
    history: () => f.store.transaction(db => f.jobs.history(db, key.ownerId, key.jobId, {})),
    artifact: (artifactId: string) => f.auth.within(f.actor.header, db => new JobObservation().artifact(db, { ...key, artifactId })),
  };
}

test("tool start, exact full output artifact and bounded result history commit once without Native delivery or runtime acknowledgement", async t => {
  const f = await fixture(t);
  await f.store.transaction(db => f.journal.claimStart(db, f.target));
  await f.store.transaction(db => f.journal.claimStart(db, f.target));
  const text = "\u0000".repeat(32768), completion = { ...f.target, result: { text, isError: false }, exit: f.exit };
  await assert.rejects(f.store.transaction(async db => { await f.journal.complete(db, completion); throw new Error("Rollback output projection"); }), /Rollback output projection/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_artifacts")).rows[0].n, 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_native_results")).rows[0].n, 0);
  assert.equal((await f.history()).events.filter(event => event.payload.kind === "tool" && event.payload.phase === "result").length, 0);
  await f.store.transaction(db => f.journal.complete(db, completion));
  await f.store.transaction(db => f.journal.complete(db, completion));
  const history = await f.history(), tools = history.events.flatMap(event => event.payload.kind === "tool" ? [event.payload] : []);
  assert.deepEqual(tools.map(tool => tool.phase), ["open", "result"]);
  assert.equal(tools[0].operationId, f.target.operationId); assert.equal(tools[1].operationId, f.target.operationId);
  assert.equal(tools[1].truncated, true); assert.ok(Buffer.byteLength(tools[1].text) <= 32768);
  assert.equal(tools[1].text.includes("\u0000"), false);
  const artifacts = history.events.flatMap(event => event.payload.kind === "artifact" ? [event.payload.artifactId] : []); assert.equal(artifacts.length, 1);
  const artifact = await f.artifact(artifacts[0]); assert.equal(artifact.kind, "log");
  assert.equal(artifact.truncated, false); assert.equal(artifact.originalBytes, Buffer.byteLength(artifact.content));
  const label = "Output shown as a JSON string:\n"; assert.ok(artifact.content.startsWith(label)); assert.equal(JSON.parse(artifact.content.slice(label.length)), text);
  assert.equal(JSON.stringify(artifact).includes(f.exit.evidenceDigest), false); assert.equal(JSON.stringify(artifact).includes(f.exit.containerId), false);
  const journal = (await f.pool.query("SELECT delivered_at,runtime_result_receipt FROM birbcrew_ts.job_operations")).rows[0];
  assert.equal(journal.delivered_at, null); assert.equal(journal.runtime_result_receipt, null);
  const checkpoint = await f.readCheckpoint(); assert.ok(checkpoint.pending); assert.equal(checkpoint.pending.slots[0].kind, "proposed"); assert.equal(f.requests(), 1);
});

test("test artifacts use the repository command's exit status rather than the wrapper's successful exit", async t => {
  for (const exitCode of [0, 42]) await t.test(String(exitCode), async t => {
    const f = await fixture(t, codingToolRequest.parse({ kind: "command", command: "owned fixture", purpose: "test" }));
    await f.store.transaction(db => f.journal.claimStart(db, f.target));
    const operation = await f.store.transaction(db => f.journal.get(db, { ownerId: f.key.ownerId, operationId: f.target.operationId }));
    await f.store.transaction(db => new JobToolProgress().record(db, { ownerId: f.key.ownerId, observation: {
      jobId: f.key.jobId, generation: f.target.generation, operationId: f.target.operationId, attemptId: f.target.attemptId, inputDigest: operation.inputDigest,
      kind: "available", toolKind: "command", frame: { version: 1, kind: "command_progress", stdout: { text: "Test output", totalBytes: 11, truncated: false }, stderr: { text: "", totalBytes: 0, truncated: false } },
    } }));
    const text = JSON.stringify({ kind: "command", purpose: "test", exitCode, signal: null, timedOut: false, stdout: { text: "Test output", totalBytes: 11, truncated: false }, stderr: { text: "", totalBytes: 0, truncated: false } });
    await f.store.transaction(db => f.journal.complete(db, { ...f.target, result: { text, isError: exitCode !== 0 }, exit: f.exit }));
    const event = (await f.history()).events.find(event => event.payload.kind === "artifact"); assert.ok(event?.payload.kind === "artifact");
    const artifact = await f.artifact(event.payload.artifactId); assert.equal(artifact.kind, "test");
    if (artifact.kind !== "test") throw new Error("Test artifact unavailable");
    assert.equal(artifact.status, exitCode === 0 ? "passed" : "failed"); assert.equal(artifact.exitCode, exitCode); assert.equal(artifact.durationMillis, null); assert.equal(artifact.content, text);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_tool_streams")).rows[0].n, 0);
  });
});

test("a lost tool reply preserves an open operation without inventing abandoned output or an artifact", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.journal.claimStart(db, f.target));
  const snapshot = () => f.auth.withinSnapshot(f.actor.header, db => new JobObservation().snapshot(db, f.key));
  const before = await snapshot(); assert.equal(before.activeTools[0].phase, "running");
  await f.store.transaction(db => f.journal.markUncertain(db, { ...f.target, reason: "lost_reply" }));
  const after = await snapshot(); assert.equal(after.activeTools[0].phase, "recovery_required"); assert.equal(after.cursor, before.cursor + 1);
  await f.store.transaction(db => f.journal.markUncertain(db, { ...f.target, reason: "handle_unproven" }));
  assert.equal((await snapshot()).cursor, after.cursor);
  const tools = (await f.history()).events.flatMap(event => event.payload.kind === "tool" ? [event.payload] : []);
  assert.deepEqual(tools.map(tool => tool.phase), ["open"]);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_artifacts")).rows[0].n, 0);
  assert.equal(f.requests(), 1);
});

test("a never-dispatched cancellation records that no operation ran and remains idempotent", async t => {
  const f = await fixture(t);
  await f.store.transaction(db => f.journal.cancelBeforeDispatch(db, { ...f.target, reason: "owner_control" }));
  await f.store.transaction(db => f.journal.cancelBeforeDispatch(db, { ...f.target, reason: "owner_control" }));
  const tools = (await f.history()).events.flatMap(event => event.payload.kind === "tool" ? [event.payload] : []);
  assert.deepEqual(tools.map(tool => tool.phase), ["abandoned"]); assert.match(tools[0].text, /did not run/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_artifacts")).rows[0].n, 0);
});
