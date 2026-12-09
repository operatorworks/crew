import { effectCompletion, effectRetirement, operationCompletion, completionFinishedAt } from "../../src/service/job-effect-contract.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { readNativeResult } from "../../src/service/job-native-results.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { TestContext } from "node:test";
import { JobOperations, OperationRefused } from "../../src/service/job-operations.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { prepareWorkspaceOperation } from "../../src/service/job-operation-preparation.ts";
import { jobOperationDescriptors } from "../../src/service/job-tool-catalog.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
const termination = () => ({ workerId: randomUUID(), terminatedAt: new Date().toISOString(), evidenceDigest: "a".repeat(64) });
const exit = () => ({ containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "c".repeat(64) } as const);
async function fixture(t: TestContext) {
  const { store, auth, pool } = await nativeDatabase(t), actor = await enrolled(auth);
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
  const jobs = new JobStore(), journal = new JobOperations(), jobId = randomUUID();
  await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId: randomUUID(), title: "Operations", text: "Inspect this fixture" }));
  const job = await store.transaction(db => jobs.get(db, actor.ownerId, jobId));
  const adoptionId = randomUUID();
  const generation = await store.transaction(db => journal.adopt(db, { ownerId: actor.ownerId, jobId, previousGeneration: 0, adoptionId }));
  const scope = { ownerId: actor.ownerId, jobId, generation };
  const request = { ...scope, episodeId: job.activeEpisode, nativeCallId: "native-1", kind: "command", input: { command: "printf 'hello'", purpose: "test", cwd: "." } };
  const op = await store.transaction(db => journal.reserve(db, request));
  const target = { ...scope, operationId: op.operationId, attemptId: op.attemptId };
  return { store, pool, journal, scope, request, target, op, adoptionId, auth, actor, jobs, member };
}

test("reservation binds model input and immutable executable preparation with separate exact digests", async t => {
  const f = await fixture(t), expected = prepareWorkspaceOperation("command");
  assert.equal(f.op.backend,"runtime"); assert.equal(f.op.capability,"workspace_command");
  assert.equal(f.op.inputDigest,canonicalDigest(f.request.input));
  assert.deepEqual(f.op.prepared,expected.prepared); assert.equal(f.op.preparedDigest,expected.preparedDigest);
  assert.notEqual(f.op.inputDigest,f.op.preparedDigest);
  const catalog = await f.pool.query('SELECT kind,descriptor,descriptor_digest AS "descriptorDigest" FROM birbcrew_ts.job_operation_catalog ORDER BY kind');
  assert.deepEqual(catalog.rows,jobOperationDescriptors);
  const { rows: [row] } = await f.pool.query('SELECT prepared_json,prepared_digest FROM birbcrew_ts.job_operations WHERE operation_id=$1',[f.op.operationId]);
  assert.equal(row.prepared_json,canonical(expected.prepared)); assert.equal(row.prepared_digest,canonicalDigest(expected.prepared));
  assert.deepEqual(await f.store.transaction(db => f.journal.reserve(db,f.request)),f.op);
});

test("SQL refuses preparation changes, backend reassignment and forgetting a logical operation", async t => {
  const f = await fixture(t);
  for (const [sql,args] of [
    ["UPDATE birbcrew_ts.job_operations SET prepared_json=NULL WHERE operation_id=$1",[f.op.operationId]],
    ["UPDATE birbcrew_ts.job_operations SET prepared_json=prepared_json || ' ' WHERE operation_id=$1",[f.op.operationId]],
    ["UPDATE birbcrew_ts.job_operations SET backend='broker' WHERE operation_id=$1",[f.op.operationId]],
    ["UPDATE birbcrew_ts.job_operations SET capability='workspace_read' WHERE operation_id=$1",[f.op.operationId]],
    ["DELETE FROM birbcrew_ts.job_operations WHERE operation_id=$1",[f.op.operationId]],
    ["TRUNCATE birbcrew_ts.job_operations CASCADE",[]],
  ] satisfies [string,string[]][]) await assert.rejects(f.pool.query(sql,args),{ code: "23514" });
  assert.deepEqual(await f.store.transaction(db => f.journal.get(db,{ ownerId: f.scope.ownerId, operationId: f.op.operationId })),f.op);
});

async function historicalPreparationGap(pool: Awaited<ReturnType<typeof fixture>>["pool"],operationId: string) {
  // Controlled pre-migration row format. Historical execution facts never gain
  // an invented preparation merely because the current software knows a catalog.
  await pool.query("ALTER TABLE birbcrew_ts.job_operations DISABLE TRIGGER job_operation_preparation");
  try { await pool.query("UPDATE birbcrew_ts.job_operations SET prepared_json=NULL WHERE operation_id=$1",[operationId]); }
  finally { await pool.query("ALTER TABLE birbcrew_ts.job_operations ENABLE TRIGGER job_operation_preparation"); }
}

test("a historical never-started reservation prepares atomically before first dispatch", async t => {
  const f = await fixture(t); await historicalPreparationGap(f.pool,f.op.operationId);
  const old = await f.store.transaction(db => f.journal.get(db,{ ownerId: f.scope.ownerId, operationId: f.op.operationId }));
  assert.equal(old.prepared,null); assert.equal(old.preparedDigest,null);
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1",
    [f.op.operationId,JSON.stringify({ kind: "dispatched" })]),{ code: "23514" });
  const claimed = await f.store.transaction(db => f.journal.claimStart(db,f.target)); assert.equal(claimed.kind,"start");
  assert.deepEqual(claimed.operation.prepared,prepareWorkspaceOperation("command").prepared);
  assert.equal((await f.store.transaction(db => f.journal.claimStart(db,f.target))).kind,"reconcile");
});

test("historical dispatched and completed operations retain null preparation during readback and delivery", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.journal.claimStart(db,f.target));
  await historicalPreparationGap(f.pool,f.op.operationId);
  const reconciled = await f.store.transaction(db => f.journal.claimStart(db,f.target)); assert.equal(reconciled.kind,"reconcile");
  assert.equal(reconciled.operation.prepared,null);
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET prepared_json=$2 WHERE operation_id=$1",
    [f.op.operationId,canonical(prepareWorkspaceOperation("command").prepared)]),{ code: "23514" });
  const completion = { ...f.target, result: { text: "Historical result", isError: false }, exit: exit() };
  const completed = await f.store.transaction(db => f.journal.complete(db,completion)); assert.equal(completed.prepared,null);
  const stateDigest = canonicalDigest(completed.state);
  await f.store.transaction(db => f.journal.delivered(db,f.target));
  const saved = await f.store.transaction(db => f.journal.get(db,{ ownerId: f.scope.ownerId, operationId: f.op.operationId }));
  assert.equal(saved.prepared,null); assert.equal(saved.preparedDigest,null); assert.equal(saved.delivered,true);
  assert.equal(canonicalDigest(saved.state),stateDigest);
});

test("catalog drift blocks the first dispatch and operation schemas cannot change outside a migration", async t => {
  const { store, pool, journal, target } = await fixture(t);
  for (const sql of [
    "UPDATE birbcrew_ts.job_operation_catalog SET descriptor=descriptor WHERE kind='command'",
    "DELETE FROM birbcrew_ts.job_operation_catalog WHERE kind='command'",
    "TRUNCATE birbcrew_ts.job_operation_catalog CASCADE",
    "INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES('merge','{}')",
  ]) await assert.rejects(pool.query(sql), /operation catalog changes require a migration/);
  // This disposable database deliberately simulates a mismatched deployed migration.
  await pool.query("ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed");
  await pool.query("UPDATE birbcrew_ts.job_operation_catalog SET descriptor=jsonb_set(descriptor,'{requestSchemaDigest}',to_jsonb(repeat('0',64))) WHERE kind='command'");
  await pool.query("ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed");
  await assert.rejects(store.transaction(db => journal.claimStart(db, target)), refused("operation_conflict"));
  assert.equal((await store.transaction(db => journal.get(db, { ownerId: target.ownerId, operationId: target.operationId }))).state.kind, "reserved");
});

test("an admitted owner message blocks the first dispatch without erasing its reservation", async t => {
  const { store, journal, scope, request, target, auth, actor, jobs } = await fixture(t);
  await auth.within(actor.header, (db, device) => jobs.admit(db, device, scope.jobId,
    { commandId: randomUUID(), action: { kind: "message", text: "Use the other approach" } }));
  await assert.rejects(store.transaction(db => journal.claimStart(db, target)), refused("operation_busy"));
  assert.equal((await store.transaction(db => journal.reserve(db, request))).state.kind, "reserved");
  await store.transaction(db => journal.cancelBeforeDispatch(db, { ...target, reason: "owner_steering" }));
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, nativeCallId: "next" })), refused("operation_busy"));
});

test("Pause preserves an in-flight result and blocks fresh effects only for its own job", async t => {
  const { store, journal, scope, request, target, auth, actor, jobs, member } = await fixture(t);
  await store.transaction(db => journal.claimStart(db, target));
  await auth.within(actor.header, (db, device) => jobs.admit(db, device, scope.jobId,
    { commandId: randomUUID(), action: { kind: "pause" } }));
  assert.equal((await store.transaction(db => journal.claimStart(db, target))).kind, "reconcile");
  await store.transaction(db => journal.complete(db, { ...target, result: { text: "finished", isError: false }, exit: exit() }));
  assert.equal((await store.transaction(db => journal.claimStart(db, target))).kind, "settled");
  await store.transaction(db => journal.delivered(db, target));
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, nativeCallId: "next" })), refused("operation_busy"));
  const jobId = randomUUID();
  await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId,
    { jobId, commandId: randomUUID(), title: "Independent", text: "Keep working" }));
  const job = await store.transaction(db => jobs.get(db, actor.ownerId, jobId));
  const generation = await store.transaction(db => journal.adopt(db, { ownerId: actor.ownerId, jobId, previousGeneration: 0, adoptionId: randomUUID() }));
  const other = await store.transaction(db => journal.reserve(db, { ...request, jobId, generation, episodeId: job.activeEpisode }));
  assert.equal((await store.transaction(db => journal.claimStart(db,
    { ownerId: actor.ownerId, jobId, generation, operationId: other.operationId, attemptId: other.attemptId }))).kind, "start");
});

test("a confirmed pause still blocks effects after its command has been applied", async t => {
  const { store, pool, journal, scope, request, target, jobs } = await fixture(t);
  await store.transaction(db => journal.cancelBeforeDispatch(db, { ...target, reason: "owner_control" }));
  const job = await store.transaction(db => jobs.get(db, scope.ownerId, scope.jobId));
  await pool.query("UPDATE birbcrew_ts.coding_jobs SET state=$2 WHERE job_id=$1",
    [scope.jobId, JSON.stringify({ ...job, desired: "paused", execution: { kind: "paused" } })]);
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, nativeCallId: "next" })), refused("operation_busy"));
});

test("concurrent retries persist one logical attempt, one start decision and a deterministic container identity", async t => {
  const { store, pool, journal, request, target, op } = await fixture(t);
  const reserved = await Promise.all(Array.from({ length: 10 }, () => store.transaction(db => new JobOperations().reserve(db, request))));
  assert.ok(reserved.every(value => value.operationId === op.operationId && value.attemptId === op.attemptId));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n, 1);
  const claims = await Promise.all(Array.from({ length: 10 }, () => store.transaction(db => journal.claimStart(db, target))));
  assert.equal(claims.filter(claim => claim.kind === "start").length, 1);
  assert.equal(claims.filter(claim => claim.kind === "reconcile").length, 9);
  const first = claims.find(claim => claim.kind === "start"); assert.ok(first);
  assert.equal(first.containerName, `crew-attempt-${op.attemptId}`);
  assert.deepEqual(first.operation.state, { kind: "dispatched" });
  // A committed start intent followed by a process crash is still reconciliation,
  // even when no caller recorded a Docker handle or observed an external effect.
  const restarted = await store.transaction(db => new JobOperations().claimStart(db, target));
  assert.equal(restarted.kind, "reconcile");
});

test("logical identity rejects altered exact inputs, foreign scope and mismatched attempt IDs", async t => {
  const { store, journal, request, scope, target } = await fixture(t);
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, input: { ...request.input, command: request.input.command + " " } })), refused("operation_conflict"));
  await assert.rejects(store.transaction(db => journal.claimStart(db, { ...target, attemptId: randomUUID() })), refused("operation_conflict"));
  await assert.rejects(store.transaction(db => journal.get(db, { ownerId: randomUUID(), operationId: target.operationId })), refused("not_found"));
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, ownerId: randomUUID() })), refused("not_found"));
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, nativeCallId: "new-call" })), refused("operation_busy"));
  assert.equal((await store.transaction(db => journal.get(db, { ownerId: scope.ownerId, operationId: target.operationId }))).state.kind, "reserved");
});

test("lost replies retain capacity and block replacement until a real result is reconciled", async t => {
  const { store, pool, journal, request, scope, target } = await fixture(t);
  await store.transaction(db => journal.claimStart(db, target));
  await store.transaction(db => journal.markUncertain(db, { ...target, reason: "lost_reply" }));
  // Expiring an unrelated slot heartbeat cannot erase the operation intent.
  await pool.query("UPDATE birbcrew_ts.job_execution_slots SET heartbeat_at=clock_timestamp()-interval '1 day'");
  assert.equal((await store.transaction(db => new JobOperations().claimStart(db, target))).kind, "reconcile");
  await assert.rejects(store.transaction(db => journal.cancelBeforeDispatch(db, { ...target, reason: "owner_control" })), refused("recovery_required"));
  await assert.rejects(store.transaction(db => journal.quiesce(db, { ...scope, termination: termination() })), refused("recovery_required"));
  await assert.rejects(store.transaction(db => journal.adopt(db, { ownerId: scope.ownerId, jobId: scope.jobId, previousGeneration: scope.generation, adoptionId: randomUUID() })), refused("recovery_required"));
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, nativeCallId: "new-uncertain-call" })), refused("operation_busy"));
  const completion = { ...target, result: { text: "  e\u0301 exact output\n", isError: false }, exit: exit() };
  const completed = await store.transaction(db => journal.complete(db, completion));
  assert.equal(completed.state.kind, "completed");
  assert.deepEqual(await store.transaction(db => new JobOperations().complete(db, completion)), completed);
  await assert.rejects(store.transaction(db => journal.complete(db, { ...completion, result: { text: "different", isError: false } })), refused("operation_conflict"));
  // Lost native delivery reads the saved result; it cannot issue another start.
  const replay = await store.transaction(db => new JobOperations().claimStart(db, target));
  assert.equal(replay.kind, "settled"); assert.deepEqual(replay.operation.state, completed.state);
  const delivered = await store.transaction(db => journal.delivered(db, target));
  assert.equal(delivered.delivered, true);
  assert.deepEqual((await store.transaction(db => new JobOperations().get(db, { ownerId: scope.ownerId, operationId: target.operationId }))).state, completed.state);
});

test("successor generation requires quiescence and fences even previously unseen calls from the old worker", async t => {
  const { store, journal, request, scope, target, adoptionId } = await fixture(t);
  assert.equal(await store.transaction(db => journal.adopt(db, { ownerId: scope.ownerId, jobId: scope.jobId, previousGeneration: 0, adoptionId })), 1);
  await assert.rejects(store.transaction(db => journal.quiesce(db, { ...scope, termination: termination() })), refused("recovery_required"));
  await store.transaction(db => journal.cancelBeforeDispatch(db, { ...target, reason: "owner_steering" }));
  const proof = termination();
  await store.transaction(db => journal.quiesce(db, { ...scope, termination: proof }));
  await store.transaction(db => journal.quiesce(db, { ...scope, termination: proof }));
  await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, nativeCallId: "new-before-adoption" })), refused("stale_generation"));
  const successor = { ownerId: scope.ownerId, jobId: scope.jobId, previousGeneration: 1, adoptionId: randomUUID() };
  assert.equal(await store.transaction(db => journal.adopt(db, successor)), 2);
  assert.equal(await store.transaction(db => journal.adopt(db, successor)), 2);
  for (const nativeCallId of [request.nativeCallId, "never-before-seen"]) await assert.rejects(store.transaction(db => journal.reserve(db, { ...request, nativeCallId })), refused("stale_generation"));
  await assert.rejects(store.transaction(db => journal.claimStart(db, target)), refused("stale_generation"));
  const cached = await store.transaction(db => journal.reserve(db, { ...request, generation: 2 }));
  assert.equal(cached.generation, 1); assert.equal(cached.attemptId, target.attemptId); assert.equal(cached.state.kind, "cancelled");
  assert.equal((await store.transaction(db => journal.claimStart(db, { ...target, generation: 2 }))).kind, "settled");
  const next = await store.transaction(db => journal.reserve(db, { ...request, generation: 2, nativeCallId: "new-successor-call" }));
  assert.equal(next.generation, 2); assert.notEqual(next.attemptId, cached.attemptId);
});

test("uncommitted dispatch rolls back; completing an undispatched attempt or oversize output is refused", async t => {
  const { store, journal, target } = await fixture(t);
  await assert.rejects(store.transaction(async db => { await journal.claimStart(db, target); throw new Error("simulated transaction failure before commit"); }), /simulated transaction failure/);
  await assert.rejects(store.transaction(db => journal.complete(db, { ...target, result: { text: "never executed", isError: false }, exit: exit() })), refused("operation_conflict"));
  assert.equal((await store.transaction(db => journal.claimStart(db, target))).kind, "start");
  await assert.rejects(store.transaction(db => journal.complete(db, { ...target, result: { text: "💥".repeat(8193), isError: false }, exit: exit() })));
  await assert.rejects(store.transaction(db => journal.complete(db, { ...target, result: { text: "output", isError: false }, exit: { ...exit(), noDescendants: false } })));
  assert.equal((await store.transaction(db => journal.claimStart(db, target))).kind, "reconcile");
});

test("installation recovery holds stop journal writes while saved evidence remains readable", async t => {
  const { store, pool, journal, scope, target } = await fixture(t);
  await pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(store.transaction(db => journal.claimStart(db, target)), { code: "55000" });
  await assert.rejects(pool.query("TRUNCATE birbcrew_ts.job_operations CASCADE"), { code: "55000" });
  await assert.rejects(pool.query("UPDATE birbcrew_ts.job_execution_authority SET phase='active'"), { code: "55000" });
  assert.equal((await store.transaction(db => journal.get(db, { ownerId: scope.ownerId, operationId: target.operationId }))).state.kind, "reserved");
  await pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
  assert.equal((await store.transaction(db => journal.claimStart(db, target))).kind, "start");
});


test("versioned runtime evidence keeps exact SQL source, Native timestamp and ACK across retries", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.journal.claimStart(db, f.target));
  assert.ok(f.op.preparedDigest);
  const completion = effectCompletion.parse({ kind: "completed", version: 2, result: { text: "  e\u0301\u0000 exact output\n", isError: false },
    target: { ...f.target, backend: "runtime", inputDigest: f.op.inputDigest, preparedDigest: f.op.preparedDigest }, evidence: { backend: "runtime", exit: exit() } });
  const completed = await f.store.transaction(db => f.journal.completeEvidence(db, completion));
  assert.deepEqual(completed.state, completion);
  const projection = await f.store.transaction(db => readNativeResult(db, completed)); assert.ok(projection);
  assert.equal(projection.timestamp, Date.parse(completionFinishedAt(completion)));
  assert.equal(projection.content[0].text, completion.result.text);
  assert.deepEqual((await f.store.transaction(db => f.journal.completeEvidence(db, completion))).state, completion);
  await f.store.transaction(db => f.journal.delivered(db, f.target));
  if (completion.evidence.backend !== "runtime" || !("exit" in completion.evidence)) assert.fail("Expected the runtime evidence variant");
  const observation = { jobId: f.op.jobId, generation: f.scope.generation, operationId: f.op.operationId, attemptId: f.op.attemptId,
    inputDigest: f.op.inputDigest, toolKind: f.op.kind, containerName: `crew-attempt-${f.op.attemptId}`,
    phase: { kind: "retired", resultDigest: canonicalDigest(completion.result), exit: completion.evidence.exit } };
  await f.store.transaction(db => f.journal.acknowledgeResult(db, { ownerId: f.scope.ownerId, observation }));
  const stateDigest = canonicalDigest(completion);
  const replay = await f.store.transaction(db => f.journal.claimStart(db, f.target)); assert.equal(replay.kind, "settled");
  assert.equal(canonicalDigest(replay.operation.state), stateDigest);
  assert.deepEqual(await f.store.transaction(db => f.journal.acknowledgeResult(db, { ownerId: f.scope.ownerId, observation })), observation);
  assert.equal((await f.pool.query("SELECT runtime_result_receipt IS NOT NULL AS ack FROM birbcrew_ts.job_operations WHERE operation_id=$1", [f.op.operationId])).rows[0].ack, true);
  const before = (await f.pool.query("SELECT runtime_result_receipt::text AS receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [f.op.operationId])).rows[0].receipt;
  const acknowledgment = effectRetirement.parse({ version: 2, target: completion.target, resultDigest: canonicalDigest(completion.result), completionDigest: canonicalDigest(completion),
    retired: { backend: "runtime", receipt: observation } });
  assert.deepEqual(await f.store.transaction(db => f.journal.acknowledgeEffectResult(db, { ownerId: f.scope.ownerId, observation: acknowledgment })), acknowledgment);
  const row = (await f.pool.query("SELECT runtime_result_receipt::text AS receipt,effect_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [f.op.operationId])).rows[0];
  assert.equal(row.receipt, before); assert.equal(row.effect_result_receipt, null);
});

test("versioned retirement commits once and legacy ACK retries preserve the original receipt format", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.journal.claimStart(db, f.target)); assert.ok(f.op.preparedDigest);
  const completion = effectCompletion.parse({ kind: "completed", version: 2, result: { text: "exact\0e\u0301 result", isError: false }, target: {
    ...f.target, backend: "runtime", inputDigest: f.op.inputDigest, preparedDigest: f.op.preparedDigest }, evidence: { backend: "runtime", exit: exit() } });
  await f.store.transaction(db => f.journal.completeEvidence(db, completion)); await f.store.transaction(db => f.journal.delivered(db, f.target));
  if (completion.evidence.backend !== "runtime" || !("exit" in completion.evidence)) assert.fail();
  const receipt = { jobId: f.op.jobId, generation: f.scope.generation, operationId: f.op.operationId, attemptId: f.op.attemptId,
    inputDigest: f.op.inputDigest, toolKind: f.op.kind, containerName: `crew-attempt-${f.op.attemptId}`,
    phase: { kind: "retired", resultDigest: canonicalDigest(completion.result), exit: completion.evidence.exit } };
  const observation = effectRetirement.parse({ version: 2, target: completion.target, resultDigest: canonicalDigest(completion.result), completionDigest: canonicalDigest(completion),
    retired: { backend: "runtime", receipt } });
  for (let retry = 0; retry < 2; retry++) assert.deepEqual(await f.store.transaction(db => f.journal.acknowledgeEffectResult(db, { ownerId: f.scope.ownerId, observation })), observation);
  assert.deepEqual(await f.store.transaction(db => f.journal.acknowledgeResult(db, { ownerId: f.scope.ownerId, observation: receipt })), receipt);
  const row = (await f.pool.query(`SELECT runtime_result_receipt,effect_result_receipt,
    birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt) AS acknowledged FROM birbcrew_ts.job_operations WHERE operation_id=$1`, [f.op.operationId])).rows[0];
  assert.equal(row.runtime_result_receipt, null); assert.equal(row.acknowledged, true); assert.deepEqual(codingJson.read(row.effect_result_receipt), observation);
  assert.deepEqual((await f.store.transaction(db => f.journal.get(db, { ownerId: f.scope.ownerId, operationId: f.op.operationId }))).state, completion);
  for (const [sql, args] of [
    ["UPDATE birbcrew_ts.job_operations SET effect_result_receipt=NULL WHERE operation_id=$1", [f.op.operationId]],
    ["UPDATE birbcrew_ts.job_operations SET effect_result_receipt=jsonb_set(effect_result_receipt,'{completionDigest}',to_jsonb(repeat('0',64))) WHERE operation_id=$1", [f.op.operationId]],
    ["UPDATE birbcrew_ts.job_operations SET runtime_result_receipt=$2 WHERE operation_id=$1", [f.op.operationId, JSON.stringify(receipt)]],
  ] satisfies [string, string[]][]) await assert.rejects(f.pool.query(sql, args), { code: "23514" });
});

test("an acknowledgment cannot substitute a result, completion or container exit before it is retained", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.journal.claimStart(db, f.target)); assert.ok(f.op.preparedDigest);
  const completion = effectCompletion.parse({ kind: "completed", version: 2, result: { text: "original", isError: false }, target: {
    ...f.target, backend: "runtime", inputDigest: f.op.inputDigest, preparedDigest: f.op.preparedDigest }, evidence: { backend: "runtime", exit: exit() } });
  await f.store.transaction(db => f.journal.completeEvidence(db, completion));
  if (completion.evidence.backend !== "runtime" || !("exit" in completion.evidence)) assert.fail();
  const receipt = { jobId: f.op.jobId, generation: f.scope.generation, operationId: f.op.operationId, attemptId: f.op.attemptId,
    inputDigest: f.op.inputDigest, toolKind: f.op.kind, containerName: `crew-attempt-${f.op.attemptId}`,
    phase: { kind: "retired", resultDigest: canonicalDigest(completion.result), exit: completion.evidence.exit } };
  const observation = effectRetirement.parse({ version: 2, target: completion.target, resultDigest: canonicalDigest(completion.result), completionDigest: canonicalDigest(completion),
    retired: { backend: "runtime", receipt } });
  const wrongExit = effectRetirement.parse({ ...observation, retired: { backend: "runtime", receipt: { ...receipt, phase: { ...receipt.phase, exit: { ...receipt.phase.exit, containerId: "0".repeat(64) } } } } });
  const wrongResult = effectRetirement.parse({ ...observation, resultDigest: "0".repeat(64), retired: { backend: "runtime", receipt: { ...receipt, phase: { ...receipt.phase, resultDigest: "0".repeat(64) } } } });
  for (const changed of [wrongExit, wrongResult, { ...observation, completionDigest: "0".repeat(64) }])
    await assert.rejects(f.store.transaction(db => f.journal.acknowledgeEffectResult(db, { ownerId: f.scope.ownerId, observation: changed })), refused("operation_conflict"));
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET effect_result_receipt=$2 WHERE operation_id=$1", [f.op.operationId, JSON.stringify(wrongExit)]), { code: "23514" });
  assert.equal((await f.pool.query("SELECT effect_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [f.op.operationId])).rows[0].effect_result_receipt, null);
});

test("versioned evidence cannot change an operation's input, preparation or target", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.journal.claimStart(db, f.target)); assert.ok(f.op.preparedDigest);
  const completion = effectCompletion.parse({ kind: "completed", version: 2, result: { text: "observed", isError: false }, target: {
    ...f.target, backend: "runtime", inputDigest: f.op.inputDigest, preparedDigest: f.op.preparedDigest }, evidence: { backend: "runtime", exit: exit() } });
  for (const changed of [{ inputDigest: "0".repeat(64) }, { preparedDigest: "1".repeat(64) }, { attemptId: randomUUID() }]) {
    await assert.rejects(f.store.transaction(db => f.journal.completeEvidence(db, { ...completion, target: { ...completion.target, ...changed } })), refused("operation_conflict"));
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1", [f.op.operationId, JSON.stringify({ ...completion, target: { ...completion.target, ...changed } })]), { code: "23514" });
  }
  assert.equal((await f.store.transaction(db => f.journal.get(db, { ownerId: f.scope.ownerId, operationId: f.op.operationId }))).state.kind, "dispatched");
});

test("historical completion JSON is never normalized into a new evidence version", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.journal.claimStart(db, f.target)); assert.ok(f.op.preparedDigest);
  const legacy = { kind: "completed", result: { text: "legacy exact\u0000bytes", isError: false }, exit: exit() };
  assert.deepEqual(operationCompletion.parse(legacy), legacy);
  const completed = await f.store.transaction(db => f.journal.complete(db, { ...f.target, result: legacy.result, exit: legacy.exit }));
  assert.deepEqual(completed.state, legacy); const before = canonicalDigest(completed.state);
  await assert.rejects(f.store.transaction(db => f.journal.completeEvidence(db, { kind: "completed", version: 2, result: legacy.result,
    target: { ...f.target, backend: "runtime", inputDigest: f.op.inputDigest, preparedDigest: f.op.preparedDigest }, evidence: { backend: "runtime", exit: legacy.exit } })), refused("operation_conflict"));
  assert.equal(canonicalDigest((await f.store.transaction(db => f.journal.get(db, { ownerId: f.scope.ownerId, operationId: f.op.operationId }))).state), before);
});
