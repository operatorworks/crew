import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";
import { finalizeRecoveryCleanup } from "../../src/service/job-recovery-cleanups.ts";
import { cleanupFixture as fixture } from "./job-recovery-cleanup-fixtures.ts";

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
