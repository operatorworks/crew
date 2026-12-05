import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { pushReadPermissionTarget, pushReadReceipt, pushReadbackCompletion, pushReconciledRetirement } from "../../src/service/job-push-readback-contract.ts";
import { preparePushReadbackJournal } from "./job-push-readback-sql-fixture.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { preparePublicationSource } from "../../src/service/job-publication-source.ts";

/** Independent COMMIT boundaries and owner adoption are real. All original,
 * reader and remote process metadata remains controlled in this SQL proof. */
export async function exerciseCommittedPushAdoption(input: Parameters<typeof preparePushReadbackJournal>[1]) {
  const { f, scope } = input, requests = f.requests(), journal = new JobOperations(), starts = new JobPhysicalStarts(f.pool);
  const { key, reserved, phase } = await f.store.transaction(db => preparePushReadbackJournal(db, input));
  const first = reserved.probes[0]; assert.ok(first?.kind === "reserved");
  const permission = first.permission, target = pushReadPermissionTarget(permission), jobKey = { ownerId: key.ownerId, jobId: key.jobId };
  const decision = await starts.claimPushRead({ ...target, installationId: permission.installationId, instanceId: permission.instanceId, nonce: "8".repeat(64) });
  assert.equal(decision.kind, "claimed");
  const handle = { ...phase.handle, attemptId: permission.probeId, nonce: decision.receipt.nonce,
    views: { ...phase.handle.views, mode: "read_only" }, supervisor: { ...phase.handle.supervisor, pid: 401 }, worker: { ...phase.handle.worker, pid: 402 }, cgroupInode: "1000" };
  const { evidenceDigest: _, ...oldDeath } = phase.death;
  const death = { ...oldDeath, attemptId: permission.probeId, cgroupInode: handle.cgroupInode,
    observedProcesses: [handle.supervisor, handle.worker], observedAt: new Date().toISOString() };
  const read = pushReadReceipt.parse({ version: 1, permission, handle, start: decision.receipt, exit: { kind: "exit", code: 0 },
    death: { ...death, evidenceDigest: canonicalDigest(death) }, outputDigest: "f".repeat(64),
    observation: { kind: "verified", target: permission.plan.target, ref: `refs/heads/codex/crew-${key.jobId}` } });
  const selected = await f.store.transaction(db => journal.recordPushReadback(db, { ...key, terminal: { kind: "read", receipt: read } }));
  const completion = pushReadbackCompletion(selected, read); assert.ok(completion);
  const role = "crew_semantic_read_" + randomUUID().replaceAll("-", ""), database = (await f.pool.query("SELECT current_database() AS name")).rows[0].name;
  const url = new URL(process.env.BIRBCREW_TEST_DATABASE_URL ?? ""); url.pathname = "/" + database; url.username = role; url.password = "fixture-only-semantic-read";
  await f.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'fixture-only-semantic-read'`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO "${role}"`);
    const limited = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 10000, query_timeout: 30000 });
    try {
      const privateStarts = new JobPhysicalStarts(limited);
      await assert.rejects(privateStarts.inspectReconciledPush(completion.target), PhysicalStartRefused);
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_reconciled_push(jsonb) TO "${role}"`);
      await assert.rejects(limited.query("SELECT state FROM birbcrew_ts.job_operations"), { code: "42501" });
      await assert.rejects(privateStarts.inspectReconciledPush(completion.target), PhysicalStartRefused);
      await f.pool.query("CREATE TABLE birbcrew_ts.fixture_semantic_commit(operation_id uuid PRIMARY KEY)");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD COLUMN fixture_semantic_operation uuid GENERATED ALWAYS AS (CASE WHEN state->'version'='3'::jsonb THEN operation_id END) STORED");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT fixture_semantic_commit FOREIGN KEY(fixture_semantic_operation) REFERENCES birbcrew_ts.fixture_semantic_commit(operation_id) DEFERRABLE INITIALLY DEFERRED");
      const adopt = () => f.store.transaction(async db => {
        await new JobRecoveryResults().record(db, { ...jobKey, observation: completion });
        const recovery = new JobRecovery(), card = await recovery.open(db, jobKey); assert.ok(card);
        const commandId = randomUUID();
        await f.jobs.admit(db, f.actor, key.jobId, { commandId, action: { kind: "resolveRecovery", disposition: "adopt_verified_result",
          acknowledgePossibleDuplication: false, cardId: card.cardId, version: card.version, operationId: card.operationId,
          evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } });
        assert.equal((await recovery.resolve(db, { ...jobKey, commandId })).outcome.kind, "applied");
      });
      await assert.rejects(adopt(), { code: "23503" });
      await assert.rejects(privateStarts.inspectReconciledPush(completion.target), PhysicalStartRefused, "An uncommitted owner result cannot grant a physical ACK");
      assert.equal((await f.store.transaction(db => f.jobs.get(db, key.ownerId, key.jobId))).branch, null);
      await f.pool.query("INSERT INTO birbcrew_ts.fixture_semantic_commit(operation_id) VALUES($1)", [key.operationId]);
      await adopt();
      assert.deepEqual(await privateStarts.inspectReconciledPush(completion.target), completion);
      await assert.rejects(privateStarts.inspectReconciledPush({ ...completion.target, preparedDigest: "0".repeat(64) }), PhysicalStartRefused);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [key.jobId])).rows[0].n, 0);
      assert.equal((await f.store.transaction(db => f.executions.get(db, jobKey)))?.generation, scope.generation, "Readback and owner adoption cannot allocate a coding generation");
      const acknowledgment = pushReconciledRetirement.parse({ version: 3, target: completion.target, resultDigest: canonicalDigest(completion.result),
        completionDigest: canonicalDigest(completion), retired: { backend: "broker", receipt: { kind: "push_readback", completion } } });
      await f.store.transaction(db => journal.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: acknowledgment }));
      // Only after full adoption/ACK, explicitly acquire a successor to test
      // historical receipts and the next publication source. No model runs.
      const next = await f.store.transaction(db => f.executions.acquire(db, jobKey)); assert.equal(next.kind, "acquired"); if (next.kind !== "acquired") assert.fail();
      await f.store.transaction(db => f.executions.recordBrokerWorkspace(db, { ...jobKey, generation: next.execution.generation, workerId: next.execution.workerId,
        installationId: permission.installationId, preparation: { version: 1, jobId: key.jobId, generation: next.execution.generation, adoptionId: next.execution.adoptionId,
          identity: { installationId: permission.installationId, instanceId: permission.instanceId, policyDigest: "e".repeat(64) },
          workspaceLeaseDigest: permission.workspaceLeaseDigest, preparedAt: new Date().toISOString() } }));
      assert.deepEqual(await f.store.transaction(db => journal.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: acknowledgment })), acknowledgment);
      const prepared = input.retained.prepared; assert.equal(prepared.version, 3); if (prepared.version !== 3) assert.fail();
      const source = await f.store.transaction(db => preparePublicationSource(db, { ...jobKey, generation: next.execution.generation, commitId: prepared.source.commit.producer.operationId }));
      assert.equal(source.selection.baseline.kind, "push");
      assert.deepEqual(await privateStarts.inspectReconciledPush(completion.target), completion);
      await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton", [randomUUID()]);
      assert.deepEqual(await privateStarts.inspectReconciledPush(completion.target), completion);
    } finally { await limited.end(); }
  } finally { await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
  assert.equal(f.requests(), requests);
}

/** Committed qualified journal, independent private-service transactions and a
 * real deferred COMMIT failure. Physical/remote metadata remains controlled. */
export async function exerciseCommittedPushReadClaim(input: Parameters<typeof preparePushReadbackJournal>[1]) {
  const { f, scope } = input, beforeRequests = f.requests(), journal = new JobOperations();
  const { key, reserved } = await f.store.transaction(db => preparePushReadbackJournal(db, input));
  const first = reserved.probes[0]; assert.ok(first?.kind === "reserved");
  const target = pushReadPermissionTarget(first.permission), starts = new JobPhysicalStarts(f.pool);
  const before = await f.store.transaction(db => journal.get(db, { ownerId: key.ownerId, operationId: key.operationId }));
  const nonce = async () => z.strictObject({ nonce: z.string() }).parse((await f.pool.query(
    'SELECT physical_start_nonce AS nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1', [key.operationId])).rows[0]).nonce;
  const originalNonce = await nonce();
  const operationCount = (await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE job_id=$1", [scope.jobId])).rows[0].n;
  assert.deepEqual(await starts.inspectPushRead(target), first);
  assert.deepEqual(await new JobPhysicalStarts(f.pool).inspectPushRead(target), first);
  assert.deepEqual(await f.store.transaction(db => journal.get(db, { ownerId: key.ownerId, operationId: key.operationId })), before);
  for (const changed of [{ ...target, permissionDigest: "0".repeat(64) }, { ...target, probeId: randomUUID() },
    { ...target, original: { ...target.original, generation: target.original.generation + 1 } },
    { ...target, original: { ...target.original, ownerId: "different-owner" } }]) await assert.rejects(starts.inspectPushRead(changed), PhysicalStartRefused);
  await assert.rejects(f.pool.query("SELECT birbcrew_ts.inspect_job_push_read($1::jsonb)", [JSON.stringify({ ...target, unexpected: true })]), { code: "55000" });
  assert.deepEqual(await f.store.transaction(db => journal.pushReadback(db, key)), reserved, "Inspection cannot advance a probe or its journal revision");
  const request = { ...target, installationId: first.permission.installationId, instanceId: first.permission.instanceId,
    nonce: randomBytes(32).toString("hex") }, other = { ...request, nonce: randomBytes(32).toString("hex") };
  const role = "crew_push_read_" + randomUUID().replaceAll("-", "");
  const database = (await f.pool.query("SELECT current_database() AS name")).rows[0].name;
  const url = new URL(process.env.BIRBCREW_TEST_DATABASE_URL ?? ""); url.pathname = "/" + database;
  url.username = role; url.password = "fixture-only-read-start";
  await f.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'fixture-only-read-start'`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO "${role}"`);
    const limited = new Pool({ connectionString: url.toString(), max: 2, connectionTimeoutMillis: 10000, query_timeout: 30000 });
    try {
      const physical = new JobPhysicalStarts(limited);
      await assert.rejects(physical.inspectPushRead(target), PhysicalStartRefused);
      await assert.rejects(physical.claimPushRead(request), PhysicalStartRefused);
      await assert.rejects(physical.withdrawPushRead(target), PhysicalStartRefused);
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_push_read(jsonb),birbcrew_ts.claim_job_push_read(jsonb),birbcrew_ts.withdraw_job_push_read(jsonb) TO "${role}"`);
      assert.deepEqual(await physical.inspectPushRead(target), first);
      await assert.rejects(limited.query("SELECT push_readback FROM birbcrew_ts.job_operations"), { code: "42501" });
      await assert.rejects(limited.query("UPDATE birbcrew_ts.job_operations SET push_readback=NULL"), { code: "42501" });
      await f.pool.query("CREATE TABLE birbcrew_ts.fixture_read_commit(nonce text PRIMARY KEY)");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD COLUMN fixture_read_nonce text GENERATED ALWAYS AS (push_readback#>>'{probes,0,start,nonce}') STORED");
      await f.pool.query(`ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT fixture_read_commit
        FOREIGN KEY(fixture_read_nonce) REFERENCES birbcrew_ts.fixture_read_commit(nonce) DEFERRABLE INITIALLY DEFERRED`);
      await assert.rejects(physical.claimPushRead(request), PhysicalStartRefused);
      assert.deepEqual(await starts.inspectPushRead(target), first, "A returned SQL row cannot grant a gate when COMMIT fails");
      await f.pool.query("INSERT INTO birbcrew_ts.fixture_read_commit(nonce) VALUES($1),($2)", [request.nonce, other.nonce]);
      const decisions = await Promise.all([physical.claimPushRead(request), new JobPhysicalStarts(limited).claimPushRead(other)]);
      assert.equal(decisions.filter(decision => decision.kind === "claimed").length, 1); assert.equal(decisions.filter(decision => decision.kind === "spent").length, 1);
      const claimed = decisions.find(decision => decision.kind === "claimed"); assert.ok(claimed);
      assert.deepEqual(decisions[0].receipt, decisions[1].receipt);
      const saved = await new JobPhysicalStarts(f.pool).inspectPushRead(target); assert.equal(saved.kind, "claimed");
      assert.deepEqual(await physical.withdrawPushRead(target), saved, "Withdrawal cannot revoke or erase a committed start");
      assert.deepEqual(saved.start, claimed.receipt, "A separate connection sees the claim before the service returns permission");
      const after = await f.store.transaction(db => journal.get(db, { ownerId: key.ownerId, operationId: key.operationId }));
      assert.deepEqual(after, before); assert.equal(await nonce(), originalNonce);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE job_id=$1", [scope.jobId])).rows[0].n, operationCount);
      assert.equal((await f.store.transaction(db => f.jobs.get(db, scope.ownerId, scope.jobId))).branch, null);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [scope.jobId])).rows[0].n, 0);
      assert.equal((await f.store.transaction(db => f.executions.get(db, { ownerId: scope.ownerId, jobId: scope.jobId })))?.state.kind, "released");
      await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton", [randomUUID()]);
      assert.deepEqual(await physical.inspectPushRead(target), saved);
      assert.deepEqual(await physical.withdrawPushRead(target), saved);
      assert.deepEqual(await physical.claimPushRead({ ...request, nonce: "0".repeat(64) }), { kind: "spent", receipt: claimed.receipt });
    } finally { await limited.end(); }
  } finally { await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
  assert.equal(f.requests(), beforeRequests);
}
