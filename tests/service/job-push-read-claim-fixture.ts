import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { pushReadPermissionTarget } from "../../src/service/job-push-readback-contract.ts";
import { preparePushReadbackJournal } from "./job-push-readback-sql-fixture.ts";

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
