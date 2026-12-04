import { workspaceToolKind } from "@birbcrew/client/contract";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { TestContext } from "node:test";
import type { PoolClient } from "pg";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { recoveryFixture } from "./job-recovery-fixtures.ts";
import { prepareWorkspaceOperation } from "../../src/service/job-operation-preparation.ts";
import { canonical } from "../../src/service/canonical-json.ts";

async function fixture(t: TestContext) {
  const f = await recoveryFixture(t);
  const parent = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  const operationId = randomUUID(), attemptId = randomUUID(), commandId = randomUUID(), artifactId = randomUUID();
  const body = { kind: "linked_operation_scope", predecessorOperationId: parent.operationId, request: parent.input,
    inputDigest: parent.inputDigest, cleanupDigest: "a".repeat(64) }, scopeDigest = canonicalDigest(body);
  const payload = { kind: "resolveRecovery", disposition: "authorize_linked_operation", operationId: parent.operationId,
    scopeArtifactId: artifactId, scopeDigest, acknowledgePossibleDuplication: true };
  // Controlled storage-boundary seed. The public consent transaction and runtime
  // cleanup certificate are intentionally not exercised or enabled by this unit.
  await f.pool.query(`INSERT INTO birbcrew_ts.job_commands(owner_id,job_id,command_id,device_id,admission_sequence,payload,receipt)
    SELECT owner_id,job_id,$2::uuid,device_id,admission_sequence+1,$3,
      jsonb_set(jsonb_set(jsonb_set(receipt,'{commandId}',to_jsonb(($2::uuid)::text)),'{payloadDigest}',to_jsonb($4::text)),
      '{outcome}','{"kind":"applied","eventSequence":1}'::jsonb)
    FROM birbcrew_ts.job_commands WHERE job_id=$1 AND payload->>'kind'='create'`, [f.key.jobId, commandId, payload, canonicalDigest(payload)]);
  await f.pool.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",
    [f.key.ownerId, f.key.jobId, artifactId, body]);
  const insert = (db: PoolClient, changes: { generation?: number; nativeCallId?: string; state?: unknown; input?: unknown; commandId?: string } = {}) => db.query(`
    INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,kind,operation_id,attempt_id,input,input_digest,
      origin_kind,owner_command_id,parent_operation_id,scope_artifact_id,scope_digest,cleanup_digest,state,generation,native_call_id,backend,capability,prepared_json)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'owner_linked',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
  [parent.ownerId, parent.jobId, parent.episodeId, parent.kind, operationId, attemptId, JSON.stringify(changes.input ?? parent.input), parent.inputDigest,
    changes.commandId ?? commandId, parent.operationId, artifactId, scopeDigest, body.cleanupDigest,
    JSON.stringify(changes.state ?? { kind: "authorized" }), changes.generation ?? null, changes.nativeCallId ?? null,
    parent.backend,parent.capability,canonical(prepareWorkspaceOperation(workspaceToolKind.parse(parent.kind)).prepared)]);
  return { ...f, parent, operationId, attemptId, commandId, artifactId, payload, insert };
}

test("owner-linked intent has no Native call or generation and cannot dispatch through ordinary admission", async t => {
  const f = await fixture(t);
  const before = (await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n;
  await f.store.transaction(db => f.insert(db));
  const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  assert.equal(operation.origin.kind, "owner_linked"); assert.equal(operation.generation, null);
  assert.deepEqual(operation.state, { kind: "authorized" }); assert.equal("nativeCallId" in operation.origin, false);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n, before);
  assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS held", [f.key.jobId])).rows[0].held, true);
  await assert.rejects(f.store.transaction(db => f.operations.claimStart(db, { ...f.key, generation: 1, operationId: f.operationId, attemptId: f.attemptId })), { code: "recovery_required" });
  await assert.rejects(f.store.transaction(db => f.operations.adopt(db, { ...f.key, previousGeneration: 1, adoptionId: randomUUID() })), { code: "recovery_required" });
  assert.deepEqual(await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.parent.operationId })), f.parent);
});

test("SQL refuses fake calls, assigned queued intent, changed scope and missing literal duplication consent", async t => {
  const f = await fixture(t);
  for (const change of [{ nativeCallId: "invented" }, { generation: 2 }, { state: {} },
    { state: { kind: "reserved" } }, { state: { kind: "dispatched" }, generation: 2 },
    { input: { kind: "command", command: "different scope" } }, { commandId: randomUUID() }]) {
    await assert.rejects(f.store.transaction(db => f.insert(db, change)), { code: "23514" });
  }
  for (const acknowledgment of [false, "true", null]) {
    await f.pool.query("UPDATE birbcrew_ts.job_commands SET payload=$2 WHERE command_id=$1",
      [f.commandId, { ...f.payload, acknowledgePossibleDuplication: acknowledgment }]);
    await assert.rejects(f.store.transaction(db => f.insert(db)), { code: "23514" });
  }
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE origin_kind='owner_linked'")).rows[0].n, 0);
});

test("linked identity, accepted scope, consent, and the original unknown outcome remain immutable", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.insert(db));
  for (const [sql, args] of [
    ["UPDATE birbcrew_ts.job_operations SET input='{}' WHERE operation_id=$1", [f.operationId]],
    ["UPDATE birbcrew_ts.job_operations SET generation=3 WHERE operation_id=$1", [f.parent.operationId]],
    ["UPDATE birbcrew_ts.job_operations SET state='{}' WHERE operation_id=$1", [f.parent.operationId]],
    ["UPDATE birbcrew_ts.job_artifacts SET body='{}' WHERE artifact_id=$1", [f.artifactId]],
    ["UPDATE birbcrew_ts.job_commands SET payload='{}' WHERE command_id=$1", [f.commandId]],
  ] satisfies [string, string[]][]) await assert.rejects(f.pool.query(sql, args), { code: "23514" });
  const before = await f.pool.query("SELECT state FROM birbcrew_ts.job_operations WHERE operation_id=$1", [f.parent.operationId]);
  assert.equal(before.rows[0].state.kind, "uncertain");
  await assert.rejects(f.store.transaction(db => f.insert(db)), { code: "23505" });
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET delivered_at=clock_timestamp() WHERE operation_id=$1", [f.operationId]), { code: "55000" });
});
