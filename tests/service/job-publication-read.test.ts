import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { operationIdSchema } from "@birbcrew/client/contract";
import { modelFixture } from "./job-model-fixtures.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { brokerIntent, brokerAttempt, brokerPrepared } from "../../src/service/job-broker-contract.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { effectsDispatch } from "../../src/service/job-effects-contract.ts";
import { operationEffectCompletion, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { codingJson } from "../../src/service/coding-json.ts";

const repository = {host:"github.com",owner:"acme",name:"widget"} as const;

// Real Native proposal, owner admission, SQL preparation and independent SQL
// nonce claims. Physical broker receipts are controlled metadata in this test.
test("authorized issue reads retain one SQL attempt through lost replies, Native delivery and recovery", async t => {
  for (const mode of ["complete","lost dispatch reply","owner adopts verified broker result"] as const) await t.test(mode,async t=>{
    const f=await modelFixture(t,()=>fauxAssistantMessage([fauxToolCall("read_github_issue",{repository,number:17},{id:"read-authorized-issue"})],{stopReason:"toolUse"}),undefined,"Fix acme/widget#17");
    const key={ownerId:f.scope.ownerId,jobId:f.scope.jobId},operations=new JobOperations(),starts=new JobPhysicalStarts(f.pool);
    const execution=await f.store.transaction(db=>f.executions.get(db,key));assert.ok(execution);
    const epoch=(await f.pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control')).rows[0];
    await f.store.transaction(db=>f.executions.recordBrokerWorkspace(db,{...f.scope,installationId:epoch.installationId,preparation:{version:1,jobId:key.jobId,generation:f.scope.generation,adoptionId:execution.adoptionId,
      identity:{...epoch,policyDigest:"e".repeat(64)},workspaceLeaseDigest:"a".repeat(64),preparedAt:new Date().toISOString()}}));
    const cycle=await f.start();await f.store.transaction(db=>f.models.complete(db,cycle.completion));
    const fullIssueBody="untrusted issue é 🪶\n"+"\u0001".repeat(60000)+"tail";
    let retained:ReturnType<typeof brokerAttempt.parse>|undefined,dispatches=0,acks=0,missingFactsRejections=0;
    const effects={
      async readRetire(){throw new Error("Unexpected physical read retirement in this controlled fixture");},
      async readCandidateSource(){throw new Error("Unexpected candidate source read in issue-only test");},
      async readPublicationSource() { throw new Error("Unexpected publication read in this fixture"); },
      async dispatch(input:unknown) {
        const envelope = effectsDispatch.parse(input);
        assert.equal(envelope.backend,"broker");if(envelope.backend!=="broker")throw new Error("Wrong backend");
        const intent=brokerIntent.parse(envelope.input);dispatches++;
        assert.equal(intent.prepared.kind,"read_github_issue");assert.equal(intent.prepared.recipe.kind,"read_issue");
        const grant=await starts.claim({...physicalStartTarget.strip().parse(intent),...epoch,nonce:"c".repeat(64)});assert.equal(grant.kind,"claimed");
        assert.equal((await starts.claim({...physicalStartTarget.strip().parse(intent),...epoch,nonce:"c".repeat(64)})).kind,"spent");
        const bootId=randomUUID(),now=new Date().toISOString();
        const handle={version:1,deadlineNs:"123456789012345",workspaceLeaseDigest:intent.prepared.workspaceLeaseDigest,views:{layout:"private_quota_v1",mode:"read_only",device:"1",projectId:1000000,hardBytes:8388608,hardInodes:512,rootInode:"2",workInode:"3",homeInode:"4",tmpInode:"5",outputInode:"6"},
          resourcePolicyDigest:canonicalDigest(brokerResourcePolicy),attemptId:intent.attemptId,nonce:grant.receipt.nonce,cgroupInode:"999",credentialUid:2000,supervisor:{bootId,pid:101,birth:"1"},worker:{bootId,pid:102,birth:"2"}};
        const death={version:1,attemptId:intent.attemptId,bootId,cgroupInode:handle.cgroupInode,observedBy:{bootId,pid:103,birth:"3"},observedAt:now,procsEmpty:true,populated:false,observedProcesses:[handle.supervisor,handle.worker],observedProcessesGone:true};
        const facts=brokerWorkerFacts.parse({kind:"read_issue",principal:{id:1,login:"fixture"},repository:{id:2,full_name:"acme/widget",html_url:"https://github.com/acme/widget",default_branch:"main"},
          issue:{id:3,number:17,state:"open",title:"Owned read witness",body:fullIssueBody,user:{id:1,login:"fixture"},html_url:"https://github.com/acme/widget/issues/17",created_at:now,updated_at:now}});
        retained=brokerAttempt.parse({...intent,phase:{kind:"completed",handle,start:grant.receipt,result:brokerWorkerResult(facts),exit:{kind:"exit",code:0},death:{...death,evidenceDigest:canonicalDigest(death)},outputDigest:"d".repeat(64),
          worker:{version:1,recipeDigest:canonicalDigest(intent.prepared.recipe),factsDigest:canonicalDigest(facts),facts}}});
        if(retained.phase.kind!=="completed")throw new Error("Missing physical completion");
        const {worker: _worker,...legacyPhase}=retained.phase;
        const current=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:intent.operationId}));
        const incomplete=operationEffectCompletion(current,{backend:"broker",attempt:{...retained,phase:legacyPhase}});assert.ok(incomplete);
        await assert.rejects(f.store.transaction(db=>operations.completeEvidence(db,incomplete)),{code:"operation_conflict"});missingFactsRejections++;
        if(mode!=="complete")throw new Error("lost dispatch reply");
        return {backend:"broker" as const,attempt:retained};
      },
      async status() {assert.ok(retained);return {backend:"broker" as const,attempt:retained};},
      async acknowledge() {
        assert.ok(retained);assert.equal(retained.phase.kind,"completed");if(retained.phase.kind!=="completed")throw new Error("No result");
        acks++;if(acks===1)throw new Error("lost ACK reply");
        const {phase,...intent}=retained,completion=operationEffectCompletion(await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:intent.operationId})),{backend:"broker",attempt:retained});assert.ok(completion);
        return {backend:"broker" as const,attempt:brokerAttempt.parse({...intent,phase:{kind:"retired",handle:phase.handle,start:phase.start,death:phase.death,resultDigest:canonicalDigest(phase.result),evidenceDigest:canonicalDigest(phase)}})};
      },
    };
    const relay=new JobToolRelay({ history: currentHistoryFixture,store:f.store,effects,runtime:{async progress(){return {kind:"unavailable"};}}});
    const proposal={...key,generation:f.scope.generation,episodeId:f.input.episodeId,nativeCallId:"read-authorized-issue",request:{kind:"read_github_issue",repository,number:17}};
    let operation=await relay.advance(proposal);
    assert.equal(operation.backend,"broker");assert.equal(operation.prepared?.backend,"broker");
    assert.ok(operation.prepared);assert.equal(operation.preparedDigest,canonicalDigest(operation.prepared));
    if(mode==="owner adopts verified broker result") {
      assert.equal(operation.state.kind,"uncertain");
      await f.store.transaction(db=>f.jobs.transition(db,key.ownerId,key.jobId,{desired:"running",work:"blocked",execution:{kind:"recovery_required",operationId:operationIdSchema.parse(operation.operationId)}}));
      assert.ok(retained);const completion=operationEffectCompletion(operation,{backend:"broker",attempt:retained});assert.ok(completion);
      await f.store.transaction(db=>new JobRecoveryResults().record(db,{...key,observation:completion}));
      const recovery=new JobRecovery(),card=await f.store.transaction(db=>recovery.open(db,key));assert.ok(card);assert.ok(card.dispositions.includes("adopt_verified_result"));
      assert.deepEqual(card.attemptHandles,[`broker:${operation.attemptId}`]);
      const commandId=randomUUID();await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"resolveRecovery",cardId:card.cardId,version:card.version,operationId:card.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision,acknowledgePossibleDuplication:false,disposition:"adopt_verified_result"}}));
      assert.equal((await f.store.transaction(db=>recovery.resolve(db,{...key,commandId}))).outcome.kind,"applied");
      operation=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId}));
    } else {
      if(operation.state.kind!=="completed")operation=await relay.advance(proposal);
      await f.store.transaction(db=>deliverCodingResult(db,{...key,generation:f.scope.generation,operationId:operation.operationId,attemptId:operation.attemptId}));
    }
    assert.equal(operation.state.kind,"completed");assert.equal(dispatches,1);
    const originalTarget=physicalStartTarget.strip().parse(operation);
    assert.deepEqual(await starts.inspectOriginalRetirement(originalTarget),{kind:"held",target:originalTarget,reason:"not_acknowledged"});
    assert.ok(retained?.phase.kind==="completed");if(retained?.phase.kind!=="completed")assert.fail();
    const {phase,...intent}=retained;
    const physicalAck=brokerAttempt.parse({...intent,phase:{kind:"retired",handle:phase.handle,start:phase.start,death:phase.death,
      resultDigest:canonicalDigest(phase.result),evidenceDigest:canonicalDigest(phase)}});
    const ack=operationEffectRetirement(operation,{backend:"broker",attempt:physicalAck});
    const writer=await f.pool.connect();
    try {
      await writer.query("BEGIN");await operations.acknowledgeEffectResult(writer,{ownerId:key.ownerId,observation:ack});
      assert.equal((await starts.inspectOriginalRetirement(originalTarget)).kind,"held","An independent reader cannot use an uncommitted ordinary ACK");
      await writer.query("ROLLBACK");
      assert.equal((await starts.inspectOriginalRetirement(originalTarget)).kind,"held","Rolled-back ordinary ACK leaves the original retained");
    } finally {await writer.query("ROLLBACK");writer.release();}
    await assert.rejects(relay.releaseResult({...key,generation:f.scope.generation,operationId:operation.operationId}),/lost ACK/);
    await relay.releaseResult({...key,generation:f.scope.generation,operationId:operation.operationId});
    assert.equal(acks,2);assert.equal(dispatches,1);assert.equal(missingFactsRejections,1);
    const persisted=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId}));
    const originalRetirement=await starts.inspectOriginalRetirement(originalTarget);
    assert.equal(originalRetirement.kind,"acknowledged");if(originalRetirement.kind!=="acknowledged")assert.fail();
    assert.deepEqual(originalRetirement.completion,persisted.state,"Private retirement inspection decodes the full committed text without changing its digest");
    assert.equal(persisted.state.kind,"completed");
    if(persisted.state.kind!=="completed" || !("version" in persisted.state) || persisted.state.version!==2 || persisted.state.evidence.backend!=="broker")throw new Error("Missing broker receipt");
    assert.equal(persisted.state.evidence.worker?.facts.kind,"read_issue");
    if(persisted.state.evidence.worker?.facts.kind!=="read_issue")throw new Error("Missing full issue facts");
    assert.equal(persisted.state.evidence.worker.facts.issue.body,fullIssueBody);
    assert.ok(Buffer.byteLength(JSON.stringify(persisted.state.evidence.worker.facts))>262144);
    assert.ok(persisted.state.result.text.includes("Truncated"));
    const checkpoint=codingJson.read(await f.readCheckpoint());assert.ok(JSON.stringify(checkpoint).includes("untrusted issue"));
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n,1);
    assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations")).rows[0].kind,"completed");
  });
});

test("a logical GitHub read cannot supply a write recipe",()=>{
  const prepared={version:1,backend:"broker",kind:"read_github_issue",descriptorDigest:"a".repeat(64),bindingRevision:1,authorizationDigest:"b".repeat(64),workspaceLeaseDigest:"c".repeat(64),recipe:{kind:"read_issue",plan:{repository,number:17}}};
  assert.ok(brokerPrepared.safeParse(prepared).success);
  assert.equal(brokerPrepared.safeParse({...prepared,recipe:{kind:"export_bundle",bundleId:randomUUID(),tip:{format:"sha1",hex:"d".repeat(40)}}}).success,false);
});
