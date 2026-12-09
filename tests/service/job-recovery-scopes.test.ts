import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { cleanupFixture } from "./job-recovery-cleanup-fixtures.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

function scopeObservation(f:Awaited<ReturnType<typeof cleanupFixture>>) {
  assert.ok(f.attempt.phase.kind==="uncertain" && f.attempt.phase.termination);
  return {jobId:f.key.jobId,generation:f.scope.generation,operationId:f.operationId,attemptId:f.operation.attemptId,
    installationId:f.config.installationId,policyDigest:"c".repeat(64),workspaceDigest:"d".repeat(64),inputDigest:f.operation.inputDigest,
    terminationDigest:canonicalDigest(f.attempt.phase.termination)};
}

test("an exact recovery scope requires released physical cleanup and changes no owner intent or unknown outcome", async t => {
  const f=await cleanupFixture(t),scopes=new JobRecoveryScopes();
  const observation=scopeObservation(f);
  const input={...f.key,installationId:f.config.installationId,observation};
  await assert.rejects(f.store.transaction(db=>scopes.record(db,input)),{code:"recovery_required"});
  await f.release([f.attempt]);const checkpoint=await f.readCheckpoint();
  for(const changed of [{...observation,jobId:randomUUID()},{...observation,attemptId:randomUUID()},
    {...observation,inputDigest:"e".repeat(64)},{...observation,terminationDigest:"e".repeat(64)},
    {...observation,installationId:randomUUID()}]) await assert.rejects(f.store.transaction(db=>scopes.record(db,{...input,observation:changed})),{code:"operation_conflict"});
  const saved=await f.store.transaction(db=>scopes.record(db,input));
  assert.equal(saved.offer.kind,"available");assert.equal(saved.artifact.kind,"recovery_scope");
  assert.equal(saved.scopeDigest,canonicalDigest(saved.body));assert.deepEqual(saved.body.request,f.operation.input);
  assert.deepEqual(await f.store.transaction(db=>scopes.record(db,input)),saved);
  assert.deepEqual(await f.store.transaction(db=>scopes.get(db,{...f.key,artifactId:saved.artifactId})),saved);
  await assert.rejects(f.store.transaction(db=>scopes.get(db,{...f.key,ownerId:randomUUID(),artifactId:saved.artifactId})),{code:"not_found"});
  for(const sql of ["UPDATE birbcrew_ts.job_artifacts SET body='{}' WHERE artifact_id=$1","DELETE FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1"])
    await assert.rejects(f.pool.query(sql,[saved.artifactId]),{code:"23514"});
  assert.deepEqual(await f.readCheckpoint(),checkpoint);
  assert.deepEqual(await f.store.transaction(db=>f.operations.get(db,{ownerId:f.key.ownerId,operationId:f.operationId})),f.operation);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands")).rows[0].n,1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_artifacts")).rows[0].n,2);
  assert.equal(f.requests(),0);
});

test("a scope preview stays bounded while its complete Unicode request remains available", async t => {
  const command="printf '"+"🪶".repeat(8000)+"'",f=await cleanupFixture(t,command),scopes=new JobRecoveryScopes();
  await f.release([f.attempt]);
  const saved=await f.store.transaction(db=>scopes.record(db,{...f.key,installationId:f.config.installationId,observation:scopeObservation(f)}));
  assert.ok(saved.offer.kind==="available");assert.equal(saved.offer.truncated,true);
  assert.ok(Buffer.byteLength(saved.offer.preview)<=4096);assert.ok(saved.offer.preview.isWellFormed());
  assert.ok(saved.artifact.kind==="recovery_scope" && saved.artifact.request.kind==="command");
  assert.equal(saved.artifact.request.command,command);assert.equal(saved.artifact.truncated,false);
});

test("queued owner authorization requires the applied structured command and never acquires execution authority", async t=>{
  const f=await cleanupFixture(t),scopes=new JobRecoveryScopes();await f.release([f.attempt]);
  const scope=await f.store.transaction(db=>scopes.record(db,{...f.key,installationId:f.config.installationId,observation:scopeObservation(f)}));
  const commandId=randomUUID(),action={kind:"resolveRecovery",disposition:"authorize_linked_operation",acknowledgePossibleDuplication:true,
    cardId:f.card.cardId,version:f.card.version,operationId:f.operationId,evidenceDigest:f.card.evidenceDigest,jobRevision:f.card.jobRevision,
    scopeArtifactId:scope.artifactId,scopeDigest:scope.scopeDigest};
  await f.admit({commandId,action});
  const input={...f.key,commandId,scopeArtifactId:scope.artifactId,scopeDigest:scope.scopeDigest};
  await assert.rejects(f.store.transaction(db=>f.operations.authorizeLinked(db,input)),{code:"operation_conflict"});
  // The fresh-card application transaction is integrated separately. This seed
  // exercises only the sole journal's structured-command and queue boundaries.
  await f.pool.query("UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}',$2::jsonb) WHERE command_id=$1",
    [commandId,JSON.stringify({kind:"applied",eventSequence:f.card.jobRevision})]);
  const child=await f.store.transaction(db=>f.operations.authorizeLinked(db,input));
  assert.equal(child.origin.kind,"owner_linked");assert.equal(child.generation,null);assert.deepEqual(child.state,{kind:"authorized"});
  assert.notEqual(child.operationId,f.operationId);assert.notEqual(child.attemptId,f.operation.attemptId);
  assert.deepEqual(child.input,f.operation.input);assert.equal(child.inputDigest,f.operation.inputDigest);
  assert.deepEqual(await f.store.transaction(db=>f.operations.authorizeLinked(db,input)),child);
  await assert.rejects(f.store.transaction(db=>f.operations.authorizeLinked(db,{...input,scopeDigest:"e".repeat(64)})),{code:"operation_conflict"});
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
  await assert.rejects(f.store.transaction(db=>f.operations.adopt(db,{...f.key,previousGeneration:1,adoptionId:randomUUID()})),{code:"recovery_required"});
  assert.deepEqual(await f.store.transaction(db=>f.operations.get(db,{ownerId:f.key.ownerId,operationId:f.operationId})),f.operation);
  assert.equal(f.requests(),0);
});
