import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobCommands } from "../../src/service/job-commands.ts";
import { recoveryFixture as fixture } from "./job-recovery-fixtures.ts";

for (const kind of ["command", "model"] as const) test(`a ${kind} recovery card retains unknown work and capacity after owner Stop`, async t => {
  const f = await fixture(t, kind), priorCheckpoint = await f.readCheckpoint();
  assert.equal(f.card.terminationProven, false); assert.deepEqual(f.card.dispositions, ["retain_uncertainty_and_stop"]);
  assert.deepEqual(await f.store.transaction(db => f.recovery.open(db, f.key)), f.card);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).revision, f.card.jobRevision);
  const input = f.resolution(); await f.admit(input);
  const applied = await f.resolve(input.commandId); assert.equal(applied.outcome.kind, "applied");
  assert.deepEqual(await f.resolve(input.commandId), applied);
  assert.deepEqual(await f.admit(input), applied);
  const job = await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId));
  assert.equal(job.desired, "stopped"); assert.equal(job.execution.kind, "recovery_required");
  assert.deepEqual(await f.readCheckpoint(), priorCheckpoint);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "active");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [f.key.jobId])).rows[0].n, 1);
  assert.equal(await f.store.transaction(db => f.recovery.open(db, f.key)), null, "An accepted retain-and-stop card must not reopen");
  assert.equal(f.requests(), 0);
  if (kind === "command") assert.equal((await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }))).state.kind, "uncertain");
});

test("changed job/evidence and closed cards reject stale cross-device resolutions with stable receipts", async t => {
  const f = await fixture(t), stale = f.resolution();
  const message = await f.admit({ commandId: randomUUID(), action: { kind: "message", text: "This message cannot clear recovery." } });
  const updated = await f.store.transaction(db => f.recovery.open(db, f.key)); assert.ok(updated);
  assert.equal(updated.cardId, f.card.cardId); assert.equal(updated.version, f.card.version + 1);
  await f.admit(stale); assert.equal((await f.resolve(stale.commandId)).outcome.kind, "rejected");
  const fresh = { ...f.resolution(), action: { ...f.resolution().action, version: updated.version, jobRevision: updated.jobRevision } };
  await f.admit(fresh); assert.equal((await f.resolve(fresh.commandId)).outcome.kind, "applied");
  const duplicateDevice = { ...fresh, commandId: randomUUID() }; await f.admit(duplicateDevice);
  assert.equal((await f.resolve(duplicateDevice.commandId)).outcome.kind, "rejected");
  const job = await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId)); assert.equal(job.execution.kind, "recovery_required");
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, message.commandId))).outcome.kind, "rejected");
});

test("no unproven card can authorize a replacement effect or adopt a fabricated result", async t => {
  const f = await fixture(t);
  for (const disposition of ["authorize_linked_operation", "adopt_verified_result"]) {
    const input = { ...f.resolution(), action: { ...f.resolution().action, disposition, acknowledgePossibleDuplication: true,
      ...(disposition === "authorize_linked_operation" ? {scopeArtifactId:randomUUID(),scopeDigest:"b".repeat(64)} : {}) } };
    await f.admit(input); const saved = await f.resolve(input.commandId); assert.equal(saved.outcome.kind, "rejected"); assert.deepEqual(await f.resolve(input.commandId), saved);
  }
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n, 1);
  assert.equal(f.requests(), 0);
});

test("a changed runtime observation invalidates consent even when the job revision did not change", async t => {
  const f = await fixture(t), input = f.resolution();
  const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  await f.store.transaction(db => f.operations.markUncertain(db, { ...f.key, generation: operation.generation, operationId: operation.operationId, attemptId: operation.attemptId, reason: "handle_unproven" }));
  await f.admit(input); assert.equal((await f.resolve(input.commandId)).outcome.kind, "rejected");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).desired, "running");
  const card = await f.store.transaction(db => f.recovery.open(db, f.key)); assert.ok(card);
  assert.notEqual(card.evidenceDigest, f.card.evidenceDigest); assert.equal(card.version, f.card.version + 1);
});

test("retain-and-stop remains admissible at the owner queue limit", async t => {
  const f = await fixture(t);
  await f.auth.within(f.actor.header, async (db, actor) => {
    for (let i = 0; i < 256; i++) await f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text: "Retain queued owner message " + i } });
  });
  await assert.rejects(f.admit({ commandId: randomUUID(), action: { kind: "message", text: "Queue is full" } }), { code: "job_queue_full" });
  const card = await f.store.transaction(db => f.recovery.open(db, f.key)); assert.ok(card);
  const input = { ...f.resolution(), action: { ...f.resolution().action, version: card.version, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } };
  assert.equal((await f.admit(input)).outcome.kind, "admitted");
  assert.equal((await f.resolve(input.commandId)).outcome.kind, "applied");
  assert.deepEqual(await f.store.transaction(db => new JobCommands().pending(db, f.key)), []);
});

test("a rolled-back resolution leaves its receipt, card, desired state, and uncertain attempt intact", async t => {
  const f = await fixture(t), input = f.resolution(); await f.admit(input);
  await assert.rejects(f.store.transaction(async db => { await f.recovery.resolve(db, { ...f.key, commandId: input.commandId }); throw new Error("Rollback consent"); }), /Rollback consent/);
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, input.commandId))).outcome.kind, "admitted");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).desired, "running");
  assert.deepEqual(await f.store.transaction(db => f.recovery.open(db, f.key)), f.card);
  assert.equal((await f.resolve(input.commandId)).outcome.kind, "applied");
});
