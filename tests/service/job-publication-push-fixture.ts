import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import assert from "node:assert/strict";
import type {TestContext} from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { modelFixture } from "./job-model-fixtures.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { exercisePublicationRenewalMaterial } from "./job-publication-renewal-fixture.ts";
import { JobOperations,type JobOperation } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { brokerAttempt, brokerIntent, brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { gitSourceTree } from "../../src/service/job-git-source-tree.ts";
import { collectGitConfiguration } from "../../src/service/job-git-configuration.ts";
import { publicationPreparationInput } from "../../src/service/job-publication-preparation.ts";
import { preparePublicationSource, preparePublishedPublicationSource } from "../../src/service/job-publication-source.ts";
import { preparePublicationObservationSource } from "../../src/service/job-publication-observation-source.ts";
import { publicationSourceSelection, publishedPublicationSourceSelection } from "../../src/service/job-publication-source-contract.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { advanceNativeFixture,type NativeFixtureScope } from "./job-native-proposal-fixture.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { exercisePushReadbackJournal } from "./job-push-readback-sql-fixture.ts";
import { exerciseCommittedPushReadClaim, exerciseCommittedPushAdoption } from "./job-push-read-claim-fixture.ts";

type Fixture = Awaited<ReturnType<typeof modelFixture>>;
export type PhysicalPublicationFixture = {
  operation:"push_commit"|"create_draft_pr"|"reply_to_pr";
  workspace(input:{f:Fixture;scope:Fixture["scope"];epoch:{installationId:string;instanceId:string};adoptionId:string}):Promise<z.infer<typeof brokerWorkspacePreparation>>;
  dispatch(input:{f:Fixture;scope:Fixture["scope"];intent:z.infer<typeof brokerIntent>}):Promise<z.infer<typeof brokerAttempt>>;
  recover(input:{f:Fixture;scope:Fixture["scope"];original:z.infer<typeof brokerAttempt>}):Promise<void>;
};

/** Real Native proposals, SQL source/nonce/completion/delivery/ACK. Broker
 * process metadata and the remote write are controlled, not a Git proof. */
export async function qualifyNativePush(input:{f:Fixture;scope:NativeFixtureScope;epoch:{installationId:string;instanceId:string};
  baseManifest:z.infer<typeof gitSourceTree>;targetManifest:z.infer<typeof gitSourceTree>;
  readConfiguration?:Parameters<typeof collectGitConfiguration>[1];approval:"none"|"approve"|"reject"|"expire"|"paused"|"stop";test:TestContext;prewriteRefusal:boolean;independentRead?:boolean|"adopt"|"pause"|"stop";physical?:PhysicalPublicationFixture;
  repair?:{freshRead(operation:JobOperation):Promise<void>;resolutionCallId?:string}}) {
  const {f,epoch} = input, key = {ownerId:f.scope.ownerId,jobId:f.scope.jobId}, before = f.requests();
  assert.equal(input.scope.ownerId,key.ownerId);assert.equal(input.scope.jobId,key.jobId);
  async function nextScope(previous:NativeFixtureScope) {
  const old = await f.store.transaction(db => f.executions.get(db,key)); assert.ok(old);
  const workspace=await f.store.transaction(db=>f.executions.brokerWorkspace(db,previous));assert.ok(workspace);
  const termination = {...f.proof,workerId:previous.workerId};
  await f.store.transaction(db => f.executions.prepareRelease(db,{...previous,termination}));
  await f.store.transaction(db => f.executions.release(db,{...previous,termination,installationId:epoch.installationId,
    effects:controlledCleanup({installationId:epoch.installationId,jobId:key.jobId,generation:previous.generation,adoptionId:old.adoptionId})}));
  const acquired = await f.store.transaction(db => old.origin.kind==="watch_repair"?
    f.executions.acquireWatch(db,{...key,cycleId:old.origin.cycleId}):f.executions.acquire(db,key)); assert.ok(acquired.kind === "acquired");
  const execution = acquired.execution, scope = {...key,generation:execution.generation,workerId:execution.workerId};
  await f.store.transaction(db => f.executions.recordBrokerWorkspace(db,{...scope,installationId:epoch.installationId,
    preparation:{version:1,jobId:key.jobId,generation:scope.generation,adoptionId:execution.adoptionId,identity:{...epoch,policyDigest:"e".repeat(64)},
      workspaceLeaseDigest:workspace.workspaceLeaseDigest,preparedAt:new Date().toISOString()}}));
  return scope;
  }
  let scope = await nextScope(input.scope);
  let episodeId=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
  async function propose() {
  const advanced=await advanceNativeFixture({f,scope});episodeId=advanced.episodeId;
  const next=advanced.next;assert.ok(next.kind === "proposed");
  assert.equal(next.proposals.length,input.repair?.resolutionCallId?2:1);
  if(input.repair?.resolutionCallId){assert.equal(next.proposals[1].nativeCallId,input.repair.resolutionCallId);assert.equal(next.proposals[1].request.kind,"record_feedback_resolution");}
  return next.proposals[0];
  }
  let proposal = await propose();assert.equal(f.requests(),before+1);assert.ok(proposal.request.kind === "push_commit"); const request = proposal.request;
  let read = await f.store.transaction(db => preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId}));
  assert.deepEqual(await f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation: scope.generation })),
    { version: 1, kind: "qualified", selection: read.selection });
  assert.equal(publishedPublicationSourceSelection.safeParse(read.selection).success, false, "A qualified tip ahead of the acknowledged push cannot authorize PR metadata");
  await assert.rejects(f.store.transaction(db => preparePublishedPublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId})), /operation_conflict/);
  await assert.rejects(f.store.transaction(db => db.query("SELECT birbcrew_ts.job_published_publication_source($1,$2,$3,$4)",
    [key.ownerId,key.jobId,scope.generation,request.commitId])), /metadata requires an acknowledged published qualified tip/);
  const noFiles = async function* () { throw new Error("No configuration file selected in this source fixture"); };
  let data = publicationPreparationInput.parse({kind:"push_commit",read,baseManifest:input.baseManifest,targetManifest:input.targetManifest,
    baseConfiguration:await collectGitConfiguration(input.baseManifest,input.readConfiguration ?? noFiles),targetConfiguration:await collectGitConfiguration(input.targetManifest,input.readConfiguration ?? noFiles)});
  const operations = new JobOperations(), starts = new JobPhysicalStarts(f.pool);
  if (input.approval !== "none") {
    const original = {...key,generation:scope.generation,episodeId:episodeId,nativeCallId:proposal.nativeCallId,kind:request.kind,input:request,firstStart:"sql_nonce_v1"};
    if (input.approval === "expire") input.test.mock.timers.enable({apis:["Date"],now:Date.now()-25*60*60*1000});
    const blocked = await (async () => {try {return await f.store.transaction(db => operations.reserve(db,original,data));}
      finally {if (input.approval === "expire") input.test.mock.timers.reset();}})();
    assert.deepEqual(blocked.state,{kind:"cancelled",reason:"owner_approval"});assert.equal(blocked.prepared,null);
    assert.deepEqual(await f.store.transaction(db => operations.reserve(db,original,data)),blocked);
    const raw = (await f.pool.query("SELECT physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1",[blocked.operationId])).rows[0];
    assert.equal(raw.physical_start_nonce,null);
    const card = (await f.pool.query("SELECT body,approval_scope FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL",[key.jobId])).rows[0];
    assert.equal(card.approval_scope.kind,"workflow_publication");assert.equal(card.approval_scope.commitId,request.commitId);
    assert.equal(card.approval_scope.requiresApproval,true);assert.equal(card.body.title,"Publish workflow changes?");
    assert.ok(card.body.detail.includes(".github/workflows/ci.yml"));assert.ok(card.body.detail.includes(input.targetManifest.commit.hex));
    if (input.approval === "stop") {
      const commandId=randomUUID();
      await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"stop"}}));
      assert.equal((await f.store.transaction(db=>new JobCommands().applyControl(db,{...key,commandId}))).outcome.kind,"applied");
      assert.equal((await f.pool.query("SELECT closed_at IS NOT NULL AS closed FROM birbcrew_ts.job_cards WHERE card_id=$1",[card.body.cardId])).rows[0].closed,true);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_workflow_grants WHERE job_id=$1",[key.jobId])).rows[0].n,0);
      assert.equal(f.requests(),before+1);return {scope,published:false as const};
    }
    if (input.approval === "expire") {
      await f.store.transaction(db => new JobPublication().expire(db,key));
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_workflow_grants WHERE job_id=$1",[key.jobId])).rows[0].n,0);
      return {scope,published:false as const};
    }
    if (input.approval === "paused") await f.auth.within(f.actor.header,(db,actor) => f.jobs.admit(db,actor,key.jobId,{commandId:randomUUID(),action:{kind:"pause"}}));
    const commandId=randomUUID();
    await f.auth.within(f.actor.header,(db,actor) => f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"decide",cardId:card.body.cardId,version:card.body.version,choice:input.approval === "reject" ? "reject" : "approve"}}));
    const receipt = await f.store.transaction(db => new JobPublication().decide(db,{...key,commandId}));assert.equal(receipt.outcome.kind,"applied");
    assert.deepEqual(await f.store.transaction(db => new JobPublication().decide(db,{...key,commandId})),receipt);
    const grants = (await f.pool.query("SELECT grant_id,consumed_by FROM birbcrew_ts.job_workflow_grants WHERE job_id=$1",[key.jobId])).rows;
    if (input.approval === "reject") {assert.equal(grants.length,0);return {scope,published:false as const};}
    assert.equal(grants.length,1);assert.equal(grants[0].consumed_by,null);
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_workflow_grants SET scope_digest=$2 WHERE grant_id=$1",[grants[0].grant_id,"0".repeat(64)]),/immutable workflow grant/);
    await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.job_workflow_grants WHERE grant_id=$1",[grants[0].grant_id]),/immutable workflow grant/);
    if (input.approval === "paused") {
      await assert.rejects(f.store.transaction(db => preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId})));
      assert.equal(f.requests(),before+1);return {scope,published:false as const};
    }
    scope=await nextScope(scope);
    read=await f.store.transaction(db=>preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId}));
    data=publicationPreparationInput.parse({...data,read});
    proposal=await propose();assert.equal(f.requests(),before+2);assert.ok(proposal.request.kind === "push_commit");assert.deepEqual(proposal.request,request);
  }
  if(!input.repair)await f.store.transaction(async db => {
    await db.query("SAVEPOINT preparation_preview");
    if ((await f.jobs.get(db,key.ownerId,key.jobId)).branch === null) {
      await db.query("SAVEPOINT premature_branch");
      await assert.rejects(db.query("UPDATE birbcrew_ts.coding_jobs SET state=jsonb_set(state,'{branch}',to_jsonb($3::text)) WHERE owner_id=$1 AND job_id=$2",
        [key.ownerId,key.jobId,`codex/crew-${key.jobId}`]),error => error instanceof Error && "code" in error && error.code === "23514");
      await db.query("ROLLBACK TO SAVEPOINT premature_branch");await db.query("RELEASE SAVEPOINT premature_branch");
    }
    const operationId = randomUUID(), checked = await new JobPublication().prepare(db,{...scope,operationId,request},data);
    assert.ok(checked.kind === "prepared" && checked.prepared.version === 3);
    await exercisePublicationRenewalMaterial(db,checked.prepared);
    assert.equal(checked.prepared.workflow.kind,input.approval === "none" ? "unchanged" : "approved");
    for (const mutation of ["target","expected_old","branch","candidate","report","scope","grant","workspace"] as const) {
      const body = structuredClone(checked.prepared); let corrupt:unknown = body;
      switch (mutation) {
        case "target":body.recipe.plan.target={...body.recipe.plan.target,hex:"0".repeat(body.recipe.plan.target.hex.length)};break;
        case "expected_old":body.recipe.plan.expectedOld=body.recipe.plan.target;break;
        case "branch":corrupt={...body,recipe:{...body.recipe,plan:{...body.recipe.plan,branch:"main"}}};break;
        case "candidate":body.source.commit.qualification.candidate.candidateId=randomUUID();break;
        case "report":body.source.commit.qualification.reports[0].reportId=randomUUID();break;
        case "scope":body.workflow.scope.comparisonDigest="invalid";break;
        case "grant":corrupt={...body,workflow:{kind:"approved",scope:{...body.workflow.scope,requiresApproval:true},grantId:randomUUID(),commandId:randomUUID(),receiptDigest:"0".repeat(64)}};break;
        case "workspace":body.workspaceLeaseDigest="b".repeat(64);break;
      }
      await db.query("SAVEPOINT invalid_push");
      await assert.rejects(db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
        VALUES($1,$2,$3,$4,'push_commit',$5,$6,$7,$8,$9,'{"kind":"reserved"}','broker','remote_write',$10,'sql_nonce_v1')`,
      [key.ownerId,key.jobId,episodeId,proposal.nativeCallId,operationId,randomUUID(),scope.generation,codingJson.stringify(request),canonicalDigest(request),canonical(corrupt)]),
        error => error instanceof Error && "code" in error && error.code === "23514");
      await db.query("ROLLBACK TO SAVEPOINT invalid_push"); await db.query("RELEASE SAVEPOINT invalid_push");
    }
    await db.query("ROLLBACK TO SAVEPOINT preparation_preview");await db.query("RELEASE SAVEPOINT preparation_preview");
  });
  let retained:z.infer<typeof brokerAttempt>|undefined, dispatches = 0, reads = 0;
  const relay = new JobToolRelay({ history: currentHistoryFixture,store:f.store,runtime:{async progress(){return {kind:"unavailable"};}},effects:{
    async readRetire() { throw new Error("Unexpected physical read retirement in this controlled fixture"); },
    async readCandidateSource(){throw new Error("Push cannot read a mutable checkout");},
    async readPublicationSource(value){reads++;assert.deepEqual(value,read);return data;},
    async dispatch(value) {
      dispatches++;const {input:intent} = z.strictObject({backend:z.literal("broker"),input:brokerIntent}).parse(value);
      assert.ok(intent.prepared.version === 3);assert.equal(intent.prepared.source.commit.producer.operationId,request.commitId);
      if(input.physical?.operation==="push_commit") {
        retained=await input.physical.dispatch({f,scope,intent});
        throw new Error("Owned physical producer reply lost after scope death");
      }
      const target = physicalStartTarget.extend({backend:z.literal("broker")}).strip().parse(intent);
      const start = await starts.claim({...target,...epoch,nonce:randomBytes(32).toString("hex")});assert.ok(start.kind === "claimed");
      const bootId = randomUUID(), actor = {bootId,pid:301,birth:"1"}, handle = {version:1,deadlineNs:"123456789012345",
        workspaceLeaseDigest:intent.prepared.workspaceLeaseDigest,views:{layout:"private_quota_v1",mode:"mutation",device:"1",projectId:1000000,
          hardBytes:8388608,hardInodes:512,rootInode:"2",workInode:"3",homeInode:"4",tmpInode:"5",outputInode:"6"},
        resourcePolicyDigest:canonicalDigest(brokerResourcePolicy),attemptId:target.attemptId,nonce:start.receipt.nonce,cgroupInode:"999",credentialUid:2000,
        supervisor:actor,worker:{...actor,pid:302,birth:"2"}};
      const death = {version:1,attemptId:target.attemptId,bootId,cgroupInode:handle.cgroupInode,observedBy:{...actor,pid:303,birth:"3"},
        observedAt:new Date().toISOString(),procsEmpty:true,populated:false,observedProcesses:[handle.supervisor,handle.worker],observedProcessesGone:true};
      const ref = `refs/heads/codex/crew-${key.jobId}`, facts = brokerWorkerFacts.parse(input.prewriteRefusal && dispatches === 1 ?
        {kind:"push_refused",baseRef:`refs/heads/${intent.prepared.source.baseRef}`,expectedBase:intent.prepared.source.remoteBase.sourceTree.commit,
          observation:{kind:"changed",tip:null}} : {kind:"push",target:intent.prepared.recipe.plan.target,ref,
        readback:{kind:"verified",target:intent.prepared.recipe.plan.target,ref}});
      retained = brokerAttempt.parse({...intent,phase:{kind:"completed",handle,start:start.receipt,result:brokerWorkerResult(facts),exit:{kind:"exit",code:0},
        death:{...death,evidenceDigest:canonicalDigest(death)},outputDigest:"f".repeat(64),worker:{version:1,recipeDigest:canonicalDigest(intent.prepared.recipe),factsDigest:canonicalDigest(facts),facts}}});
      throw new Error("Lost push reply after retained completion");
    },
    async status(){assert.ok(retained);return {backend:"broker",attempt:retained};},
    async acknowledge(value) {
      assert.ok(retained && (retained.phase.kind === "completed" || retained.phase.kind === "retired"));
      const first = retained.phase.kind === "completed";
      const digest = z.object({backend:z.literal("broker"),input:z.object({resultDigest:z.string()})}).parse(value).input.resultDigest;
      if (retained.phase.kind === "completed") retained=brokerAttempt.parse({...retained,phase:{kind:"retired",handle:retained.phase.handle,start:retained.phase.start,
        resultDigest:digest,evidenceDigest:canonicalDigest(retained.phase),death:retained.phase.death}});
      else assert.equal(retained.phase.resultDigest,digest);
      if (first) assert.equal((await starts.inspectOriginalRetirement(physicalStartTarget.strip().parse(retained))).kind,"held","A returned Root ACK is earlier than committed Node ACK");
      return {backend:"broker",attempt:retained};
    },
  }});
  let call = {...key,generation:scope.generation,episodeId:episodeId,nativeCallId:proposal.nativeCallId,request};
  let first = await relay.advance(call);
  assert.equal((await f.pool.query(`SELECT birbcrew_ts.job_source_adoption_supported(o,'{"kind":"completed","version":2}'::jsonb) AS supported
    FROM birbcrew_ts.job_operations o WHERE operation_id=$1`, [first.operationId])).rows[0].supported, false,
    "Generic version2 normalization cannot bypass the original push reader and retirement requirements");
  if(first.state.kind==="reserved" && input.repair){await input.repair.freshRead(first);first=await relay.advance(call);}
  assert.equal(first.state.kind,"uncertain");
  if(input.physical?.operation==="push_commit") {
    assert.ok(retained);assert.equal(dispatches,1);
    await input.physical.recover({f,scope,original:retained});
    return {scope,published:false as const};
  }
  if (input.independentRead) {
    assert.ok(retained);
    if (typeof input.independentRead === "string") await exerciseCommittedPushAdoption({ f, scope, retained }, input.independentRead === "adopt" ? undefined : input.independentRead);
    else await exerciseCommittedPushReadClaim({ f, scope, retained });
    return { scope, published:false as const };
  }
  if (!input.repair && input.approval === "none" && !input.prewriteRefusal) {
    const observed = retained; assert.ok(observed);
    await f.store.transaction(db => exercisePushReadbackJournal(db, { f, scope, retained: observed }));
  }
  let completed = await relay.advance(call);assert.ok(completed.state.kind === "completed");assert.equal(dispatches,1);assert.equal(reads,1);
  if (input.prewriteRefusal) {
    assert.equal(completed.state.result.isError,true);
    assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).branch,null);
    await assert.rejects(f.store.transaction(db=>preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId})));
    await f.store.transaction(db=>deliverCodingResult(db,{...key,generation:scope.generation,operationId:completed.operationId,attemptId:completed.attemptId}));
    await relay.releaseResult({...key,generation:scope.generation,operationId:completed.operationId});
    assert.equal((await starts.inspectOriginalRetirement(physicalStartTarget.strip().parse(completed))).kind,"acknowledged","A fully acknowledged prewrite refusal can release only private process resources");
    const unchanged=await f.store.transaction(db=>preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId}));
    assert.equal(unchanged.selection.baseline.kind,"fetch");
    scope=await nextScope(scope);read=await f.store.transaction(db=>preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId}));
    data=publicationPreparationInput.parse({...data,read});proposal=await propose();assert.ok(proposal.request.kind === "push_commit");assert.deepEqual(proposal.request,request);
    call={...key,generation:scope.generation,episodeId:episodeId,nativeCallId:proposal.nativeCallId,request};
    assert.equal((await relay.advance(call)).state.kind,"uncertain");
    completed=await relay.advance(call);assert.ok(completed.state.kind === "completed");assert.equal(completed.state.result.isError,false);
  }
  await assert.rejects(f.store.transaction(db => preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId})));
  const originalTarget = physicalStartTarget.strip().parse(completed);
  await assert.rejects(f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation: scope.generation })));
  assert.equal((await starts.inspectOriginalRetirement(originalTarget)).kind,"held");
  await f.store.transaction(db => deliverCodingResult(db,{...key,generation:scope.generation,operationId:completed.operationId,attemptId:completed.attemptId}));
  await relay.releaseResult({...key,generation:scope.generation,operationId:completed.operationId});
  await relay.releaseResult({...key,generation:scope.generation,operationId:completed.operationId});
  const retirement = await starts.inspectOriginalRetirement(originalTarget);
  assert.equal(retirement.kind,"acknowledged"); if(retirement.kind!=="acknowledged")assert.fail();
  assert.deepEqual(retirement.completion,completed.state);
  const after = await f.store.transaction(db => preparePublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId}));
  assert.ok(after.selection.baseline.kind === "push");assert.equal(after.selection.baseline.publication.producer.operationId,completed.operationId);
  assert.deepEqual(after.selection.baseline.tree.sourceTree.commit,input.targetManifest.commit);
  const published = await f.store.transaction(db => preparePublishedPublicationSource(db,{...key,generation:scope.generation,commitId:request.commitId}));
  assert.deepEqual(await f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation: scope.generation })),
    { version: 1, kind: "qualified", selection: published.selection });
  assert.deepEqual(published, after);
  const sqlPublished = await f.store.transaction(db => db.query("SELECT birbcrew_ts.job_published_publication_source($1,$2,$3,$4) AS source",
    [key.ownerId,key.jobId,scope.generation,request.commitId]));
  assert.deepEqual(sqlPublished.rows[0].source, published.selection);
  const differentTree = { format: after.selection.commit.facts.tree.format, hex: "f".repeat(after.selection.commit.facts.tree.hex.length) };
  const substituted = { ...after.selection, baseline: { ...after.selection.baseline, tree: { ...after.selection.baseline.tree,
    sourceTree: { ...after.selection.baseline.tree.sourceTree, gitTree: differentTree },
    configuration: { ...after.selection.baseline.tree.configuration, gitTree: differentTree } } } };
  assert.equal(publicationSourceSelection.safeParse(substituted).success, true);
  assert.equal(publishedPublicationSourceSelection.safeParse(substituted).success, false, "Matching commit IDs do not excuse a substituted baseline tree");
  assert.equal((await f.store.transaction(db => f.jobs.get(db,key.ownerId,key.jobId))).branch,`codex/crew-${key.jobId}`);
  for (const branch of [null,"main",`codex/crew-${randomUUID()}`]) {
    await assert.rejects(f.store.transaction(db => db.query("UPDATE birbcrew_ts.coding_jobs SET state=jsonb_set(state,'{branch}',$3::jsonb) WHERE owner_id=$1 AND job_id=$2",
      [key.ownerId,key.jobId,JSON.stringify(branch)])),error => error instanceof Error && "code" in error && error.code === "23514");
  }
  if (input.approval === "approve") {
    const grant = (await f.pool.query("SELECT consumed_by FROM birbcrew_ts.job_workflow_grants WHERE job_id=$1",[key.jobId])).rows[0];
    assert.equal(grant.consumed_by,completed.operationId);
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_workflow_grants SET consumed_by=NULL WHERE consumed_by=$1",[completed.operationId]),/immutable workflow grant/);
  }
  assert.equal(dispatches,input.prewriteRefusal ? 2 : 1);assert.equal(reads,dispatches);return {scope,published:true as const,operationId:completed.operationId};
}
