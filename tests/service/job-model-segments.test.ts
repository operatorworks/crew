import { releaseSqlFixture } from "./job-execution-fixtures.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobModelSegments } from "../../src/service/job-model-segments.ts";
import { JobOperations, OperationRefused } from "../../src/service/job-operations.ts";
import { settleCodingTool } from "../../src/service/pi-coding-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobObservation } from "../../src/service/job-observation.ts";

import { modelFixture as fixture } from "./job-model-fixtures.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;

test("durable model prefixes advance the canonical cursor without changing native input or permitting rewrites", async t => {
  const f = await fixture(t), started = await f.start(), observation = new JobObservation();
  const snapshot = () => f.auth.withinSnapshot(f.actor.header, db => observation.snapshot(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId }));
  const initial = await snapshot();
  const first = await f.store.transaction(db => f.models.recordText(db, { ...started.target, text: "Native " }));
  assert.equal(first, initial.cursor + 1);
  assert.equal((await snapshot()).job.revision, initial.job.revision);
  assert.deepEqual((await snapshot()).messages.at(-1), { messageId: `model:${started.saved.segmentId}`, role: "model", text: "Native ", phase: "partial", truncated: false });
  assert.equal(await f.store.transaction(db => f.models.recordText(db, { ...started.target, text: "Native " })), null);
  await assert.rejects(f.store.transaction(db => f.models.recordText(db, { ...started.target, text: "Changed prefix" })), refused("operation_conflict"));
  await assert.rejects(f.store.transaction(db => f.models.recordText(db, { ...started.target, text: "Native \u0000" })));
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_model_streams SET text='Native changed'"), { code: "23514" });
  await assert.rejects(f.store.transaction(db => f.models.complete(db, { ...started.completion, text: "Changed final text" })), refused("operation_conflict"));
  assert.equal((await snapshot()).cursor, first);
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n, 0);
  await assert.rejects(f.store.transaction(async db => { await f.models.complete(db, started.completion); throw new Error("Rollback finalization"); }), /Rollback finalization/);
  assert.equal((await snapshot()).messages.at(-1)?.phase, "partial");
  await f.store.transaction(db => f.models.complete(db, started.completion));
  const final = await snapshot();
  assert.equal(final.messages.at(-1)?.text, "Native reply.");assert.equal(final.messages.at(-1)?.phase, "committed");
  assert.equal(await f.store.transaction(db => f.models.recordText(db, { ...started.target, text: "Native late" })), null);
  assert.equal((await snapshot()).cursor, final.cursor);
  await assert.rejects(f.pool.query(`INSERT INTO birbcrew_ts.job_model_streams(owner_id,job_id,segment_id,text,sequence) VALUES($1,$2,$3,'Native late',$4)`,
    [f.scope.ownerId,f.scope.jobId,started.saved.segmentId,first]), { code: "23514" });
  assert.equal(f.requests(), 1);
});

test("only confirmed abandonment turns a durable prefix into an immutable history message", async t => {
  const f = await fixture(t), started = await f.start(), text = "Incomplete e\u0301 🪶";
  await f.store.transaction(db => f.models.recordText(db, { ...started.target, text }));
  await assert.rejects(f.store.transaction(async db => { await f.models.abandon(db, { ...started.target, reason: "interrupted", termination: f.proof }); throw new Error("Rollback abandonment"); }), /Rollback abandonment/);
  assert.equal((await f.pool.query("SELECT text FROM birbcrew_ts.job_model_streams")).rows[0].text, text);
  await f.store.transaction(db => f.models.abandon(db, { ...started.target, reason: "interrupted", termination: f.proof }));
  await f.store.transaction(db => f.models.abandon(db, { ...started.target, reason: "interrupted", termination: f.proof }));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_streams")).rows[0].n, 0);
  const snapshot = await f.auth.withinSnapshot(f.actor.header, db => new JobObservation().snapshot(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId }));
  assert.deepEqual(snapshot.messages.at(-1), { messageId: `model:${started.saved.segmentId}`, role: "model", text, phase: "abandoned", truncated: false });
  const history = await f.store.transaction(db => f.jobs.history(db, f.scope.ownerId, f.scope.jobId, {}));
  assert.deepEqual(history.events.at(-1)?.payload, { kind: "message_abandoned", messageId: `model:${started.saved.segmentId}`, text });
  assert.equal(await f.store.transaction(db => f.models.recordText(db, { ...started.target, text: text + " late" })), null);
  await assert.rejects(f.store.transaction(db => f.jobs.append(db, f.scope.ownerId, f.scope.jobId, "model", { kind: "message", messageId: `model:${started.saved.segmentId}`, text, commandId: null })), { code: "23505" });
  await assert.rejects(f.store.transaction(db => f.jobs.append(db, f.scope.ownerId, f.scope.jobId, "owner", { kind: "message_abandoned", messageId: "fake", text })));
  await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof }));
  await assert.rejects(f.store.transaction(db => f.models.recordText(db, { ...started.target, text: text + " stale" })), refused("stale_generation"));
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);assert.equal(f.requests(), 1);
});

test("concurrent model retries share one cycle identity and exactly one committed start decision", async t => {
  const f = await fixture(t);
  const rows = await Promise.all(Array.from({ length: 10 }, () => f.store.transaction(db => new JobModelSegments().reserve(db, f.input))));
  assert.equal(new Set(rows.map(row => row.segmentId)).size, 1); assert.equal(rows[0].inputDigest, canonicalDigest(f.checkpoint));
  const target = { ...f.scope, segmentId: rows[0].segmentId };
  const claims = await Promise.all(Array.from({ length: 10 }, () => f.store.transaction(db => f.models.claimStart(db, target))));
  assert.equal(claims.filter(claim => claim.kind === "start").length, 1); assert.equal(claims.filter(claim => claim.kind === "reconcile").length, 9);
  assert.equal(f.requests(), 0);
  await assert.rejects(f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof })), refused("recovery_required"));
  await assert.rejects(f.store.transaction(db => new JobOperations().reserve(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation,
    episodeId: f.input.episodeId, nativeCallId: "uncommitted-model-proposal", kind: "command", input: {} })), refused("operation_busy"));
});

test("a tool reservation racing a model cycle cannot cross the same safe boundary", async t => {
  const f = await fixture(t);
  const outcomes = await Promise.allSettled([
    f.store.transaction(db => f.models.reserve(db, f.input)),
    f.store.transaction(db => new JobOperations().reserve(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation,
      episodeId: f.input.episodeId, nativeCallId: "host-fixture-read", kind: "read", input: { path: "source.txt" } })),
  ]);
  assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
  const rejected = outcomes.find(outcome => outcome.status === "rejected"); assert.ok(rejected && rejected.status === "rejected"); assert.ok(refused("operation_busy")(rejected.reason));
  assert.equal(f.requests(), 0);
});

test("actual confined Pi output, native checkpoint and visible message commit once and roll back together", async t => {
  const f = await fixture(t), started = await f.start(); assert.equal(f.requests(), 1);
  await assert.rejects(f.store.transaction(async db => { await f.models.complete(db, started.completion); throw new Error("Model completion rolled back"); }), /rolled back/);
  assert.equal((await f.store.transaction(db => f.models.get(db, { ownerId: f.scope.ownerId, segmentId: started.saved.segmentId }))).state.kind, "started");
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_events WHERE event->>'provenance'='model'")).rows[0].n, 0);
  const saved = await f.store.transaction(db => f.models.complete(db, started.completion)); assert.equal(saved.state.kind, "completed");
  assert.deepEqual(await f.store.transaction(db => f.models.complete(db, started.completion)), saved);
  assert.deepEqual(await f.store.transaction(db => f.models.reserve(db, f.input)), saved);
  assert.equal((await f.store.transaction(db => f.models.claimStart(db, started.target))).kind, "settled");
  assert.equal(f.requests(), 1); assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_events WHERE event->>'provenance'='model'")).rows[0].n, 1);
  await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof }));
  await assert.rejects(f.store.transaction(db => f.models.claimStart(db, started.target)), refused("stale_generation"));
});

test("admitted steering prevents another model start even after the cycle was reserved", async t => {
  const f = await fixture(t), reserved = await f.store.transaction(db => f.models.reserve(db, f.input));
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: randomUUID(), action: { kind: "message", text: "New direction" } }));
  await assert.rejects(f.store.transaction(db => f.models.claimStart(db, { ...f.scope, segmentId: reserved.segmentId })), refused("operation_busy"));
  assert.equal((await f.store.transaction(db => f.models.get(db, { ownerId: f.scope.ownerId, segmentId: reserved.segmentId }))).state.kind, "reserved");
  const abandoned = await f.store.transaction(db => f.models.abandon(db, { ...f.scope, segmentId: reserved.segmentId, reason: "owner_steering", termination: f.proof }));
  assert.equal(abandoned.state.kind, "abandoned"); if (abandoned.state.kind === "abandoned") assert.equal(abandoned.state.wasStarted, false);
  assert.equal(f.requests(), 0);
});

test("urgent control wins over uncommitted inference while preserving the prior checkpoint", async t => {
  const f = await fixture(t), started = await f.start();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: randomUUID(), action: { kind: "interrupt" } }));
  await assert.rejects(f.store.transaction(db => f.models.complete(db, started.completion)), refused("operation_busy"));
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
  const abandoned = await f.store.transaction(db => f.models.abandon(db, { ...started.target, reason: "interrupted", termination: f.proof }));
  assert.equal(abandoned.state.kind, "abandoned");
  if (abandoned.state.kind === "abandoned") { assert.equal(abandoned.state.wasStarted, true); assert.equal(abandoned.state.usage.state, "unknown"); }
  await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof }));
});

test("ordinary owner messages do not discard an uncommitted inference result", async t => {
  const f = await fixture(t), started = await f.start();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: randomUUID(), action: { kind: "message", text: "  Steer e\u0301 next.\n" } }));
  await assert.rejects(f.store.transaction(db => f.models.abandon(db, { ...started.target, reason: "owner_steering", termination: f.proof })), refused("operation_conflict"));
  assert.equal((await f.store.transaction(db => f.models.complete(db, started.completion))).state.kind, "completed");
});

test("model completion cannot invent a tool result or replace authoritative native history", async t => {
  const f = await fixture(t, true), started = await f.start();
  const fabricated = settleCodingTool(started.completion.checkpoint, { role: "toolResult", toolName: "read_file", toolCallId: "native-read", timestamp: Date.now(), isError: false,
    content: [{ type: "text", text: "SDK acknowledgement pretending to be a file result" }] });
  await assert.rejects(f.store.transaction(db => f.models.complete(db, { ...started.completion, checkpoint: fabricated })), refused("operation_conflict"));
  await assert.rejects(f.store.transaction(db => f.models.complete(db, { ...started.completion, checkpoint: { ...started.completion.checkpoint, sessionId: randomUUID() } })), refused("operation_conflict"));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n, 0);
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
});

test("a never-started cycle can be abandoned with matching termination but never silently retried", async t => {
  const f = await fixture(t), reserved = await f.store.transaction(db => f.models.reserve(db, f.input)), target = { ...f.scope, segmentId: reserved.segmentId };
  await assert.rejects(f.store.transaction(db => f.models.abandon(db, { ...target, reason: "stopped", termination: { ...f.proof, workerId: randomUUID() } })), refused("operation_conflict"));
  const saved = await f.store.transaction(db => f.models.abandon(db, { ...target, reason: "stopped", termination: f.proof }));
  if (saved.state.kind !== "abandoned") throw new Error("Cycle not abandoned"); assert.equal(saved.state.wasStarted, false);
  assert.equal((await f.store.transaction(db => f.models.claimStart(db, target))).kind, "settled"); assert.equal(f.requests(), 0);
});

test("installation recovery prevents model starts and writes while preserving the original cycle identity", async t => {
  const f = await fixture(t), reserved = await f.store.transaction(db => f.models.reserve(db, f.input)), target = { ...f.scope, segmentId: reserved.segmentId };
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.store.transaction(db => f.models.claimStart(db, target)), { code: "55000" });
  await assert.rejects(f.pool.query("TRUNCATE birbcrew_ts.job_model_segments,birbcrew_ts.job_model_streams"), { code: "55000" });
  assert.equal((await f.store.transaction(db => f.models.get(db, { ownerId: f.scope.ownerId, segmentId: reserved.segmentId }))).state.kind, "reserved");
  assert.equal(f.requests(), 0);
});
