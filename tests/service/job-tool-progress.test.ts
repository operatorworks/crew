import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { operationIdSchema } from "@birbcrew/client/contract";
import { JobToolProgress } from "../../src/service/job-tool-progress.ts";
import { JobObservation } from "../../src/service/job-observation.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { runtimeProgress } from "../../src/service/job-runtime-state.ts";
import { cleanupFixture } from "./job-recovery-cleanup-fixtures.ts";
import { enrolled } from "./native-fixtures.ts";

async function fixture(t: Parameters<typeof cleanupFixture>[0]) {
  const f = await cleanupFixture(t), progress = new JobToolProgress(), observation = new JobObservation();
  const report = (text: string, totalBytes = Buffer.byteLength(text)) => runtimeProgress.parse({
    kind: "available", toolKind: "command", jobId: f.key.jobId, generation: f.scope.generation,
    operationId: f.operationId, attemptId: f.operation.attemptId, inputDigest: f.operation.inputDigest,
    frame: { version: 1, kind: "command_progress", stdout: { text, totalBytes, truncated: false }, stderr: { text: "", totalBytes: 0, truncated: false } },
  });
  return { ...f, progress, report,
    record: (text: string, totalBytes = Buffer.byteLength(text)) => f.store.transaction(db => progress.record(db, { ownerId: f.key.ownerId, observation: report(text, totalBytes) })),
    snapshot: () => f.auth.withinSnapshot(f.actor.header, db => observation.snapshot(db, f.key)),
  };
}

test("SQL tool progress is a bounded canonical view, keeps owner decisions valid, and ignores duplicate or late byte counts", async t => {
  const f = await fixture(t), before = await f.snapshot(), checkpoint = await f.readCheckpoint(), text = "e\u0301 🪶\u0000";
  assert.equal(await f.record(text), before.cursor + 1);
  const current = await f.snapshot(); assert.equal(current.job.revision, before.job.revision);
  assert.equal(current.activeTools[0].originalBytes, Buffer.byteLength(text)); assert.match(current.activeTools[0].text, /Partial command output/);
  assert.equal(current.activeTools[0].text.includes("\u0000"), false); assert.equal(current.activeTools[0].text.includes("\\u0000"), true);
  assert.equal((await f.pool.query("SELECT jsonb_typeof(progress->'stdout'->'text') AS kind FROM birbcrew_ts.job_tool_streams")).rows[0].kind, "object");
  assert.equal(await f.record(text), null); assert.equal(await f.record("changed bytes", Buffer.byteLength(text)), null);
  assert.equal(await f.record("earlier", 1), null); assert.equal((await f.snapshot()).cursor, current.cursor);
  const other = await enrolled(f.auth, f.key.ownerId);
  const second = await f.auth.withinSnapshot(other.header, db => new JobObservation().snapshot(db, f.key));
  assert.deepEqual(second.activeTools, current.activeTools); assert.equal(second.cursor, current.cursor);
  await assert.rejects(f.store.transaction(db => f.progress.record(db, { ownerId: f.key.ownerId, observation: { ...f.report(text), inputDigest: "f".repeat(64) } })), { code: "operation_conflict" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_tool_streams SET progress=jsonb_set(progress,'{stdout,totalBytes}','100')"), { code: "23514" });
  await assert.rejects(f.store.transaction(async db => {
    const event = await f.jobs.append(db, f.key.ownerId, f.key.jobId, "tool", { kind: "tool", operationId: operationIdSchema.parse(f.operationId), phase: "abandoned", text: "Forged termination", truncated: false });
    await db.query("UPDATE birbcrew_ts.job_tool_streams SET phase='abandoned',sequence=$2 WHERE operation_id=$1", [f.operationId, event.sequence]);
  }), { code: "23514" });
  assert.equal((await f.snapshot()).cursor, current.cursor);
  assert.equal(await f.store.transaction(db => f.progress.abandon(db, { ...f.key, operationId: f.operationId })), null);
  assert.deepEqual(await f.readCheckpoint(), checkpoint); assert.equal(f.requests(), 0);
  // Progress is not a new owner intent; the original recovery card still works.
  const stop = f.resolution(); await f.admit(stop); await f.resolve(stop.commandId);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).desired, "stopped");
});

test("saved physical cleanup abandons captured tool output once, retains unknown effects and fences later progress", async t => {
  const f = await fixture(t); await f.record("Known partial output");
  await f.release([f.attempt]);
  const saved = (await f.pool.query("SELECT phase,progress FROM birbcrew_ts.job_tool_streams")).rows[0]; assert.equal(saved.phase, "abandoned");
  const snapshot = await f.snapshot(); assert.match(snapshot.activeTools[0].text, /stopped process/); assert.equal(snapshot.activeTools[0].phase, "recovery_required");
  assert.equal((await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }))).state.kind, "uncertain");
  const history = await f.store.transaction(db => f.jobs.history(db, f.key.ownerId, f.key.jobId, {}));
  assert.equal(history.events.filter(event => event.payload.kind === "tool" && event.payload.phase === "abandoned").length, 1);
  assert.equal(await f.store.transaction(db => f.progress.abandon(db, { ...f.key, operationId: f.operationId })), null);
  await assert.rejects(f.record("Late output after release"), { code: "stale_generation" });
  assert.equal((await f.snapshot()).cursor, snapshot.cursor); assert.equal(f.requests(), 0);
});

test("a verified private result abandons provisional output without adopting that result or requesting another model", async t => {
  const f = await fixture(t); await f.record("Earlier output");
  await f.store.transaction(db => new JobRecoveryResults().record(db, { ...f.key, observation: { ...f.attempt,
    phase: { kind: "completed", result: { text: "Known final output", isError: false }, exit: { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "a".repeat(64) } } } }));
  assert.equal((await f.pool.query("SELECT phase FROM birbcrew_ts.job_tool_streams")).rows[0].phase, "abandoned");
  const before = await f.snapshot(); assert.equal(await f.record("Late report with more bytes"), null); assert.equal((await f.snapshot()).cursor, before.cursor);
  assert.equal((await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }))).state.kind, "uncertain");
  assert.equal(f.requests(), 0);
});

test("installation recovery freezes every provisional tool write and preserves its stored frame", async t => {
  const f = await fixture(t); await f.record("Retained prefix");
  const before = (await f.pool.query("SELECT * FROM birbcrew_ts.job_tool_streams")).rows;
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.record("Retained prefix with more output"), { code: "55000" });
  await assert.rejects(f.pool.query("TRUNCATE birbcrew_ts.job_tool_streams"), { code: "55000" });
  assert.deepEqual((await f.pool.query("SELECT * FROM birbcrew_ts.job_tool_streams")).rows, before);
});
