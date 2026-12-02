import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { recoveryFixture } from "./job-recovery-fixtures.ts";

test("recovery result evidence accepts only the matching completed runtime attempt and cannot be replaced", async t => {
  const f = await recoveryFixture(t), results = new JobRecoveryResults();
  const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  const observation = { jobId: operation.jobId, generation: operation.generation, operationId: operation.operationId, attemptId: operation.attemptId,
    inputDigest: operation.inputDigest, toolKind: operation.kind, containerName: `crew-attempt-${operation.attemptId}`,
    phase: { kind: "completed", result: { text: "Controlled runtime receipt; no local command executed", isError: false },
      exit: { containerId: "a".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) } } };
  for (const invalid of [
    { ...observation, jobId: randomUUID() }, { ...observation, operationId: randomUUID() }, { ...observation, attemptId: randomUUID() },
    { ...observation, generation: 2 }, { ...observation, inputDigest: "c".repeat(64) }, { ...observation, toolKind: "write" },
    { ...observation, containerName: `crew-attempt-${randomUUID()}` },
    { ...observation, phase: { kind: "running", containerId: "a".repeat(64), deadline: new Date().toISOString() } },
    { ...observation, phase: { ...observation.phase, exit: { ...observation.phase.exit, noDescendants: false } } },
  ]) await assert.rejects(f.store.transaction(db => results.record(db, { ...f.key, observation: invalid })));
  assert.equal(await f.store.transaction(db => results.get(db, operation)), null);
  assert.deepEqual(await f.store.transaction(db => results.record(db, { ...f.key, observation })), observation);
  assert.deepEqual(await f.store.transaction(db => results.record(db, { ...f.key, observation })), observation);
  await assert.rejects(f.store.transaction(db => results.record(db, { ...f.key, observation: { ...observation,
    phase: { ...observation.phase, result: { text: "Conflicting replacement", isError: false } } } })), { code: "operation_conflict" });
  assert.deepEqual(await f.store.transaction(db => results.get(db, operation)), observation);
  const prior = f.resolution(); await f.admit(prior);
  const card = await f.store.transaction(db => f.recovery.open(db, f.key)); assert.ok(card);
  assert.equal(card.terminationProven, true); assert.notEqual(card.evidenceDigest, f.card.evidenceDigest);
  assert.equal((await f.resolve(prior.commandId)).outcome.kind, "rejected");
  const late = await f.store.transaction(db => f.operations.complete(db, { ...f.key, generation: operation.generation,
    operationId: operation.operationId, attemptId: operation.attemptId, result: observation.phase.result, exit: observation.phase.exit }));
  assert.equal(late.state.kind, "uncertain", "A late activity completion cannot bypass the owner decision");
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.job_recovery_results"), { code: "55000" });
  assert.deepEqual(await f.store.transaction(db => results.get(db, operation)), observation);
});
