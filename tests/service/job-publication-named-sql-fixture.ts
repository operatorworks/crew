import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { DeviceActor } from "../../src/service/device-auth.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobOperations, type JobOperation } from "../../src/service/job-operations.ts";
import { JobPublicationConsent } from "../../src/service/job-publication-consent.ts";
import { brokerPublicationGrantInspection, brokerPublicationOwnerAdoption, brokerPublicationOwnerInspection, brokerPublicationControlInspection } from "../../src/service/job-publication-grant-contract.ts";
import { brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { physicalStartTarget, physicalStartDecision } from "../../src/service/job-physical-start-contract.ts";
import { physicalStartCatalogDigest } from "../../src/service/job-tool-catalog.ts";
import { publicationRenewalOriginal } from "../../src/service/job-publication-renewal.ts";

/** Real SQL boundaries with controlled Root grant/workspace data. The caller
 * rolls back every change; no process is launched or physical proof claimed. */
export async function exercisePublicationNamedSQL(db:PoolClient,input:{child:JobOperation;actor:DeviceActor}) {
  const {child,actor}=input,key={ownerId:child.ownerId,jobId:child.jobId},target={...key,operationId:child.operationId};
  const prepared=publicationRenewalOriginal.parse(child.prepared);
  async function refused(sql:string,value:unknown) {
    await db.query("SAVEPOINT refused_publication_named_sql");
    try {await assert.rejects(db.query(sql,[value]),{code:"55000"});}
    finally {await db.query("ROLLBACK TO SAVEPOINT refused_publication_named_sql");await db.query("RELEASE SAVEPOINT refused_publication_named_sql");}
  }
  const jobs=new JobStore(),commands=new JobCommands(),executions=new JobExecutions(),consent=new JobPublicationConsent(),operations=new JobOperations();
  if((await jobs.get(db,key.ownerId,key.jobId)).desired==="paused") {
    await assert.rejects(consent.permissionRequest(db,target),{code:"operation_busy"});
    assert.equal((await executions.acquireLinked(db,target)).kind,"parked");
    for(const pending of await commands.pending(db,key))if(pending.payload.kind==="pause")
      assert.equal((await commands.applyControl(db,{...key,commandId:pending.receipt.commandId})).outcome.kind,"applied");
    const commandId=randomUUID();
    await jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"resume"}});
    assert.equal((await commands.applyControl(db,{...key,commandId})).outcome.kind,"applied");
  }
  const request=await consent.permissionRequest(db,target);
  const inspection=brokerPublicationGrantInspection.parse((await db.query("SELECT birbcrew_ts.inspect_job_publication_grant($1) AS value",[request])).rows[0].value);
  await consent.savePermission(db,{...target,grant:inspection.grant});
  assert.deepEqual(await consent.savePermission(db,{...target,grant:inspection.grant}),inspection.grant);
  const claimed=await executions.acquireLinked(db,target);
  assert.equal(claimed.kind,"acquired");
  if(claimed.kind!=="acquired")assert.fail();
  const execution=claimed.execution,scope={...key,generation:execution.generation,workerId:execution.workerId};
  assert.deepEqual(execution.origin,{kind:"publication_owner",operationId:child.operationId,attemptId:child.attemptId,grantDigest:inspection.grant.grantDigest});
  const adoption=brokerPublicationOwnerAdoption.parse({version:2,kind:"publication_owner",...key,previousGeneration:execution.generation-1,
    adoptionId:execution.adoptionId,workerId:execution.workerId,child:{operationId:child.operationId,attemptId:child.attemptId},grantDigest:inspection.grant.grantDigest});
  const named=brokerPublicationOwnerInspection.parse((await db.query("SELECT birbcrew_ts.inspect_job_publication_owner($1) AS value",[adoption])).rows[0].value);
  assert.equal(canonicalDigest(named.grant),canonicalDigest(inspection.grant));
  for(const changed of [{...adoption,workerId:randomUUID()},{...adoption,adoptionId:randomUUID()},
    {...adoption,previousGeneration:adoption.previousGeneration+1},{...adoption,grantDigest:"0".repeat(64)},
    {...adoption,child:{...adoption.child,attemptId:randomUUID()}}])
    await refused("SELECT birbcrew_ts.inspect_job_publication_owner($1)",changed);
  await db.query("SAVEPOINT stop_pending_publication_owner");
  try {
    const commandId=randomUUID();await jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"stop"}});
    await refused("SELECT birbcrew_ts.inspect_job_publication_owner($1)",adoption);
    assert.equal((await commands.applyControl(db,{...key,commandId})).outcome.kind,"applied");
    assert.equal((await operations.get(db,{ownerId:key.ownerId,operationId:child.operationId})).state.kind,"cancelled_unstarted");
    const control=brokerPublicationControlInspection.parse((await db.query("SELECT birbcrew_ts.inspect_job_publication_control($1) AS value",
      [{jobId:key.jobId,generation:execution.generation}])).rows[0].value);
    assert.deepEqual(control.adoption,adoption);assert.deepEqual(control.grant,inspection.grant);
  } finally {await db.query("ROLLBACK TO SAVEPOINT stop_pending_publication_owner");await db.query("RELEASE SAVEPOINT stop_pending_publication_owner");}
  await db.query("SAVEPOINT publication_missing_workspace");
  await assert.rejects(operations.claimLinkedStart(db,{...target,generation:execution.generation}),{code:"23514"});
  await db.query("ROLLBACK TO SAVEPOINT publication_missing_workspace");await db.query("RELEASE SAVEPOINT publication_missing_workspace");
  const preparation=brokerWorkspacePreparation.parse({version:1,jobId:key.jobId,generation:execution.generation,adoptionId:execution.adoptionId,
    identity:inspection.grant.identity,workspaceLeaseDigest:prepared.workspaceLeaseDigest,preparedAt:new Date().toISOString()});
  await executions.recordBrokerWorkspace(db,{...scope,installationId:preparation.identity.installationId,preparation});
  const start=await operations.claimLinkedStart(db,{...target,generation:execution.generation});
  assert.equal(start.kind,"start"); assert.equal(start.operation.operationId,child.operationId);
  const physical={...physicalStartTarget.strip().parse(start.operation),installationId:preparation.identity.installationId,
    instanceId:preparation.identity.instanceId,nonce:randomBytes(32).toString("hex")};
  await db.query("SAVEPOINT pause_before_publication_nonce");
  try {
    await jobs.admit(db,actor,key.jobId,{commandId:randomUUID(),action:{kind:"pause"}});
    await db.query("SAVEPOINT refused_paused_publication_nonce");
    await assert.rejects(db.query("SELECT birbcrew_ts.claim_job_physical_start($1,$2)",[physical,physicalStartCatalogDigest]),{code:"55000"});
    await db.query("ROLLBACK TO SAVEPOINT refused_paused_publication_nonce");await db.query("RELEASE SAVEPOINT refused_paused_publication_nonce");
  } finally {await db.query("ROLLBACK TO SAVEPOINT pause_before_publication_nonce");await db.query("RELEASE SAVEPOINT pause_before_publication_nonce");}
  const first=physicalStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_physical_start($1,$2) AS value",[physical,physicalStartCatalogDigest])).rows[0].value);
  assert.equal(first.kind,"claimed");
  const replay=physicalStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_physical_start($1,$2) AS value",[{...physical,nonce:randomBytes(32).toString("hex")},physicalStartCatalogDigest])).rows[0].value);
  assert.equal(replay.kind,"spent");assert.deepEqual(replay.receipt,first.receipt);
  assert.equal((await db.query(`SELECT birbcrew_ts.job_publication_owner_origin(operation) AS owner
    FROM birbcrew_ts.job_operations operation WHERE operation_id=$1`,[child.operationId])).rows[0].owner,true);
}
