import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { recoveryFixture } from "./job-recovery-fixtures.ts";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";
import { runtimeAttempt } from "../../src/service/job-runtime-state.ts";
import { finalizeRecoveryCleanup } from "../../src/service/job-recovery-cleanups.ts";

async function fixture(t: TestContext) {
  const f = await recoveryFixture(t), directory = await mkdtemp(join(tmpdir(), "crew-cleanup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID(), jobId: f.key.jobId };
  const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  const attempt = runtimeAttempt.parse({ jobId: operation.jobId, generation: operation.generation,
    operationId: operation.operationId, attemptId: operation.attemptId, inputDigest: operation.inputDigest,
    toolKind: operation.kind, containerName: `crew-attempt-${operation.attemptId}`,
    phase: { kind: "uncertain", containerId: "b".repeat(64), reason: "result_unproven", termination: {
      containerId: "b".repeat(64), terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "a".repeat(64) } } });
  // Controlled private-runtime observations: these are storage/kernel-lock
  // lifecycle checks, not proof that a repository process physically ran here.
  const runtime = { async adopt() { return f.scope.generation; }, async quiesce() {} };
  return { ...f, config, operation, attempt, runtime,
    release: (attempts: unknown[]) => withJobModelWorker(config, f.store,
      worker => worker.releaseRecovery({ ...f.scope, attempts }, runtime)) };
}

test("cleanup rejects omitted, live, duplicated and foreign attempts without fencing or releasing capacity", async t => {
  const f = await fixture(t);
  for (const attempts of [[], [{ ...f.attempt, jobId: randomUUID() }], [f.attempt, f.attempt],
    [{ ...f.attempt, inputDigest: "c".repeat(64) }], [{ ...f.attempt, generation: 2 }],
    [{ ...f.attempt, phase: { kind: "uncertain", containerId: null, reason: "handle_unproven", termination: null } }]]) {
    await assert.rejects(f.release(attempts), { code: "recovery_required" });
  }
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "active");
  assert.equal((await f.pool.query("SELECT phase FROM birbcrew_ts.job_execution_authority")).rows[0].phase, "active");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_artifacts")).rows[0].n, 0);
});

test("lost runtime cleanup acknowledgment retains its prepared slot, then releases without settling or retrying the unknown effect", async t => {
  const f = await fixture(t), checkpoint = await f.readCheckpoint(); let acknowledgments = 0;
  f.runtime.quiesce = async () => { if (++acknowledgments === 1) throw new Error("Lost physical quiescence acknowledgment"); };
  await assert.rejects(f.release([f.attempt]), /Lost physical/);
  const prepared = await f.store.transaction(db => f.executions.get(db, f.key));
  assert.ok(prepared && prepared.state.kind === "releasing" && "cleanup" in prepared.state);
  assert.equal((await f.pool.query("SELECT phase FROM birbcrew_ts.job_execution_authority")).rows[0].phase, "quiesced");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_recovery_cleanups")).rows[0].n, 0);
  await assert.rejects(f.store.transaction(db => finalizeRecoveryCleanup(db, prepared.state.kind !== "active" && "cleanup" in prepared.state ? prepared.state.cleanup : null)), { code: "recovery_required" });
  const artifactId = prepared.state.cleanup.attemptsArtifactId;
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_artifacts SET body='{}' WHERE artifact_id=$1", [artifactId]), { code: "23514" });
  await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1", [artifactId]), { code: "23514" });
  await assert.rejects(withJobModelWorker({ ...f.config, installationId: randomUUID() }, f.store,
    worker => worker.releaseRecovery({ ...f.scope, attempts: [f.attempt] }, f.runtime)), { code: "recovery_required" });
  await withJobModelWorker(f.config, f.store, async worker => {
    assert.equal((await worker.releaseRecovery({ ...f.scope, attempts: [f.attempt] }, f.runtime)).state.kind, "released");
    await assert.rejects(worker.advance(f.input, { profile: f.profile, signal: new AbortController().signal }), { code: "recovery_required" });
  });
  assert.equal(acknowledgments, 2);
  assert.deepEqual(await f.readCheckpoint(), checkpoint);
  assert.deepEqual(await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId })), f.operation);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_recovery_cleanups")).rows[0].n, 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NULL AND termination_proven")).rows[0].n, 2);
  await assert.rejects(f.store.transaction(db => f.operations.adopt(db, { ...f.key, previousGeneration: 1, adoptionId: randomUUID() })), { code: "recovery_required" });
  const record = (await f.pool.query("SELECT record FROM birbcrew_ts.job_recovery_cleanups")).rows[0].record;
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_recovery_cleanups SET record=$1", [record]), { code: "23514" });
  await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.job_recovery_cleanups"), { code: "23514" });
  assert.equal(f.requests(), 0);
});
