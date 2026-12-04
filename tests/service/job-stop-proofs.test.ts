import { controlledCleanup } from "./job-effects-fixture.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { runtimeAttempt } from "../../src/service/job-runtime-state.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobStopProofs } from "../../src/service/job-stop-proofs.ts";
import { recoveryFixture } from "./job-recovery-fixtures.ts";

async function stopInput(f: Awaited<ReturnType<typeof recoveryFixture>>, commandId: string) {
  const execution = await f.store.transaction(db => f.executions.get(db, f.key)); assert.ok(execution);
  const installationId = randomUUID();
  return { ...f.scope, commandId, installationId, noDescendants: true,
    effects: controlledCleanup({ installationId, jobId: f.scope.jobId, generation: f.scope.generation, adoptionId: execution.adoptionId, kind: "terminated" }) };
}
test("a stop acknowledgment binds the exact applied owner consent and execution without inventing an outcome", async t => {
  const f = await recoveryFixture(t), proofs = new JobStopProofs(), command = f.resolution();
  const input = await stopInput(f, command.commandId);
  assert.equal(await f.store.transaction(db => proofs.consent(db, f.key)), null);
  await assert.rejects(f.store.transaction(db => proofs.record(db, input)), { code: "operation_conflict" });
  await f.admit(command); await f.resolve(command.commandId);
  assert.equal(await f.store.transaction(db => proofs.consent(db, f.key)), command.commandId);
  // This SQL test supplies a controlled runtime acknowledgment. Only the
  // separate privileged fixture can qualify an actual container death.
  const saved = await f.store.transaction(db => proofs.record(db, input));
  assert.equal(saved.noDescendants, true); assert.equal(saved.commandId, command.commandId);
  assert.deepEqual(await f.store.transaction(db => proofs.record(db, input)), saved);
  assert.equal((await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }))).state.kind, "uncertain");
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "active");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).execution.kind, "recovery_required");
  assert.equal((await f.pool.query("SELECT birbcrew_ts.repository_stopped_for_owner($1,$2) AS permitted", [f.key.jobId, f.scope.generation])).rows[0].permitted, true);
  assert.equal((await f.pool.query("SELECT birbcrew_ts.repository_stopped_for_owner($1,$2) AS permitted", [f.key.jobId, f.scope.generation + 1])).rows[0].permitted, false);
});

test("a proof cannot move between workers, generations, installations or owner decisions", async t => {
  const f = await recoveryFixture(t), proofs = new JobStopProofs(), command = f.resolution(); await f.admit(command); await f.resolve(command.commandId);
  const input = await stopInput(f, command.commandId);
  for (const changed of [{ workerId: randomUUID() }, { generation: f.scope.generation + 1 }, { commandId: randomUUID() }]) await assert.rejects(f.store.transaction(db => proofs.record(db, { ...input, ...changed })));
  await f.store.transaction(db => proofs.record(db, input));
  await assert.rejects(f.store.transaction(db => proofs.record(db, { ...input, installationId: randomUUID() })), { code: "operation_conflict" });
  assert.equal(f.requests(), 0);
});

test("a stop proof rolls back atomically and cannot be created while recovery is frozen", async t => {
  const f = await recoveryFixture(t), proofs = new JobStopProofs(), command = f.resolution(); await f.admit(command); await f.resolve(command.commandId);
  const input = await stopInput(f, command.commandId);
  await assert.rejects(f.store.transaction(async db => { await proofs.record(db, input); throw new Error("Rollback physical acknowledgment"); }), /Rollback physical/);
  assert.equal(await f.store.transaction(db => proofs.get(db, f.scope)), null);
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.store.transaction(db => proofs.record(db, input)), { code: "55000" });
  assert.equal(await f.store.transaction(db => proofs.get(db, f.scope)), null);
});

test("late activity replies cannot rewrite an owner-retained unknown receipt after delivery", async t => {
  for (const response of ["completed", "uncertain"] as const) await t.test(response, async t => {
    const f = await recoveryFixture(t), proofs = new JobStopProofs(), command = f.resolution(); await f.admit(command); await f.resolve(command.commandId);
    const input = await stopInput(f, command.commandId); await f.store.transaction(db => proofs.record(db, input));
    const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
    const target = { ...f.key, generation: operation.generation, operationId: operation.operationId, attemptId: operation.attemptId };
    const retained = await f.store.transaction(db => f.operations.delivered(db, target));
    // Controlled SQL observation, not a claimed physical runtime result.
    const late = response === "completed" ? await f.store.transaction(db => f.operations.complete(db, { ...target, result: { text: "late observation", isError: false },
      exit: { containerId: "a".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) } })) :
      await f.store.transaction(db => f.operations.markUncertain(db, { ...target, reason: "handle_unproven" }));
    assert.deepEqual(late, retained);
    assert.deepEqual(await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId })), retained);
  });
});

test("a claimed termination acknowledgment cannot contain a running, unproven, foreign or newer attempt", async t => {
  const f = await recoveryFixture(t), proofs = new JobStopProofs(), command = f.resolution(); await f.admit(command); await f.resolve(command.commandId);
  const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  assert.ok(operation.generation !== null);
  const attempt = { jobId: f.key.jobId, generation: operation.generation, operationId: operation.operationId, attemptId: operation.attemptId,
    inputDigest: operation.inputDigest, toolKind: "command", containerName: "crew-attempt-" + operation.attemptId };
  const input = await stopInput(f, command.commandId);
  for (const observation of [
    { ...attempt, phase: { kind: "running", containerId: "a".repeat(64), deadline: new Date(Date.now() + 60_000).toISOString() } },
    { ...attempt, phase: { kind: "uncertain", containerId: null, reason: "handle_unproven", termination: null } },
    { ...attempt, jobId: randomUUID(), phase: { kind: "cancelled" } },
    { ...attempt, generation: operation.generation + 1, phase: { kind: "cancelled" } },
  ]) {
    const invalid = structuredClone(input.effects); invalid.coverage.runtime.registry.attempts = [runtimeAttempt.parse(observation)];
    const { evidenceDigest: _, ...body } = invalid;
    await assert.rejects(f.store.transaction(db => proofs.record(db, { ...input, effects: { ...body, evidenceDigest: canonicalDigest(body) } })));
  }
  assert.equal(await f.store.transaction(db => proofs.get(db, f.scope)), null);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "active");
});
