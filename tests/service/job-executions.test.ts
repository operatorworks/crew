import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { effectsCleanup } from "../../src/service/job-effects-contract.ts";
import { brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { releaseSqlFixture, releaseInputFixture } from "./job-execution-fixtures.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { JobExecutions, type JobExecution } from "../../src/service/job-executions.ts";
import { JobOperations, OperationRefused } from "../../src/service/job-operations.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
const target = (value: JobExecution) => ({ ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId });
// Synthetic observations exercise SQL authority only. The native supervisor must
// prove worker death before it can construct the production termination receipt.
const termination = (value: JobExecution) => ({ workerId: value.workerId, terminatedAt: new Date().toISOString(), evidenceDigest: "a".repeat(64) });
async function fixture(t: TestContext) {
  const { store, auth, pool } = await nativeDatabase(t), actor = await enrolled(auth);
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
  const jobs = new JobStore(), executions = new JobExecutions(), operations = new JobOperations();
  const scopes: Pick<JobExecution, "ownerId" | "jobId">[] = [];
  for (let i = 0; i < 4; i++) {
    const jobId = randomUUID();
    await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId: randomUUID(), title: `Execution ${i}`, text: "Run an independent job" }));
    scopes.push({ ownerId: actor.ownerId, jobId });
  }
  const acquire = async (input = scopes[0]) => {
    const result = await store.transaction(db => executions.acquire(db, input));
    assert.ok(result.kind === "acquired" || result.kind === "existing"); return result.execution;
  };
  return { store, pool, jobs, executions, operations, scopes, acquire };
}

test("concurrent jobs of one agent share exactly two slots across independent workers", async t => {
  const f = await fixture(t);
  const results = await Promise.all(f.scopes.map(scope => f.store.transaction(db => new JobExecutions().acquire(db, scope))));
  const acquired = results.filter(result => result.kind === "acquired");
  assert.equal(acquired.length, 2); assert.equal(results.filter(result => result.kind === "waiting_capacity").length, 2);
  assert.equal(new Set(acquired.map(result => result.execution.slot)).size, 2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_authority")).rows[0].n, 2);
});

test("lost claim replies preserve the original worker and generation instead of authorizing another launch", async t => {
  const f = await fixture(t), saved = await f.acquire();
  const retries = await Promise.all(Array.from({ length: 10 }, () => f.store.transaction(db => new JobExecutions().acquire(db, f.scopes[0]))));
  assert.ok(retries.every(result => result.kind === "existing" && result.execution.workerId === saved.workerId && result.execution.generation === 1));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n, 1);
  await assert.rejects(f.store.transaction(db => f.executions.heartbeat(db, { ...target(saved), workerId: randomUUID() })), refused("stale_generation"));
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_execution_slots SET worker_id=$1 WHERE slot=$2", [randomUUID(), saved.slot]), { code: "23503" });
  await assert.rejects(f.pool.query(`INSERT INTO birbcrew_ts.job_executions(owner_id,job_id,generation,worker_id,adoption_id,slot,state)
    VALUES($1,$2,1,$3,$4,$5,'{"kind":"active"}')`, [f.scopes[1].ownerId, f.scopes[1].jobId, randomUUID(), randomUUID(), saved.slot]), { code: "23505" });
});

test("expired heartbeats retain resources and never admit a competing generation or third job", async t => {
  const f = await fixture(t), a = await f.acquire(), b = await f.acquire(f.scopes[1]);
  await f.pool.query("UPDATE birbcrew_ts.job_execution_slots SET heartbeat_at=clock_timestamp()-interval '1 day'");
  assert.equal((await f.acquire()).workerId, a.workerId); assert.equal((await f.acquire(f.scopes[1])).workerId, b.workerId);
  assert.deepEqual(await f.store.transaction(db => f.executions.acquire(db, f.scopes[2])), { kind: "waiting_capacity" });
  await f.store.transaction(db => f.executions.heartbeat(db, target(a)));
  assert.equal((await f.pool.query("SELECT termination_proven FROM birbcrew_ts.job_execution_slots WHERE slot=$1", [a.slot])).rows[0].termination_proven, false);
});

test("unsettled effects block slot release; matching termination and settlement permit a fenced successor", async t => {
  const f = await fixture(t), a = await f.acquire(), job = await f.store.transaction(db => f.jobs.get(db, a.ownerId, a.jobId));
  const scope = { ownerId: a.ownerId, jobId: a.jobId, generation: a.generation };
  const operation = await f.store.transaction(db => f.operations.reserve(db, { ...scope, episodeId: job.activeEpisode, nativeCallId: "unsettled", kind: "command", input: { command: "one effect" } }));
  const attempt = { ...scope, operationId: operation.operationId, attemptId: operation.attemptId };
  await f.store.transaction(db => f.operations.claimStart(db, attempt));
  await f.store.transaction(db => f.operations.markUncertain(db, { ...attempt, reason: "lost_reply" }));
  const proof = termination(a);
  await assert.rejects(f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...target(a), termination: proof })), refused("recovery_required"));
  assert.equal((await f.acquire()).workerId, a.workerId);
  await f.store.transaction(db => f.operations.complete(db, { ...attempt, result: { text: "retained actual result", isError: false }, exit: {
    containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "c".repeat(64) } }));
  await assert.rejects(f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...target(a), termination: { ...proof, workerId: randomUUID() } })), refused("operation_conflict"));
  const released = await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...target(a), termination: proof }));
  assert.equal(released.state.kind, "released");
  assert.deepEqual(await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...target(a), termination: proof })), released);
  const next = await f.acquire(); assert.equal(next.generation, 2); assert.notEqual(next.workerId, a.workerId);
  await assert.rejects(f.store.transaction(db => f.executions.heartbeat(db, target(a))), refused("stale_generation"));
  await assert.rejects(f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...target(a), termination: proof })), refused("stale_generation"));
  await assert.rejects(f.store.transaction(db => f.operations.reserve(db, { ...scope, episodeId: job.activeEpisode, nativeCallId: "old-worker-new-call", kind: "command", input: {} })), refused("stale_generation"));
});

test("transaction failures roll back both release authority and slot assignment", async t => {
  const f = await fixture(t);
  await assert.rejects(f.store.transaction(async db => { await f.executions.acquire(db, f.scopes[0]); throw new Error("Claim not committed"); }), /not committed/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n, 0);
  const a = await f.acquire(), proof = termination(a);
  await assert.rejects(f.store.transaction(async db => { await releaseSqlFixture(db, f.executions, { ...target(a), termination: proof }); throw new Error("Release not committed"); }), /not committed/);
  assert.equal((await f.acquire()).workerId, a.workerId);
  assert.equal((await f.pool.query("SELECT phase FROM birbcrew_ts.job_execution_authority WHERE job_id=$1", [a.jobId])).rows[0].phase, "active");
});

test("parked, paused and terminal jobs do not acquire execution slots", async t => {
  const f = await fixture(t);
  for (const [index, change] of [{ desired: "paused" }, { desired: "stopped" }, { work: "watching_pr" }, { work: "waiting_owner" }].entries()) {
    const scope = f.scopes[index], prior = await f.store.transaction(db => f.jobs.get(db, scope.ownerId, scope.jobId));
    await f.pool.query("UPDATE birbcrew_ts.coding_jobs SET state=$2 WHERE job_id=$1", [scope.jobId, JSON.stringify({ ...prior, ...change })]);
    assert.deepEqual(await f.store.transaction(db => f.executions.acquire(db, scope)), { kind: "parked" });
  }
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n, 0);
});

test("installation recovery freezes slot writes while retaining the current claim", async t => {
  const f = await fixture(t), saved = await f.acquire();
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.store.transaction(db => f.executions.acquire(db, f.scopes[1])), { code: "55000" });
  await assert.rejects(f.store.transaction(db => f.executions.heartbeat(db, target(saved))), { code: "55000" });
  await assert.rejects(f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...target(saved), termination: termination(saved) })), { code: "55000" });
  await assert.rejects(f.pool.query("TRUNCATE birbcrew_ts.job_executions CASCADE"), { code: "55000" });
  assert.equal((await f.acquire()).workerId, saved.workerId);
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
});

test("a committed release intent fences work and retains capacity until physical runtime acknowledgment", async t => {
  const f = await fixture(t), a = await f.acquire(), b = await f.acquire(f.scopes[1]), proof = termination(a), value = await f.store.transaction(db => releaseInputFixture(db, f.executions, { ...target(a), termination: proof }));
  await assert.rejects(f.store.transaction(db => f.executions.release(db, value)), refused("recovery_required"));
  const intent = await f.store.transaction(db => f.executions.prepareRelease(db, { ...target(a), termination: proof })); assert.equal(intent.state.kind, "releasing");
  const retry = await f.store.transaction(db => f.executions.acquire(db, f.scopes[0])); assert.equal(retry.kind, "releasing");
  assert.deepEqual(retry.execution, intent);
  await f.pool.query("UPDATE birbcrew_ts.job_execution_slots SET heartbeat_at=clock_timestamp()-interval '1 day'");
  assert.deepEqual(await f.store.transaction(db => f.executions.acquire(db, f.scopes[2])), { kind: "waiting_capacity" });
  await assert.rejects(f.store.transaction(db => f.executions.heartbeat(db, target(a))), refused("stale_generation"));
  await assert.rejects(f.store.transaction(db => f.operations.adopt(db, { ownerId: a.ownerId, jobId: a.jobId, previousGeneration: a.generation, adoptionId: randomUUID() })), refused("recovery_required"));
  const job = await f.store.transaction(db => f.jobs.get(db, a.ownerId, a.jobId));
  await assert.rejects(f.store.transaction(db => f.operations.reserve(db, { ownerId: a.ownerId, jobId: a.jobId, generation: a.generation,
    episodeId: job.activeEpisode, nativeCallId: "after-release-intent", kind: "command", input: {} })), refused("stale_generation"));
  await assert.rejects(f.store.transaction(async db => { await f.executions.release(db, value); throw new Error("Final release rolled back"); }), /rolled back/);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.scopes[0])))?.state.kind, "releasing");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 2);
  await f.store.transaction(db => f.executions.release(db, value));
  assert.equal((await f.acquire()).generation, 2); assert.equal((await f.acquire(f.scopes[1])).workerId, b.workerId);
});

test("slot release requires the complete backend set and the exact SQL adoption", async t => {
  const f = await fixture(t), a = await f.acquire(), terminationProof = termination(a);
  const value = await f.store.transaction(db => releaseInputFixture(db, f.executions, { ...target(a), termination: terminationProof }));
  await f.store.transaction(db => f.executions.prepareRelease(db, { ...target(a), termination: terminationProof }));
  const missing = structuredClone(value.effects); Reflect.deleteProperty(missing.coverage, "broker");
  await assert.rejects(f.store.transaction(db => f.executions.release(db, { ...value, effects: missing })));
  const wrong = structuredClone(value.effects), adoptionId = randomUUID();
  wrong.coverage.runtime.registry.jobs[0].adoptionId = adoptionId; wrong.coverage.broker.registry.jobs[0].adoptionId = adoptionId;
  if (!wrong.coverage.allocator.registry.authority) assert.fail(); wrong.coverage.allocator.registry.authority.adoptionId = adoptionId;
  const { evidenceDigest: _, ...body } = wrong; const validButUnrelated = effectsCleanup.parse({ ...body, evidenceDigest: canonicalDigest(body) });
  await assert.rejects(f.store.transaction(db => f.executions.release(db, { ...value, effects: validButUnrelated })), refused("operation_conflict"));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [a.jobId])).rows[0].n, 1);
  await f.store.transaction(db => f.executions.release(db, value));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [a.jobId])).rows[0].n, 0);
});

test("released backend evidence preserves retained NUL results and their original digest", async t => {
  const f = await fixture(t), execution = await f.acquire();
  const scope = target(execution), proof = termination(execution);
  const job = await f.store.transaction(db => f.jobs.get(db, scope.ownerId, scope.jobId));
  const operationScope = { ownerId: scope.ownerId, jobId: scope.jobId, generation: scope.generation };
  const operation = await f.store.transaction(db => f.operations.reserve(db, { ...operationScope, episodeId: job.activeEpisode,
    nativeCallId: "retained-nul", kind: "read", input: { kind: "read", path: "source.txt" } }));
  const operationTarget = { ...operationScope, operationId: operation.operationId, attemptId: operation.attemptId };
  await f.store.transaction(db => f.operations.claimStart(db, operationTarget));
  const result = { text: 'Retained\u0000 e\u0301 {"$crewCodingJSON":"literal"}', isError: false };
  const exit = { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "c".repeat(64) };
  await f.store.transaction(db => f.operations.complete(db, { ...operationTarget, result, exit }));
  const installationId = randomUUID(), effects = controlledCleanup({ installationId, ...scope, adoptionId: execution.adoptionId,
    attempts: [{ jobId: scope.jobId, generation: scope.generation, operationId: operation.operationId, attemptId: operation.attemptId,
      inputDigest: operation.inputDigest, toolKind: operation.kind, containerName: `crew-attempt-${operation.attemptId}`, phase: { kind: "completed", result, exit } }] });
  await f.store.transaction(db => f.executions.prepareRelease(db, { ...scope, termination: proof }));
  const released = await f.store.transaction(db => f.executions.release(db, { ...scope, termination: proof, installationId, effects }));
  const read = await f.store.transaction(db => f.executions.get(db, { ownerId: scope.ownerId, jobId: scope.jobId }));
  assert.deepEqual(read, released);
  assert.ok(read && "effects" in read.state);
  assert.deepEqual(read.state.effects, effects);
});

test("broker workspace preparation is immutable and bound to the current execution adoption", async t => {
  const f = await fixture(t), saved = await f.acquire(), scope = target(saved), installationId = randomUUID();
  // Controlled resource receipt for SQL storage. The Root proof qualifies the
  // actual allocator lease and private broker API without credentials.
  const preparation = brokerWorkspacePreparation.parse({ version: 1, jobId: saved.jobId, generation: saved.generation, adoptionId: saved.adoptionId,
    identity: { installationId, instanceId: randomUUID(), policyDigest: "a".repeat(64) }, workspaceLeaseDigest: "b".repeat(64), preparedAt: new Date().toISOString() });
  const record = (value: unknown) => f.store.transaction(db => f.executions.recordBrokerWorkspace(db, { ...scope, installationId, preparation: value }));
  await assert.rejects(record({ ...preparation, adoptionId: randomUUID() }), refused("operation_conflict"));
  assert.equal(await f.store.transaction(db => f.executions.brokerWorkspace(db, scope)), null);
  assert.deepEqual(await record(preparation), preparation);
  assert.deepEqual(await record({ ...preparation, preparedAt: new Date(Date.now() + 1000).toISOString() }), preparation);
  await assert.rejects(record({ ...preparation, workspaceLeaseDigest: "c".repeat(64) }), refused("operation_conflict"));
  await assert.rejects(record({ ...preparation, identity: { ...preparation.identity, instanceId: randomUUID() } }), refused("operation_conflict"));
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_executions SET broker_workspace=NULL WHERE job_id=$1", [saved.jobId]), { code: "23514" });
  assert.deepEqual(await f.store.transaction(db => f.executions.brokerWorkspace(db, scope)), preparation);
  await f.store.transaction(db => f.executions.prepareRelease(db, { ...scope, termination: termination(saved) }));
  await assert.rejects(record(preparation), refused("operation_conflict"));
});
