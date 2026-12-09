import { codingJson } from "../../src/service/coding-json.ts";
import { randomUUID } from "node:crypto";
import { JobPublication } from "../../src/service/job-publication.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { modelFixture } from "./job-model-fixtures.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

for (const transport of ["ssh", "https"]) test(`${transport} fetch preparation respects default transport and binds approved repository authority`, async t => {
  const request=publicationToolRequests.fetch_repository.parse({kind:"fetch_repository",repository:{host:"github.com",owner:"acme",name:"widget"},branch:"feature/é-🪶",transport});
  const {kind,...toolInput}=request,nativeCallId="fetch-authorized-repository";
  const f=await modelFixture(t,()=>fauxAssistantMessage([fauxToolCall(kind,toolInput,{id:nativeCallId})],{stopReason:"toolUse"}),undefined,"Investigate acme/widget#17");
  const key={ownerId:f.scope.ownerId,jobId:f.scope.jobId};
  const execution=await f.store.transaction(db=>f.executions.get(db,key));assert.ok(execution);
  const epoch=(await f.pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control')).rows[0];
  await f.store.transaction(db=>f.executions.recordBrokerWorkspace(db,{...f.scope,installationId:epoch.installationId,preparation:{version:1,jobId:f.scope.jobId,generation:f.scope.generation,adoptionId:execution.adoptionId,
    identity:{...epoch,policyDigest:"e".repeat(64)},workspaceLeaseDigest:"a".repeat(64),preparedAt:new Date().toISOString()}}));
  const cycle=await f.start();await f.store.transaction(db=>f.models.complete(db,cycle.completion));
  const job=await f.store.transaction(db=>f.jobs.get(db,f.scope.ownerId,f.scope.jobId)),journal=new JobOperations();
  const input={...key,generation:f.scope.generation,episodeId:job.activeEpisode,nativeCallId,kind:request.kind,input:request};
  const saved=await f.store.transaction(db=>journal.reserve(db,input));
  if (transport === "https") {
    assert.equal(saved.state.kind,"cancelled");assert.equal(saved.prepared,null);
    const card=(await f.pool.query("SELECT body,approval_scope FROM birbcrew_ts.job_cards WHERE job_id=$1",[key.jobId])).rows[0];
    assert.equal(card.approval_scope.transport,"https");assert.equal(card.approval_scope.previousRevision,0);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_repository_bindings WHERE job_id=$1",[key.jobId])).rows[0].n,0);
    const preview=await f.store.transaction(async db=>{
      await db.query("SAVEPOINT source_preview");
      const bound=await new JobPublication().prepareRepository(db,{...key,repository:request.repository,transport:"ssh"});
      assert.equal(bound.kind,"bound");if(bound.kind!=="bound")throw new Error("Missing default source");
      await db.query("ROLLBACK TO SAVEPOINT source_preview");return bound.binding;
    });
    assert.equal(preview.authority.kind,"owner_text");if(preview.authority.kind!=="owner_text")throw new Error("Wrong authority");
    const forged={...preview,transport:"https",scopeDigest:canonicalDigest({...key,repository:request.repository,transport:"https",kind:"repository_binding",version:1,previousRevision:0})};
    await assert.rejects(f.pool.query(`INSERT INTO birbcrew_ts.job_repository_bindings(owner_id,job_id,revision,command_id,device_id,source_event_sequence,record) VALUES($1,$2,1,$3,$4,$5,$6)`,
      [key.ownerId,key.jobId,preview.authority.fact.commandId,preview.authority.actor.deviceId,preview.authority.fact.sourceEventSequence,codingJson.stringify(forged)]),/default repository transport/);
    const commandId=randomUUID();
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"decide",cardId:card.body.cardId,version:card.body.version,choice:"approve"}}));
    await f.store.transaction(db=>new JobPublication().decide(db,{...key,commandId}));
    const binding=(await f.pool.query("SELECT record FROM birbcrew_ts.job_repository_bindings WHERE job_id=$1",[key.jobId])).rows[0].record;
    assert.equal(binding.transport,"https");assert.equal(binding.authority.kind,"owner_approval");
    const original=(await f.pool.query("SELECT state,prepared_json,physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1",[saved.operationId])).rows[0];
    assert.deepEqual(original.state,{kind:"cancelled",reason:"owner_approval"});assert.equal(original.prepared_json,null);assert.equal(original.physical_start_nonce,null);
    assert.equal(f.requests(),1);return;
  }
  assert.equal(saved.backend,"broker");assert.equal(saved.state.kind,"reserved");assert.ok(saved.prepared?.backend==="broker");
  assert.equal(saved.prepared.workspaceLeaseDigest,"a".repeat(64));
  assert.deepEqual(saved.prepared.recipe,{kind:"fetch",plan:{jobId:f.scope.jobId,operationId:saved.operationId,...toolInput}});
  assert.equal(saved.preparedDigest,canonicalDigest(saved.prepared));
  assert.deepEqual(await f.store.transaction(db=>journal.reserve(db,input)),saved);
  const scope={...key,generation:f.scope.generation,firstStart:"sql_nonce_v1",operationId:saved.operationId,attemptId:saved.attemptId};
  assert.equal((await f.store.transaction(db=>journal.claimStart(db,scope))).kind,"start");
  assert.equal((await f.store.transaction(db=>journal.claimStart(db,scope))).kind,"reconcile");
  // These are controlled nonce inputs only; actual process execution is covered
  // by the owned KVM SQL+SSH proof, not by this journal test.
  const starts=new JobPhysicalStarts(f.pool),target={...physicalStartTarget.strip().parse({...scope,backend:saved.backend,inputDigest:saved.inputDigest,preparedDigest:saved.preparedDigest}),...epoch,nonce:"c".repeat(64)};
  await assert.rejects(starts.claim({...target,preparedDigest:"0".repeat(64)}),PhysicalStartRefused);
  assert.equal((await starts.claim(target)).kind,"claimed");assert.equal((await starts.claim(target)).kind,"spent");
  assert.equal((await starts.claim({...target,nonce:"d".repeat(64)})).kind,"spent");
  await assert.rejects(f.store.transaction(db=>journal.reserve(db,{...input,input:{...request,branch:"other"}})),/operation_conflict/);
  const binding=(await f.pool.query("SELECT record FROM birbcrew_ts.job_repository_bindings WHERE job_id=$1",[f.scope.jobId])).rows[0].record;
  assert.equal(binding.transport,transport);assert.deepEqual(binding.repository,request.repository);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE job_id=$1",[f.scope.jobId])).rows[0].n,1);
});
