import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { enrolled } from "./native-fixtures.ts";
import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import { restoredHistorySource, restoredOperationObservation, type JobHistory } from "../../src/service/job-restored-history-contract.ts";
import { githubCompactPullFor } from "../../src/service/job-github-contract.ts";
import { runtimeTarget } from "../../src/service/job-runtime-contract.ts";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import { runtimeAdoption } from "../../src/service/job-runtime-state.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createAssistantMessageEventStream,fauxAssistantMessage } from "@earendil-works/pi-ai";
import { mkdtemp, rm,readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { PoolClient } from "pg";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { brokerRegistryIdentity } from "../../src/service/job-broker-process-contract.ts";
import { brokerWatchClaim } from "../../src/service/job-watch-broker-contract.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { JobWatchResolutions } from "../../src/service/job-watch-resolutions.ts";
import { watchResolutionRequest } from "../../src/service/job-watch-resolution-contract.ts";
import { closeOwnerInteractions } from "../../src/service/job-owner-interactions.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { qualifyNativeCheckout, checkoutScenarios } from "./job-publication-checkout-fixture.ts";
import { watchFixture } from "./job-watch-fixture.ts";
import { controlledCleanup, controlledJobController, withControlledJobModelWorker } from "./job-effects-fixture.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { physicalStartCatalogDigest } from "../../src/service/job-tool-catalog.ts";
import { physicalStartRequest } from "../../src/service/job-physical-start-contract.ts";
import { jobWatchCollection } from "../../src/service/job-github-watch-contract.ts";
import { codingInputBudget } from "../../src/service/pi-coding-context.ts";
import { WatchModelRefused } from "../../src/service/job-watch-limit.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { JobEpisodes } from "../../src/service/job-episodes.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobQuestions } from "../../src/service/job-questions.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { advanceNativeFixture } from "./job-native-proposal-fixture.ts";
import { watchWorkspaceFixture } from "./job-watch-workspace-fixture.ts";
import { qualifyWatchedCandidate } from "./job-watch-qualification-fixture.ts";
import { qualifyNativeCommit } from "./job-publication-commit-fixture.ts";
import { qualifyNativePush } from "./job-publication-push-fixture.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { qualifyNativeFreeze } from "./job-publication-freeze-fixture.ts";
import { prepareCandidateSource } from "../../src/service/job-candidate-source.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { publicationToolRequests,workspaceToolRequests } from "@birbcrew/client/contract";
import { localEpisodeCapture } from "./job-episode-fixtures.ts";

test("finding evidence cannot create repair authority in an ordinary Native batch",async t=>{
  const f=await modelFixture(t,()=>fauxAssistantMessage([fauxToolCall("record_feedback_resolution",{publication:{kind:"reply",replyOperationId:randomUUID(),
    findings:[{keyDigest:"a".repeat(64),explanation:"This untrusted claim cannot grant authority."}]}},{id:"ordinary-resolution"})],{stopReason:"toolUse"}));
  const started=await f.start();await f.store.transaction(db=>f.models.complete(db,started.completion));
  const value={ownerId:f.scope.ownerId,jobId:f.scope.jobId,generation:f.scope.generation,episodeId:f.input.episodeId,nativeCallId:"ordinary-resolution",action:"record"};
  const resolver=new JobWatchResolutions(),checkpoint=await f.store.transaction(db=>resolver.record(db,value));
  const result=checkpoint.pending?.slots[0];assert.equal(result?.kind,"settled");if(result?.kind!=="settled")assert.fail();
  assert.equal(result.result.isError,true);assert.match(JSON.stringify(result.result),/requires an active PR repair/);
  assert.deepEqual(await f.store.transaction(db=>resolver.record(db,value)),checkpoint);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_resolution_requests")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n,0);
});

test("a watch row without acknowledged publication history cannot authorize a physical read",async t=>{
  const f=await watchFixture(t),starts=new JobPhysicalStarts(f.pool);
  const read=await f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"repair_dispatch"}));
  assert.equal(read.kind,"reserved");if(read.kind!=="reserved")assert.fail();
  const {rows:[epoch]}=await f.pool.query(`SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton`);
  const claim=brokerWatchClaim.parse({version:1,target:{...f.key,readId:read.read.readId,sequence:read.read.sequence,
    requestDigest:read.read.requestDigest,registrationDigest:canonicalDigest(f.registration)},identity:{...epoch,policyDigest:"e".repeat(64)},
    slot:0,epoch:1,nonce:randomBytes(32).toString("hex"),handleDigest:randomBytes(32).toString("hex")});
  const frontier=await starts.inspectWatchFrontier(claim.identity);
  assert.deepEqual(frontier.slots,Array.from({length:4},(_,slot)=>({slot,epoch:0,claim:null,retirement:null})));
  await assert.rejects(starts.inspectWatchFrontier({...claim.identity,instanceId:randomUUID()}),PhysicalStartRefused);
  await assert.rejects(starts.claimWatchRead(claim),PhysicalStartRefused);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_read_claims")).rows[0].n,0);
});

// Publication provenance is real Native/SQL acknowledged history. Broker/watch
// handles, nonces and removal certificates are controlled SQL inputs. Summary
// and final model workers have actual confined process and termination receipts.
test("watch launch authority commits once, preserves spent claims, and requires result acknowledgment before slot reuse",async t=>{
  for(const interaction of ["question","approval","question_limit","summary_success","summary_spent","summary_limit","capture_block","resolution","summary_auto","summary_auto_stale","repair","recovery","recovery_source","owner_batch","recovery_empty"] as const)await t.test(interaction,async t=>{
  let exercised=false;
  await qualifyNativeCheckout(t,checkoutScenarios[0],undefined,async ({f,watch,scope,repair,selectPlainResponse,selectInteractionResponse,runWatched,continueWatched})=>{
    exercised=true;
    const starts=new JobPhysicalStarts(f.pool),watches=new JobWatch(),key={ownerId:watch.ownerId,jobId:watch.jobId,watchId:watch.watchId};
    const {rows:[epoch]}=await f.pool.query(`SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton`);
    const identity=brokerRegistryIdentity.parse({...epoch,policyDigest:"e".repeat(64)});
    const beforeRequests=f.requests(),beforeSegments=(await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n;
    async function reserve(slotEpoch:number) {
      const result=await f.store.transaction(db=>watches.reserveRead(db,{...key,purpose:"repair_dispatch"}));
      assert.equal(result.kind,"reserved");if(result.kind!=="reserved")assert.fail();
      return brokerWatchClaim.parse({version:1,target:{...key,readId:result.read.readId,sequence:result.read.sequence,
        requestDigest:result.read.requestDigest,registrationDigest:canonicalDigest(watch.registration)},identity,slot:0,epoch:slotEpoch,
        nonce:randomBytes(32).toString("hex"),handleDigest:randomBytes(32).toString("hex")});
    }
    async function settle(claim:ReturnType<typeof brokerWatchClaim.parse>) {
      await f.store.transaction(db=>watches.recordReadFailure(db,{...key,readId:claim.target.readId,reason:"github_unavailable",retryAfterMs:0}));
      return starts.inspectWatchRead({target:claim.target,identity});
    }
    const first=await reserve(1),probe={target:first.target,identity};
    const material=await starts.inspectWatchRead(probe);
    assert.equal(material.startEligible,true);assert.equal(material.claim,null);assert.ok(material.request);
    assert.equal(canonicalDigest(material.request),first.target.requestDigest);
    await assert.rejects(starts.claimWatchRead({...first,target:{...first.target,registrationDigest:"0".repeat(64)}}),PhysicalStartRefused);
    await assert.rejects(starts.claimWatchRead({...first,identity:{...identity,instanceId:randomUUID()}}),PhysicalStartRefused);
    const {rows:[saved]}=await f.pool.query("SELECT request FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[first.target.readId]);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET request=jsonb_set(request,'{cacheDigest}',to_jsonb(repeat('0',64))) WHERE read_id=$1",[first.target.readId]);
    await assert.rejects(starts.claimWatchRead(first),PhysicalStartRefused);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET request=$2 WHERE read_id=$1",[first.target.readId,JSON.stringify(saved.request)]);
    const claims=await Promise.all([starts.claimWatchRead(first),starts.claimWatchRead({...first,nonce:randomBytes(32).toString("hex")})]);
    assert.deepEqual(claims.map(result=>result.kind).sort(),["claimed","spent"]);
    const winner=claims.find(result=>result.kind==="claimed");assert.ok(winner);
    assert.ok(claims.every(result=>canonicalDigest(result.claim)===canonicalDigest(winner.claim)));
    const claim=winner.claim,certificateDigest="a".repeat(64);
    await assert.rejects(starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:null}),PhysicalStartRefused);
    for(const sql of [
      "UPDATE birbcrew_ts.job_watch_read_claims SET claim=jsonb_set(claim,'{nonce}',to_jsonb(repeat('0',64)))",
      "DELETE FROM birbcrew_ts.job_watch_read_claims",
      "TRUNCATE birbcrew_ts.job_watch_read_claims",
    ])await assert.rejects(f.pool.query(sql),{code:"23514"});
    const acknowledged=await settle(claim);assert.equal(acknowledged.state,"discarded");assert.ok(acknowledged.observationDigest);
    const next=await reserve(2);
    await assert.rejects(starts.claimWatchRead(next),PhysicalStartRefused);
    await assert.rejects(starts.claimWatchRead({...next,slot:1}),PhysicalStartRefused);
    await assert.rejects(starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:"0".repeat(64)}),PhysicalStartRefused);
    const retired=await starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:acknowledged.observationDigest});
    assert.ok(retired.retirement);
    assert.deepEqual(await starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:acknowledged.observationDigest}),retired);
    await assert.rejects(starts.retireWatchRead({claim,certificateDigest:"b".repeat(64),acknowledgmentDigest:acknowledged.observationDigest}),PhysicalStartRefused);
    assert.equal((await starts.claimWatchRead({...claim,nonce:randomBytes(32).toString("hex")})).kind,"spent");
    await assert.rejects(starts.claimWatchRead({...next,epoch:1}),PhysicalStartRefused);

    // A decision generated by SQL must never escape a failed COMMIT.
    await f.pool.query("CREATE TABLE birbcrew_ts.fixture_watch_commits(read_id uuid PRIMARY KEY)");
    await f.pool.query("INSERT INTO birbcrew_ts.fixture_watch_commits VALUES($1)",[claim.target.readId]);
    await f.pool.query(`ALTER TABLE birbcrew_ts.job_watch_read_claims ADD CONSTRAINT fixture_watch_commit
      FOREIGN KEY(read_id) REFERENCES birbcrew_ts.fixture_watch_commits(read_id) DEFERRABLE INITIALLY DEFERRED`);
    await assert.rejects(starts.claimWatchRead(next),PhysicalStartRefused);
    assert.equal((await starts.inspectWatchRead({target:next.target,identity})).claim,null);
    await f.pool.query("INSERT INTO birbcrew_ts.fixture_watch_commits VALUES($1)",[next.target.readId]);
    assert.equal((await starts.claimWatchRead(next)).kind,"claimed");
    const nextAck=await settle(next);
    await starts.retireWatchRead({claim:next,certificateDigest:"c".repeat(64),acknowledgmentDigest:nextAck.observationDigest});
    const frontier=await starts.inspectWatchFrontier(identity);
    assert.equal(frontier.slots[0]?.epoch,2);assert.deepEqual(frontier.slots[0]?.claim,next);
    assert.equal(frontier.slots[0]?.retirement?.certificateDigest,"c".repeat(64));
    await f.pool.query("ALTER TABLE birbcrew_ts.job_watch_read_claims DROP CONSTRAINT fixture_watch_commit");
    await f.pool.query("DROP TABLE birbcrew_ts.fixture_watch_commits");

    // Read claims, intermediate termination certificates, readiness and input
    // envelopes are controlled SQL inputs. Publication provenance remains the
    // actual acknowledged Native history above.
    const historical=await f.store.transaction(db=>f.executions.get(db,{ownerId:scope.ownerId,jobId:scope.jobId}));assert.ok(historical);
    const historicalTermination={...f.proof,workerId:scope.workerId};
    await f.store.transaction(db=>f.executions.prepareRelease(db,{...scope,termination:historicalTermination}));
    await f.store.transaction(db=>f.executions.release(db,{...scope,termination:historicalTermination,installationId:identity.installationId,
      effects:controlledCleanup({installationId:identity.installationId,jobId:scope.jobId,generation:scope.generation,adoptionId:historical.adoptionId})}));
    // Compact the original publication episode through its production source,
    // summary and activation APIs before admitting a separate bounded repair.
    const episodes=new JobEpisodes(),jobKey={ownerId:key.ownerId,jobId:key.jobId};
    const oldEpisode=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
    const controllerDirectory=await mkdtemp(join(tmpdir(),"crew-watch-controller-"));t.after(()=>rm(controllerDirectory,{recursive:true,force:true}));
    const captureRuntime=await localEpisodeCapture(t,key.jobId,identity.installationId);
    let captureUnavailable=false,captureAttempts=0;
    let watchedWorkspace:ReturnType<typeof watchWorkspaceFixture>|null=null;
    const unexpected=async():Promise<never>=>{throw new Error("No repository effect belongs to initial watch context preparation");};
    let selectedHistory:JobHistory=currentHistoryFixture;
    const controller=controlledJobController({directory:controllerDirectory,helper:resolve(".proof/bin/job-worker-lock"),installationId:identity.installationId},{
      store:f.store,profile:async()=>f.profile,history:{operation:target=>selectedHistory.operation(target)},runtime:{
        async adopt(input){return runtimeAdoption.parse(input).previousGeneration+1;},async quiesce(){},async terminate(){return watchedWorkspace?watchedWorkspace.runtime.terminate():[];},
        async progress(){return {kind:"unavailable"};},async captureWorkspace(input){captureAttempts++;if(captureUnavailable)throw new Error("Owned unavailable repair snapshot");return captureRuntime(input);},
        dispatch:input=>watchedWorkspace?watchedWorkspace.runtime.dispatch(input):unexpected(),
        status:input=>watchedWorkspace?watchedWorkspace.runtime.status(input):unexpected(),
        acknowledge:input=>watchedWorkspace?watchedWorkspace.runtime.acknowledge(input):unexpected(),
        inspectLinkedScope:unexpected,authorizeLinkedOperation:unexpected,
      },
    });
    const tickContext={signal:new AbortController().signal,heartbeat(){}};selectPlainResponse();
    await controller.tick(jobKey,tickContext);
    const contextPreparation={...jobKey,publicationOperationId:watch.registration.publication.producer.operationId};
    assert.deepEqual(await f.store.transaction(db=>episodes.prepareWatch(db,contextPreparation)),{kind:"preparing"});
    assert.deepEqual(await f.store.transaction(db=>episodes.prepareWatch(db,contextPreparation)),{kind:"preparing"});
    selectPlainResponse();await controller.tick(jobKey,tickContext);
    const parked=await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId));
    assert.notEqual(parked.activeEpisode,oldEpisode);assert.equal(parked.work,"watching_pr");
    const {rows:[activeEpisode]}=await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1",[parked.activeEpisode]);
    const activated=parseCodingCheckpoint(codingJson.read(activeEpisode.checkpoint));
    assert.equal(activated.messages.some(message=>message.role==="user"),false);
    assert.equal(activated.ownerReceipts.length,0);
    assert.deepEqual(await f.store.transaction(db=>episodes.prepareWatch(db,contextPreparation)),{kind:"ready"});
    assert.deepEqual(await f.store.transaction(db=>episodes.prepareWatch(db,contextPreparation)),{kind:"ready"});
    const parkedRequests=f.requests();await controller.tick(jobKey,tickContext);assert.equal(f.requests(),parkedRequests);
    await f.store.transaction(async db=>{
      const job=await f.jobs.get(db,key.ownerId,key.jobId,true);
      await f.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,execution:{kind:"idle"},work:"watching_pr"});
      await db.query(`INSERT INTO birbcrew_ts.model_readiness(profile_id,descriptor)
        SELECT profile,$2::jsonb FROM birbcrew_ts.coding_jobs WHERE job_id=$1 ON CONFLICT(profile_id) DO UPDATE SET descriptor=excluded.descriptor,checked_at=clock_timestamp()`,
      [key.jobId,JSON.stringify({readiness:"ready",provider:f.profile.model.provider,modelId:f.profile.model.id})]);
    });
    const binding=watch.registration.binding,registered=binding.registration,head=interaction==="repair"?repair.manifest.commit.hex:"a".repeat(40),timestamp="2026-12-06T00:00:00Z";
    const name=`${binding.repository.owner}/${binding.repository.name}`,repo={id:registered.repositoryId,full_name:name};
    const collection=jobWatchCollection.parse({cache:{bindingDigest:canonicalDigest(binding),updatedThrough:null,pages:[]},pollIntervalMs:0,
      feeds:{pull:{id:registered.id,number:registered.number,node_id:registered.nodeId,state:"open",draft:true,title:"Registered PR",body:"Untrusted description",user:{id:1,login:"agent"},
        head:{ref:binding.head,sha:head,repo},base:{ref:binding.base,sha:"b".repeat(40),repo},html_url:`https://github.com/${name}/pull/${registered.number}`,
        created_at:timestamp,updated_at:timestamp,merged_at:null},reviews:[{id:10,user:{id:2,login:"reviewer"},body:"Please fix the failing test.",state:"CHANGES_REQUESTED",submitted_at:timestamp,
          commit_id:head,html_url:`https://github.com/${name}/pull/${registered.number}#pullrequestreview-10`,pull_request_url:`https://api.github.com/repos/${name}/pulls/${registered.number}`}],
        inline:[],conversation:[],checks:[],statuses:[]}});
    if(interaction==="resolution" || interaction==="repair")collection.feeds.reviews.push({...collection.feeds.reviews[0],id:11,
      html_url:`https://github.com/${name}/pull/${registered.number}#pullrequestreview-11`,body:"Please explain the separate design decision."});
    if(interaction==="repair"){
      const review=collection.feeds.reviews[0],user=review.user;
      collection.feeds.inline.push({id:20,pull_request_review_id:10,user,body:"Cover the error at this call site.",
        path:"tracked.txt",line:1,commit_id:head,original_commit_id:head,created_at:timestamp,updated_at:timestamp,
        html_url:`https://github.com/${name}/pull/${registered.number}#discussion_r20`,pull_request_url:review.pull_request_url});
      collection.feeds.checks.push({id:40,name:"CI",head_sha:head,url:`https://api.github.com/repos/${name}/check-runs/40`,
        html_url:`https://github.com/${name}/pull/${registered.number}/checks`,app:{id:50},status:"completed",conclusion:"failure",
        started_at:timestamp,completed_at:timestamp,output:{title:"Failed",summary:"Regression test failed",text:null}});
    }
    async function observe(slotEpoch:number){
      const value=await reserve(slotEpoch);assert.equal((await starts.claimWatchRead(value)).kind,"claimed");
      await f.store.transaction(db=>watches.recordRead(db,{...key,readId:value.target.readId,collection}));
      const inspection=await starts.inspectWatchRead({target:value.target,identity}),certificateDigest="d".repeat(64);
      await starts.retireWatchRead({claim:value,certificateDigest,acknowledgmentDigest:inspection.observationDigest});
      await f.store.transaction(db=>watches.acknowledgeRetirement(db,{target:value.target,certificateDigest}));return value;
    }
    if(interaction==="recovery_empty")collection.feeds.reviews=[];
    await observe(3);
    if(interaction==="recovery_empty"){
      const commandId=randomUUID();
      await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"message",text:"Investigate my selected change in one bounded owner batch."}}));
      const beforeOwner=f.requests();await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeOwner);
    }
    await f.pool.query("UPDATE birbcrew_ts.job_watches SET coalesce_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
    const dispatch=await observe(4),admission=await f.store.transaction(db=>watches.admit(db,{...key,readId:dispatch.target.readId}));
    assert.equal(admission.kind,"cycle");if(admission.kind!=="cycle")assert.fail();
    const cycleId=admission.cycle.cycleId;
    if(interaction==="repair"){
      const {rows:admitted}=await f.pool.query(`SELECT f.feed,f.classification FROM birbcrew_ts.job_watch_cycle_findings c
        JOIN birbcrew_ts.job_watch_findings f USING(watch_id,key_digest) WHERE c.cycle_id=$1 ORDER BY f.feed,f.external_id`,[cycleId]);
      assert.deepEqual(admitted,[{feed:"check",classification:"failed_ci"},{feed:"inline",classification:"feedback"},
        {feed:"review",classification:"feedback"},{feed:"review",classification:"feedback"}]);
    }
    const begun=await f.store.transaction(db=>watches.beginCycle(db,{ownerId:key.ownerId,jobId:key.jobId}));assert.equal(begun.kind,"cycle");
    if(interaction==="summary_auto" || interaction==="summary_auto_stale"){
      const predecessor=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
      await f.store.transaction(db=>watches.reserveBudget(db,{...key,cycleId,reservationId:randomUUID(),kind:"model",amount:admission.cycle.maxTokens}));
      await controller.tick(jobKey,tickContext);
      assert.equal(f.requests(),beforeRequests+2);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}))).state,"token_limit");
      await f.pool.query("UPDATE birbcrew_ts.job_watches SET retry_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
      const fresh=await observe(5),retry=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
      assert.equal(retry.kind,"cycle");if(retry.kind!=="cycle")assert.fail();
      if(interaction==="summary_auto_stale"){
        await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET completed_at=clock_timestamp()-interval '2 minutes' WHERE watch_id=$1",[watch.watchId]);
        assert.equal((await controller.tick(jobKey,tickContext)).kind,"waiting");
        assert.equal(f.requests(),beforeRequests+2);
        assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode,predecessor);
        assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions WHERE watch_cycle_id=$1",[retry.cycle.cycleId])).rows[0].n,0);
        assert.equal((await f.store.transaction(db=>f.executions.get(db,jobKey)))?.state.kind,"released");
        return;
      }
      selectPlainResponse();await controller.tick(jobKey,tickContext);
      assert.notEqual((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode,predecessor,"The next bounded cycle must summarize before another coding request");
      selectPlainResponse();await controller.tick(jobKey,tickContext);
      const {rows:models}=await f.pool.query(`SELECT m.purpose->>'kind' AS purpose,m.state->>'kind' AS state,r.amount
        FROM birbcrew_ts.job_model_segments m JOIN birbcrew_ts.job_executions e ON e.job_id=m.job_id AND e.worker_id=m.worker_id
        JOIN birbcrew_ts.job_watch_budget_reservations r ON r.reservation_id=m.segment_id AND r.kind='model'
        WHERE e.watch_cycle_id=$1 ORDER BY m.generation`,[retry.cycle.cycleId]);
      assert.deepEqual(models.map(model=>[model.purpose,model.state]),[["episode_summary","summary_completed"],["coding","completed"]]);
      assert.ok(models.every(model=>model.amount>0));
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:retry.cycle.cycleId}))).state,"completed");
      assert.equal(f.requests(),beforeRequests+4);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}))).reservedTokens,admission.cycle.maxTokens);
      const beforeIdle=f.requests();await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeIdle);
      return;
    }
    if(interaction==="capture_block"){
      captureUnavailable=true;const beforeCapture=captureAttempts;
      await f.store.transaction(db=>episodes.request(db,{...jobKey,reason:"context"}));
      await controller.tick(jobKey,tickContext);
      assert.equal(captureAttempts,beforeCapture+1);assert.equal(f.requests(),beforeRequests+2);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}))).state,"cancelled");
      assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"blocked");
      assert.equal((await f.store.transaction(db=>episodes.state(db,jobKey))).kind,"source_blocked");
      await f.store.transaction(db=>f.jobs.wake(db,key.ownerId,key.jobId));
      await controller.tick(jobKey,tickContext);await controller.tick(jobKey,tickContext);
      assert.equal(captureAttempts,beforeCapture+1);assert.equal(f.requests(),beforeRequests+2);
      assert.equal((await f.store.transaction(db=>f.executions.get(db,jobKey)))?.state.kind,"released");
      return;
    }
    if(interaction==="summary_success"){
      const predecessor=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
      await f.store.transaction(db=>episodes.request(db,{...jobKey,reason:"context"}));
      selectPlainResponse();await controller.tick(jobKey,tickContext);
      assert.notEqual((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode,predecessor);
      selectPlainResponse();await controller.tick(jobKey,tickContext);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}))).state,"completed");
      assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
      const models=await f.pool.query(`SELECT m.purpose->>'kind' AS purpose,m.state->>'kind' AS state,e.watch_cycle_id,r.amount
        FROM birbcrew_ts.job_model_segments m JOIN birbcrew_ts.job_executions e ON e.job_id=m.job_id AND e.worker_id=m.worker_id
        JOIN birbcrew_ts.job_watch_budget_reservations r ON r.reservation_id=m.segment_id AND r.kind='model' WHERE e.watch_cycle_id=$1 ORDER BY m.generation`,[cycleId]);
      assert.deepEqual(models.rows.map(row=>[row.purpose,row.state]),[["episode_summary","summary_completed"],["coding","completed"]]);
      assert.ok(models.rows.every(row=>row.amount>0 && row.watch_cycle_id===cycleId));
      assert.equal(f.requests(),beforeRequests+4);
      assert.equal((await f.store.transaction(db=>f.executions.get(db,jobKey)))?.state.kind,"released");
      return;
    }
    if(interaction==="owner_batch"){
      let consumed=cycleId,latest=dispatch;
      const beforeOwner=f.requests();
      for(let index=0;index<3;index++){
        await f.store.transaction(db=>watches.cycleBoundary(db,{...key,cycleId:consumed,kind:"stop",reason:"timed_out"}));
        await controller.tick(jobKey,tickContext);
        assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:consumed}))).state,"timed_out");
        assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
        await f.pool.query("UPDATE birbcrew_ts.job_watches SET retry_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
        const fresh=await observe(5+index),next=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
        latest=fresh;
        if(index<2){assert.equal(next.kind,"cycle");if(next.kind!=="cycle")assert.fail();consumed=next.cycle.cycleId;}
        else assert.equal(next.kind,"budget_wait");
      }
      assert.equal(f.requests(),beforeOwner);
      const commandId=randomUUID(),text="Use one bounded repair batch to investigate my selected change now.";
      await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"message",text}}));
      await controller.tick(jobKey,tickContext);
      assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,key.ownerId,key.jobId,commandId))).outcome.kind,"applied");
      assert.equal(f.requests(),beforeOwner,"Owner follow-up must wait for a fresh PR read and bounded cycle");
      assert.equal((await f.store.transaction(db=>watches.admit(db,{...key,readId:latest.target.readId}))).kind,"fresh_read_required");
      await assert.rejects(f.store.transaction(db=>f.executions.acquire(db,jobKey)),/owner follow-up requires its bounded watch cycle/);
      for(const kind of ["pause","resume"] as const){
        const controlId=randomUUID();
        await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:controlId,action:{kind}}));
        await controller.tick(jobKey,tickContext);
        assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,key.ownerId,key.jobId,controlId))).outcome.kind,"applied");
        assert.equal(f.requests(),beforeOwner);
      }
      const fresh=await observe(8),owner=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
      assert.equal(owner.kind,"cycle");if(owner.kind!=="cycle")assert.fail();assert.equal(owner.cycle.causeKind,"owner_batch");
      assert.equal(owner.cycle.maxTokens,admission.cycle.maxTokens);assert.equal(owner.cycle.maxTools,admission.cycle.maxTools);
      assert.equal((await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}))).kind,"cycle");
      selectPlainResponse();await controller.tick(jobKey,tickContext);
      assert.equal(f.requests(),beforeOwner+1);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:owner.cycle.cycleId}))).state,"completed");
      assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles WHERE watch_id=$1 AND cause_kind<>'owner_batch'",[watch.watchId])).rows[0].n,3);
      const execution=await f.store.transaction(db=>f.executions.get(db,jobKey));assert.ok(execution);
      assert.deepEqual(execution.origin,{kind:"watch_repair",watchId:watch.watchId,cycleId:owner.cycle.cycleId});
      return;
    }
    const acquired=await f.store.transaction(db=>f.executions.acquireWatch(db,{ownerId:key.ownerId,jobId:key.jobId,cycleId:admission.cycle.cycleId}));
    assert.equal(acquired.kind,"acquired");if(acquired.kind!=="acquired")assert.fail();let execution=acquired.execution;
    assert.deepEqual(execution.origin,{kind:"watch_repair",watchId:watch.watchId,cycleId:admission.cycle.cycleId});
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_executions SET watch_cycle_id=NULL WHERE worker_id=$1",[execution.workerId]),/immutable watch execution origin/);
    let active={ownerId:key.ownerId,jobId:key.jobId,generation:execution.generation,workerId:execution.workerId};
    async function releaseWatchedExecution(){
      const termination={...f.proof,workerId:execution.workerId};
      await f.store.transaction(db=>f.executions.prepareRelease(db,{...active,termination}));
      await f.store.transaction(db=>f.executions.release(db,{...active,termination,installationId:identity.installationId,
        effects:controlledCleanup({installationId:identity.installationId,jobId:key.jobId,generation:execution.generation,adoptionId:execution.adoptionId})}));
    }
    async function nextWatchedExecution(nextCycleId=cycleId){
      await releaseWatchedExecution();
      const next=await f.store.transaction(db=>f.executions.acquireWatch(db,{ownerId:key.ownerId,jobId:key.jobId,cycleId:nextCycleId}));
      assert.equal(next.kind,"acquired");if(next.kind!=="acquired")assert.fail();execution=next.execution;
      active={ownerId:key.ownerId,jobId:key.jobId,generation:execution.generation,workerId:execution.workerId};
    }
    if(interaction==="recovery" || interaction==="recovery_source" || interaction==="recovery_empty"){
      const command="set -eu; printf 'Recovered owned edit\\n' > tracked.txt; printf 'owned command completed\\n'";
      const workspace=watchWorkspaceFixture({f,installationId:identity.installationId,root:repair.root,command,loseReply:true});watchedWorkspace=workspace;
      await workspace.adopt(execution);
      const request=workspaceToolRequests.command.parse({kind:"command",cwd:".",command,purpose:"test",timeoutMs:5000});
      repair.propose([{id:"recovery-workspace-command",request},{id:"superseded-recovery-command",request}]);
      const proposed=await advanceNativeFixture({f,scope:active});assert.equal(proposed.next.kind,"proposed");
      const operation=await workspace.relay.advance({...jobKey,generation:execution.generation,episodeId:proposed.episodeId,nativeCallId:"recovery-workspace-command",request});
      assert.equal(operation.state.kind,"uncertain");assert.equal(workspace.dispatches,1);
      assert.equal(await readFile(join(repair.root,"workspace/tracked.txt"),"utf8"),"Recovered owned edit\n");
      const beforeRecovery=f.requests();
      for(let tick=0;tick<5;tick++){
        await controller.tick(jobKey,tickContext);
        const cycle=await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}));if(cycle.state==="recovery_required")break;
      }
      assert.equal(f.requests(),beforeRecovery);assert.equal(workspace.dispatches,1);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}))).state,"recovery_required");
      assert.ok((await f.pool.query("SELECT resolution FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1",[watch.watchId])).rows.every(row=>row.resolution==="recovery_required"));
      const spent=(await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}))).reservedTokens;
      await f.pool.query("UPDATE birbcrew_ts.job_watches SET budget_reset_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
      const unknownRead=await observe(5);
      assert.equal((await f.store.transaction(db=>watches.admit(db,{...key,readId:unknownRead.target.readId}))).kind,"held");
      assert.equal(f.requests(),beforeRecovery);assert.equal(workspace.dispatches,1);
      let owner=f.actor;
      workspace.exposeCompletion();
      if(interaction==="recovery_source"){
        const attempt=await workspace.runtime.status(runtimeTarget.strip().parse(operation));
        const restore=await controlledRestore(t,f.pool);await restore.accept();const installed=await restore.historyBinding();
        await restore.recovery.bindRestoredHistory(installed,async()=>installed.observations);
        const source=restoredHistorySource.strip().parse(installed.binding.imported);
        selectedHistory={async operation(target){
          if(target.input.operationId!==operation.operationId)return {kind:"current"};
          return restoredOperationObservation.parse({kind:"restored",source,observation:{backend:"runtime",attempt}});
        }};
        const draft=githubCompactPullFor(collection.feeds.pull),repoFacts={...repo,html_url:`https://github.com/${name}`,default_branch:binding.base};
        const marker={jobId:key.jobId,operationId:watch.registration.publication.producer.operationId};
        const inspect=async()=>({repository:repoFacts,principal:{id:1,login:"agent"},
          branches:[{ref:`refs/heads/${binding.head}`,object:{type:"commit",sha:head}}],
          pulls:[{pull:draft,marker,mentionsOwnership:true,replies:[]}]});
        const plan=[{repository:binding.repository,repositoryId:repo.id,principalId:1,jobs:[{jobId:key.jobId,branch:binding.head,commit:head,
          pulls:[{id:draft.id,number:draft.number,operationId:marker.operationId,contentDigest:canonicalDigest(draft)}]}]}];
        assert.equal((await restore.recovery.inventoryRestoredGitHub(plan,inspect)).status,"recorded");
        await restore.recovery.resume(restore.hooks,restore.manifest,inspect);
        owner=await enrolled(f.auth,key.ownerId);
      }
      await controller.tick(jobKey,tickContext);
      const {rows:[row]}=await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL",[key.jobId]);
      const card=recoveryCardSchema.parse(codingJson.read(row?.body));assert.ok(card.terminationProven);assert.ok(card.dispositions.includes("adopt_verified_result"));
      const commandId=randomUUID();
      await f.auth.within(owner.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"resolveRecovery",disposition:"adopt_verified_result",
        cardId:card.cardId,version:card.version,operationId:card.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision,acknowledgePossibleDuplication:false}}));
      await controller.tick(jobKey,tickContext);
      assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,key.ownerId,key.jobId,commandId))).outcome.kind,"applied");
      assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
      assert.equal(f.requests(),beforeRecovery);assert.equal(workspace.dispatches,1);
      const {rows:[sibling]}=await f.pool.query("SELECT state,delivered_at FROM birbcrew_ts.job_operations WHERE job_id=$1 AND native_call_id='superseded-recovery-command'",[key.jobId]);
      assert.equal(sibling?.state.kind,"cancelled");assert.equal(sibling?.state.reason,"owner_recovery");assert.ok(sibling?.delivered_at);
      const after=await f.store.transaction(db=>watches.get(db,key));assert.equal(after.activeCycleId,null);
      if(interaction==="recovery_empty"){
        assert.equal(after.retryDueAt,null);
        const {rows:[resolved]}=await f.pool.query("SELECT recovered_result_operation_id FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=$1",[cycleId]);
        assert.equal(resolved.recovered_result_operation_id,operation.operationId);
        await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET recovered_result_operation_id=NULL,recovered_at=NULL WHERE cycle_id=$1",[cycleId]),
          /immutable recovered repair result/);
        assert.equal((await f.store.transaction(db=>watches.settleRecovered(db,key))).kind,"absent");
        assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1",[watch.watchId])).rows[0].n,0);
        await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeRecovery);assert.equal(workspace.dispatches,1);
        return;
      }
      assert.ok(after.retryDueAt);
      assert.ok((await f.pool.query("SELECT resolution,active_cycle_id FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1",[watch.watchId])).rows
        .every(finding=>finding.resolution==="pending" && finding.active_cycle_id===null));
      if(interaction==="recovery_source"){
        const {rows:[settled]}=await f.pool.query(`SELECT birbcrew_ts.job_result_settled(op) AS settled,
          birbcrew_ts.job_result_acknowledged(op.runtime_result_receipt,op.effect_result_receipt) AS physically_acknowledged,
          cycle.recovered_result_operation_id FROM birbcrew_ts.job_operations op JOIN birbcrew_ts.job_watch_cycles cycle
            ON cycle.cycle_id=op.watch_cycle_id WHERE op.operation_id=$1`,[operation.operationId]);
        assert.deepEqual(settled,{settled:true,physically_acknowledged:false,recovered_result_operation_id:operation.operationId});
        return;
      }
      await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeRecovery);
      assert.equal((await f.store.transaction(db=>watches.get(db,key))).retryDueAt,after.retryDueAt);
      async function control(kind:"pause"|"resume"){
        const commandId=randomUUID();
        await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind}}));
        await controller.tick(jobKey,tickContext);
        assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,key.ownerId,key.jobId,commandId))).outcome.kind,"applied");
        assert.equal(f.requests(),beforeRecovery);
      }
      await control("pause");
      await f.pool.query("UPDATE birbcrew_ts.job_watches SET retry_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
      const fresh=await observe(6);
      assert.equal((await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}))).kind,"held");
      await control("resume");
      const retry=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
      assert.equal(retry.kind,"cycle");if(retry.kind!=="cycle")assert.fail();assert.notEqual(retry.cycle.cycleId,cycleId);
      assert.equal(retry.cycle.causeKind,"retry");assert.equal(retry.cycle.reservedTokens,0);
      assert.equal((await f.store.transaction(db=>watches.beginCycle(db,jobKey))).kind,"cycle");
      const history=await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}));assert.equal(history.state,"recovery_required");assert.equal(history.reservedTokens,spent);
      assert.equal(f.requests(),beforeRecovery);assert.equal(workspace.dispatches,1);
      return;
    }
    if(interaction==="repair"){
      let repairCycleId=cycleId,readSequence=4,retainedRepairFacts="";
      const command="set -eu; cat tracked.txt; printf 'Repaired selected source\\n' > tracked.txt; test \"$(cat tracked.txt)\" = 'Repaired selected source'; printf 'repair workspace check passed\\n'";
      const workspace=watchWorkspaceFixture({f,installationId:identity.installationId,root:repair.root,command});
      async function prepareRepairScope(){
        await workspace.adopt(execution);
        await f.store.transaction(db=>f.executions.recordBrokerWorkspace(db,{...active,installationId:identity.installationId,preparation:{
          version:1,jobId:key.jobId,generation:execution.generation,adoptionId:execution.adoptionId,identity,
          workspaceLeaseDigest:repair.workspaceLeaseDigest,preparedAt:new Date().toISOString()}}));
      }
      await workspace.adopt(execution);
      const request=workspaceToolRequests.command.parse({kind:"command",cwd:".",command,purpose:"test",timeoutMs:5000});
      repair.propose([{id:"repair-workspace-command",request}]);
      const {next,episodeId}=await advanceNativeFixture({f,scope:active});assert.equal(next.kind,"proposed");
      const call={...jobKey,generation:execution.generation,episodeId,nativeCallId:"repair-workspace-command",request};
      const operation=await workspace.relay.advance(call);assert.equal(operation.state.kind,"completed");
      await f.store.transaction(db=>deliverCodingResult(db,{...jobKey,generation:execution.generation,operationId:operation.operationId,attemptId:operation.attemptId}));
      await workspace.relay.releaseResult({...jobKey,generation:execution.generation,operationId:operation.operationId});
      assert.equal((await workspace.relay.advance(call)).operationId,operation.operationId);assert.equal(workspace.dispatches,1);
      assert.equal(await readFile(join(repair.root,"workspace/tracked.txt"),"utf8"),"Repaired selected source\n");
      await nextWatchedExecution();
      await prepareRepairScope();
      const source=await f.store.transaction(db=>prepareCandidateSource(db,{...jobKey,generation:execution.generation}));
      repair.propose([{id:"repair-freeze",request:publicationToolRequests.freeze_candidate.parse({kind:"freeze_candidate",newPaths:[]})}]);
      const candidate=await qualifyNativeFreeze({f,scope:active,source,manifest:repair.manifest,root:repair.root,
        epoch:{installationId:identity.installationId,instanceId:identity.instanceId},preparationOverflow:false,mode:"repair"});
      assert.ok(candidate);assert.notEqual(candidate.treeDigest,repair.manifest.treeDigest);
      const candidateId=candidate.candidateId;
      assert.equal(await readFile(join(repair.root,"workspace/tracked.txt"),"utf8"),"Repaired selected source\n");
      await nextWatchedExecution(repairCycleId);await prepareRepairScope();
      async function syncRepairScope(){
        const current=await f.store.transaction(db=>f.executions.get(db,jobKey));assert.ok(current);
        assert.equal(current.origin.kind,"watch_repair");if(current.origin.kind!=="watch_repair")assert.fail();
        assert.equal(current.origin.cycleId,repairCycleId);execution=current;
        active={...jobKey,generation:current.generation,workerId:current.workerId};
      }
      async function withinRepairAllowance<T>(action:()=>Promise<T>):Promise<T>{
        for(let attempt=0;attempt<6;attempt++){
          try{const result=await action();await syncRepairScope();return result;}
          catch(error){
            if(!(error instanceof WatchModelRefused) || error.refusal.reason!=="token_limit")throw error;
            await syncRepairScope();
            await releaseWatchedExecution();await controller.tick(jobKey,tickContext);
            assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:repairCycleId}))).state,"token_limit");
            await f.pool.query("UPDATE birbcrew_ts.job_watches SET retry_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
            let fresh=await observe(++readSequence),admitted=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
            if(admitted.kind==="budget_wait"){
              const beforeWait=f.requests();await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeWait);
              await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '25 hours' WHERE finished_at IS NOT NULL");
              await f.pool.query("UPDATE birbcrew_ts.job_watches SET budget_reset_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
              fresh=await observe(++readSequence);admitted=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
            }
            assert.equal(admitted.kind,"cycle");if(admitted.kind!=="cycle")assert.fail();repairCycleId=admitted.cycle.cycleId;
            const predecessor=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
            selectPlainResponse(`Retain the original acme/widget repair goal and pending review finding. The workspace edit and immutable candidate ${candidateId} are confirmed. ${retainedRepairFacts} Preserve these exact operation outcomes for qualification and publication.`);
            await controller.tick(jobKey,tickContext);
            assert.notEqual((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode,predecessor);
            assert.equal(await readFile(join(repair.root,"workspace/tracked.txt"),"utf8"),"Repaired selected source\n");
            assert.equal((await f.store.transaction(db=>watches.beginCycle(db,jobKey))).kind,"cycle");
            const acquired=await f.store.transaction(db=>f.executions.acquireWatch(db,{...jobKey,cycleId:repairCycleId}));
            assert.equal(acquired.kind,"acquired");if(acquired.kind!=="acquired")assert.fail();execution=acquired.execution;
            active={...jobKey,generation:execution.generation,workerId:execution.workerId};await prepareRepairScope();
          }
        }
        assert.fail("Owned repair did not progress within its bounded retries");
      }
      const qualificationCommand="set -eu; test \"$(cat tracked.txt)\" = 'Repaired selected source'; printf 'checked frozen repair\\n'";
      const checked=await withinRepairAllowance(async()=>{
        repair.propose([{id:"repair-qualify",request:publicationToolRequests.qualify_candidate.parse({kind:"qualify_candidate",candidateId:candidate.candidateId,
          check:{kind:"run",name:"Repaired source check",command:qualificationCommand,cwd:".",timeoutMs:5000}})}]);
        return qualifyWatchedCandidate({f,scope:active,root:repair.root,command:qualificationCommand,claim:value=>starts.claim(value)});
      });
      assert.deepEqual(checked.reports.map(report=>report.status),["passed"]);
      const reportIds=checked.reports.map(report=>report.reportId);
      retainedRepairFacts=`Passed candidate qualification reports: ${reportIds.join(", ")}.`;
      const manifest=candidateManifest.parse(JSON.parse(await readFile(join(repair.root,"candidates",candidateId+".json"),"utf8")));
      const committed=await withinRepairAllowance(async()=>{
        repair.propose([{id:"repair-commit",request:publicationToolRequests.commit_candidate.parse({kind:"commit_candidate",candidateId,reportIds,message:"Fix the admitted PR review finding"})}]);
        return qualifyNativeCommit({f,scope:active,epoch:{installationId:identity.installationId,instanceId:identity.instanceId},candidateId,reportIds,manifest,mode:"repair"});
      });
      assert.equal(committed.source.treeDigest,candidate.treeDigest);
      retainedRepairFacts+=` Local qualified commit ID: ${committed.operationId}.`;
      const {rows:findings}=await f.pool.query<{key_digest:string}>("SELECT key_digest FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1 AND feed='review' AND resolution='pending' ORDER BY external_id",[watch.watchId]);
      assert.equal(findings.length,2);
      const resolution=watchResolutionRequest.parse({kind:"record_feedback_resolution",publication:{kind:"commit",commitId:committed.operationId,findings:[
        {keyDigest:findings[0].key_digest,explanation:"The selected qualified commit repairs this finding.",paths:["tracked.txt"]},
        {keyDigest:findings[1].key_digest,explanation:"This unchanged path cannot prove the other finding was fixed.",paths:["new.txt"]},
      ]}});
      async function freshPublicationRead(operation:Awaited<ReturnType<JobOperations["get"]>>){
        const state=await f.store.transaction(db=>watches.get(db,key));assert.ok(state.activeReadId);
        const read=await f.store.transaction(db=>watches.read(db,{...key,readId:state.activeReadId}));assert.equal(read.purpose,"publication");
        assert.equal((await f.pool.query("SELECT publication_operation_id FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[read.readId])).rows[0].publication_operation_id,operation.operationId);
        const claim=brokerWatchClaim.parse({version:1,target:{...key,readId:read.readId,sequence:read.sequence,requestDigest:read.requestDigest,
          registrationDigest:canonicalDigest(watch.registration)},identity,slot:0,epoch:++readSequence,nonce:randomBytes(32).toString("hex"),handleDigest:randomBytes(32).toString("hex")});
        assert.equal((await starts.claimWatchRead(claim)).kind,"claimed");
        await f.store.transaction(db=>watches.recordRead(db,{...key,readId:read.readId,collection}));
        const inspected=await starts.inspectWatchRead({target:claim.target,identity}),certificateDigest="d".repeat(64);
        await starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:inspected.observationDigest});
        await f.store.transaction(db=>watches.acknowledgeRetirement(db,{target:claim.target,certificateDigest}));
      }
      const pushed=await withinRepairAllowance(async()=>{
        repair.propose([{id:"repair-push",request:publicationToolRequests.push_commit.parse({kind:"push_commit",commitId:committed.operationId})},
          {id:"repair-resolve",request:resolution}]);
        return qualifyNativePush({f,scope:active,epoch:{installationId:identity.installationId,instanceId:identity.instanceId},
          baseManifest:repair.manifest,targetManifest:committed.source,approval:"none",test:t,prewriteRefusal:false,
          repair:{freshRead:freshPublicationRead,resolutionCallId:"repair-resolve"}});
      });
      assert.equal(pushed.published,true);if(!pushed.published)assert.fail();
      const currentEpisode=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
      const resolver=new JobWatchResolutions(),record={...jobKey,generation:execution.generation,episodeId:currentEpisode,nativeCallId:"repair-resolve",action:"record"};
      await f.store.transaction(db=>resolver.record(db,record));
      const {rows:resolved}=await f.pool.query("SELECT resolution,evidence FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1 AND feed='review' ORDER BY external_id",[watch.watchId]);
      assert.deepEqual(resolved.map(finding=>finding.resolution),["addressed","pending"]);
      assert.equal(resolved[0].evidence.publicationOperationId,pushed.operationId);
      const {rows:[retained]}=await f.pool.query("SELECT source FROM birbcrew_ts.job_watch_resolution_sources WHERE operation_id=$1",[pushed.operationId]);
      assert.deepEqual(retained.source.changedPaths,["tracked.txt"]);
      const tools=(await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:repairCycleId}))).reservedTools;
      await f.store.transaction(db=>resolver.record(db,record));
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:repairCycleId}))).reservedTools,tools);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE watch_cycle_id IS NOT NULL AND kind='push_commit' AND state->>'kind'='completed'")).rows[0].n,1);
      await releaseWatchedExecution();
      const beforePark=f.requests();await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforePark);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:repairCycleId}))).state,"completed");
      assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
      // A poll can observe our confirmed push before a later explicit claim.
      // The identical review survives that head change; new or edited feedback must
      // not inherit evidence from a commit prepared before it was observed.
      collection.feeds.pull.head.sha=committed.source.commit.hex;
      collection.feeds.reviews[0].body="An edited request after the repair was published.";
      collection.feeds.reviews.push({...collection.feeds.reviews[0],id:12,body:"A new request after the repair was published.",
        html_url:`https://github.com/${name}/pull/${registered.number}#pullrequestreview-12`});
      await observe(++readSequence);
      await f.pool.query("UPDATE birbcrew_ts.job_watches SET coalesce_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
      let fresh=await observe(++readSequence),readmitted=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
      if(readmitted.kind==="budget_wait"){
        await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '25 hours' WHERE finished_at IS NOT NULL");
        await f.pool.query("UPDATE birbcrew_ts.job_watches SET budget_reset_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
        fresh=await observe(++readSequence);readmitted=await f.store.transaction(db=>watches.admit(db,{...key,readId:fresh.target.readId}));
      }
      assert.equal(readmitted.kind,"cycle");if(readmitted.kind!=="cycle")assert.fail();repairCycleId=readmitted.cycle.cycleId;
      assert.equal((await f.store.transaction(db=>watches.beginCycle(db,jobKey))).kind,"cycle");
      const followup=await f.store.transaction(db=>f.executions.acquireWatch(db,{...jobKey,cycleId:repairCycleId}));
      assert.equal(followup.kind,"acquired");if(followup.kind!=="acquired")assert.fail();execution=followup.execution;
      active={...jobKey,generation:execution.generation,workerId:execution.workerId};await prepareRepairScope();
      const {rows:currentFindings}=await f.pool.query<{key_digest:string}>(`SELECT key_digest FROM birbcrew_ts.job_watch_findings
        WHERE watch_id=$1 AND head_sha=$2 AND feed='review' AND resolution='pending' ORDER BY external_id`,[watch.watchId,committed.source.commit.hex]);
      assert.equal(currentFindings.length,3);
      const currentClaim=watchResolutionRequest.parse({kind:"record_feedback_resolution",publication:{kind:"commit",commitId:committed.operationId,
        findings:currentFindings.map(finding=>({keyDigest:finding.key_digest,paths:["tracked.txt"],explanation:"Explicitly compare this finding with the retained qualified repair."}))}});
      await withinRepairAllowance(async()=>{
        repair.propose([{id:"repair-resolve-current-head",request:currentClaim}]);
        const proposed=await advanceNativeFixture({f,scope:active});assert.equal(proposed.next.kind,"proposed");
        return f.store.transaction(db=>resolver.record(db,{...jobKey,generation:execution.generation,episodeId:proposed.episodeId,nativeCallId:"repair-resolve-current-head",action:"record"}));
      });
      const {rows:afterHead}=await f.pool.query(`SELECT resolution,evidence FROM birbcrew_ts.job_watch_findings
        WHERE watch_id=$1 AND head_sha=$2 AND feed='review' ORDER BY external_id`,[watch.watchId,committed.source.commit.hex]);
      assert.deepEqual(afterHead.map(finding=>finding.resolution),["pending","addressed","pending"]);
      assert.equal(afterHead[1].evidence.publicationOperationId,pushed.operationId);
      await releaseWatchedExecution();
      await controller.tick(jobKey,tickContext);
      const beforeIdle=f.requests();
      const cycles=async()=>(await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles WHERE watch_id=$1",[watch.watchId])).rows[0].n;
      const beforeCycles=await cycles();
      const unchanged=await observe(++readSequence);
      assert.ok((await f.store.transaction(db=>watches.get(db,key))).unchangedCount>0);
      await controller.tick(jobKey,tickContext);
      assert.equal(f.requests(),beforeIdle);
      assert.equal(await cycles(),beforeCycles);
      collection.feeds.pull.state="closed";
      collection.feeds.pull.merged_at="2026-12-06T00:05:00Z";
      await observe(++readSequence);
      const ended=await f.store.transaction(db=>watches.schedule(db,key));
      assert.equal(ended.terminal,true);
      assert.equal(ended.watch.lifecycle,"merged");
      assert.equal((await f.store.transaction(db=>watches.admit(db,{...key,readId:unchanged.target.readId}))).kind,"held");
      assert.equal((await controller.tick(jobKey,tickContext)).kind,"terminal");
      assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"merged");
      assert.equal(f.requests(),beforeIdle);
      assert.equal(await cycles(),beforeCycles);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE watch_cycle_id IS NOT NULL AND kind='push_commit' AND state->>'kind'='completed'")).rows[0].n,1);
      return;
    }
    // Logical accounting probes use the unused cycle and roll back together.
    // They cannot consume the subsequent real Native repair's allowance.
    const accountingRolledBack=new Error("model accounting probe rolled back");
    await assert.rejects(f.store.transaction(async db=>{
      const before=await watches.cycle(db,{...key,cycleId}),segmentId=randomUUID();
      const limits={contextWindow:1000000,maxTokens:1};
      const rendered=codingInputBudget({messages:[{role:"user",content:"r".repeat(100)}]},limits).budget;
      const payload=codingInputBudget({messages:[{role:"user",content:"p".repeat(500)}]},limits,"payload").budget;
      await watches.requireModelInput(db,{...active,segmentId,budget:rendered});
      await watches.requireModelInput(db,{...active,segmentId,budget:payload});
      await watches.requireModelInput(db,{...active,segmentId,budget:payload});
      assert.equal((await watches.cycle(db,{...key,cycleId})).reservedTokens,
        before.reservedTokens+payload.inputBytes+payload.framingTokens+payload.responseTokens);
      const nextSegment=randomUUID(),oversized=codingInputBudget({messages:[{role:"user",content:"x".repeat(100000)}]},limits,"payload").budget;
      await watches.requireModelInput(db,{...active,segmentId:nextSegment,budget:rendered});
      await assert.rejects(watches.requireModelInput(db,{...active,segmentId:nextSegment,budget:oversized}),
        error=>error instanceof WatchModelRefused && error.refusal.reason==="token_limit");
      throw accountingRolledBack;
    }),error=>error===accountingRolledBack);

    // Native proposals and gh HTTP requests are real; these intermediate scope
    // handles and Root read certificates remain controlled SQL inputs.
    const publicationRead=await runWatched({kind:"read_publication_state"},execution);
    assert.equal(publicationRead.state.kind,"completed");
    await nextWatchedExecution();
    const reply=await runWatched({kind:"reply_to_pr",observationId:publicationRead.operationId,body:"Owned bounded repair reply"},execution);
    assert.equal(reply.state.kind,"reserved");
    assert.equal((await f.pool.query("SELECT physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1",[reply.operationId])).rows[0].physical_start_nonce,null);
    const failedPublicationRead=await reserve(5);
    assert.equal((await starts.claimWatchRead(failedPublicationRead)).kind,"claimed");
    await f.store.transaction(db=>watches.recordReadFailure(db,{...key,readId:failedPublicationRead.target.readId,reason:"rate_limited",retryAfterMs:60000}));
    const failedInspection=await starts.inspectWatchRead({target:failedPublicationRead.target,identity});
    await starts.retireWatchRead({claim:failedPublicationRead,certificateDigest:"d".repeat(64),acknowledgmentDigest:failedInspection.observationDigest});
    await f.store.transaction(db=>watches.acknowledgeRetirement(db,{target:failedPublicationRead.target,certificateDigest:"d".repeat(64)}));
    const backedOff=await f.store.transaction(db=>watches.get(db,key));
    assert.equal((await continueWatched(reply)).state.kind,"reserved");
    assert.equal((await f.store.transaction(db=>watches.get(db,key))).readSequence,backedOff.readSequence);
    await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
    assert.equal((await continueWatched(reply)).state.kind,"reserved");
    const publicationTarget=await observe(6);
    assert.equal((await f.pool.query("SELECT publication_operation_id FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[publicationTarget.target.readId])).rows[0].publication_operation_id,reply.operationId);
    assert.equal((await continueWatched(reply)).state.kind,"completed");
    await nextWatchedExecution();
    if(interaction==="resolution"){
      const termination={...f.proof,workerId:execution.workerId};
      await f.store.transaction(db=>f.executions.prepareRelease(db,{...active,termination}));
      await f.store.transaction(db=>f.executions.release(db,{...active,termination,installationId:identity.installationId,
        effects:controlledCleanup({installationId:identity.installationId,jobId:key.jobId,generation:execution.generation,adoptionId:execution.adoptionId})}));
      await f.store.transaction(async db=>{
        await watches.finish(db,{...key,cycleId,completion:{outcome:"completed"}});
        const job=await f.jobs.get(db,key.ownerId,key.jobId);
        await f.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,execution:{kind:"idle"},work:"watching_pr"});
      });
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1 AND resolution='pending'",[watch.watchId])).rows[0].n,2);
      await f.pool.query("UPDATE birbcrew_ts.job_watches SET retry_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
      const read=await observe(7),next=await f.store.transaction(db=>watches.admit(db,{...key,readId:read.target.readId}));
      assert.equal(next.kind,"cycle");if(next.kind!=="cycle")assert.fail();
      const {rows:findings}=await f.pool.query<{key_digest:string;external_id:number}>("SELECT key_digest,external_id FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1 ORDER BY external_id",[watch.watchId]);
      assert.equal(findings.length,2);
      selectInteractionResponse({kind:"resolution",publication:{kind:"reply",replyOperationId:reply.operationId,
        findings:[{keyDigest:findings[0].key_digest,explanation:"The acknowledged reply explains this review finding."}]}});
      assert.equal((await f.store.transaction(db=>watches.beginCycle(db,jobKey))).kind,"cycle");
      const claimed=await f.store.transaction(db=>f.executions.acquireWatch(db,{...jobKey,cycleId:next.cycle.cycleId}));
      assert.equal(claimed.kind,"acquired");if(claimed.kind!=="acquired")assert.fail();
      const claimedScope={...jobKey,generation:claimed.execution.generation,workerId:claimed.execution.workerId};
      const episodeId=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
      const beforeRecord=f.requests();
      await withControlledJobModelWorker({jobId:key.jobId,directory:join(controllerDirectory,key.jobId),helper:resolve(".proof/bin/job-worker-lock"),installationId:identity.installationId},f.store,async worker=>{
        const model=await worker.advance({...claimedScope,episodeId},{profile:f.profile,signal:AbortSignal.timeout(30000)});
        assert.equal(model.state.kind,"completed");
      });
      assert.equal(f.requests(),beforeRecord+1);
      const resolver=new JobWatchResolutions(),record={...jobKey,generation:claimedScope.generation,episodeId,nativeCallId:"watch-owner-interaction",action:"record"};
      const rollback=new Error("resolution negative probe rolled back");
      for(const condition of ["wrong_cycle","ci","ended","cancel","limit","newer_finding","stop","recovery"] as const){
        await assert.rejects(f.store.transaction(async db=>{
          if(condition==="wrong_cycle")await db.query("UPDATE birbcrew_ts.job_watch_findings SET active_cycle_id=NULL WHERE watch_id=$1",[watch.watchId]);
          if(condition==="ci")await db.query("UPDATE birbcrew_ts.job_watch_findings SET classification='failed_ci' WHERE watch_id=$1",[watch.watchId]);
          if(condition==="ended")await watches.cycleBoundary(db,{...key,cycleId:next.cycle.cycleId,kind:"stop",reason:"cancelled"});
          if(condition==="limit"){
            const cycle=await watches.cycle(db,{...key,cycleId:next.cycle.cycleId});
            assert.equal((await watches.reserveBudget(db,{...key,cycleId:cycle.cycleId,reservationId:randomUUID(),kind:"tool",amount:cycle.maxTools})).kind,"reserved");
          }
          if(condition==="newer_finding")await db.query("UPDATE birbcrew_ts.job_watch_findings SET first_seen_at=clock_timestamp()+interval '1 minute' WHERE watch_id=$1",[watch.watchId]);
          if(condition==="stop" || condition==="recovery"){
            const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1",[episodeId]);
            const closed=await closeOwnerInteractions(db,jobKey,parseCodingCheckpoint(codingJson.read(episode.checkpoint)),condition);
            const slot=closed?.pending?.slots[0];assert.equal(slot?.kind,"settled");if(slot?.kind!=="settled")assert.fail();assert.equal(slot.result.isError,true);
          }else{
            const result=await resolver.record(db,{...record,action:condition==="cancel"?"cancel":"record"});
            const slot=result.pending?.slots[0];assert.equal(slot?.kind,"settled");if(slot?.kind!=="settled")assert.fail();
            assert.equal(slot.result.isError,condition!=="newer_finding");
          }
          assert.equal((await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE resolution<>'pending'")).rows[0].n,0);
          assert.equal((await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE native_call_id='watch-owner-interaction'")).rows[0].n,0);
          throw rollback;
        }),error=>error===rollback);
      }
      await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeRecord+1);
      const {rows:resolved}=await f.pool.query("SELECT resolution,evidence FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1 AND feed='review' ORDER BY external_id",[watch.watchId]);
      assert.deepEqual(resolved.map(finding=>finding.resolution),["addressed","pending"]);
      assert.equal(resolved[0].evidence.publicationOperationId,reply.operationId);
      const {rows:requests}=await f.pool.query("SELECT * FROM birbcrew_ts.job_watch_resolution_requests WHERE watch_id=$1",[watch.watchId]);
      assert.equal(requests.length,1);assert.equal(requests[0].outcome.kind,"recorded");assert.equal(requests[0].cycle_id,next.cycle.cycleId);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:next.cycle.cycleId}))).reservedTools,1);
      const current=await f.store.transaction(db=>f.executions.get(db,jobKey));assert.ok(current);
      assert.equal(current.state.kind,"released");
      const replay={...jobKey,generation:current.generation,episodeId:requests[0].episode_id,nativeCallId:requests[0].native_call_id,action:"record"};
      await f.store.transaction(db=>resolver.record(db,replay));await f.store.transaction(db=>resolver.finalize(db,{...key,cycleId:next.cycle.cycleId}));
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:next.cycle.cycleId}))).reservedTools,1);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_resolution_requests")).rows[0].n,1);
      for(const sql of ["UPDATE birbcrew_ts.job_watch_resolution_requests SET outcome='{\"kind\":\"rejected\"}'","DELETE FROM birbcrew_ts.job_watch_resolution_requests","TRUNCATE birbcrew_ts.job_watch_resolution_requests"])
        await assert.rejects(f.pool.query(sql),{code:"23514"});
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE native_call_id='watch-owner-interaction'")).rows[0].n,0);
      return;
    }
    await assert.rejects(f.store.transaction(async db=>{
      const termination={...f.proof,workerId:execution.workerId};
      await f.executions.prepareRelease(db,{...active,termination});
      await f.executions.release(db,{...active,termination,installationId:identity.installationId,
        effects:controlledCleanup({installationId:identity.installationId,jobId:key.jobId,generation:execution.generation,adoptionId:execution.adoptionId})});
      await watches.finish(db,{...key,cycleId,completion:{outcome:"completed"}});
      const ordinary=await f.executions.acquire(db,jobKey);assert.equal(ordinary.kind,"acquired");if(ordinary.kind!=="acquired")assert.fail();
      const current=await f.jobs.get(db,key.ownerId,key.jobId);
      await f.models.reserve(db,{...jobKey,generation:ordinary.execution.generation,workerId:ordinary.execution.workerId,episodeId:current.activeEpisode});
    }),error=>error instanceof Error && "code" in error && error.code==="operation_conflict");
    const priorCycle=await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}));

    // Controlled logical tool input exercises the actual SQL first-start gate.
    // Every probe, including its logical reservation, rolls back; no effect
    // is dispatched and no fabricated Native call survives into rollover.
    const operations=new JobOperations(),job=await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId));
    const toolInput={ownerId:key.ownerId,jobId:key.jobId,generation:execution.generation,episodeId:job.activeEpisode,
      nativeCallId:"controlled-watch-tool",kind:"command",input:{command:"true",cwd:".",purpose:"Controlled SQL admission probe"},firstStart:"sql_nonce_v1"};
    const prepareTool=async(db:PoolClient)=>{
      const tool=await operations.reserve(db,toolInput);
      const target={ownerId:key.ownerId,jobId:key.jobId,generation:execution.generation,operationId:tool.operationId,attemptId:tool.attemptId};
      const request=physicalStartRequest.parse({...target,backend:tool.backend,inputDigest:tool.inputDigest,preparedDigest:tool.preparedDigest,
        installationId:identity.installationId,instanceId:identity.instanceId,nonce:randomBytes(32).toString("hex")});
      return {tool,target,request};
    };
    const rolledBack=new Error("controlled claim rolled back");
    await assert.rejects(f.store.transaction(async db=>{
      const {tool,target,request}=await prepareTool(db);
      assert.equal((await operations.reserve(db,toolInput)).operationId,tool.operationId);
      assert.equal((await watches.cycle(db,{...key,cycleId:admission.cycle.cycleId})).reservedTools,priorCycle.reservedTools+1);
      assert.equal((await db.query("SELECT watch_cycle_id FROM birbcrew_ts.job_operations WHERE operation_id=$1",[tool.operationId])).rows[0].watch_cycle_id,admission.cycle.cycleId);
      assert.equal((await operations.claimStart(db,{...target,firstStart:"sql_nonce_v1"})).kind,"start");
      const {rows:[row]}=await db.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2) AS decision",[JSON.stringify(request),physicalStartCatalogDigest]);
      assert.equal(row.decision.kind,"claimed");throw rolledBack;
    }),error=>error===rolledBack);
    await assert.rejects(f.store.transaction(async db=>{
      const {tool}=await prepareTool(db);
      await db.query("UPDATE birbcrew_ts.job_operations SET watch_cycle_id=NULL WHERE operation_id=$1",[tool.operationId]);
    }),/immutable repair operation origin/);
    await assert.rejects(f.auth.within(f.actor.header,async(db,actor)=>{
      const {target,request}=await prepareTool(db);
      await operations.claimStart(db,{...target,firstStart:"sql_nonce_v1"});
      const commandId=randomUUID();
      await f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"message",text:"Owner input must fence this stale repair."}});
      // Fault injection: a consumer prematurely drained this authentic owner
      // receipt. Root must still refuse the old repair's first physical start.
      const state=await f.jobs.get(db,key.ownerId,key.jobId);
      await db.query("UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}',$3::jsonb) WHERE owner_id=$1 AND command_id=$2",
        [key.ownerId,commandId,JSON.stringify({kind:"applied",eventSequence:state.latestEventSequence})]);
      await db.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2)",[JSON.stringify(request),physicalStartCatalogDigest]);
    }),/repair cannot cross newer owner input/);
    await assert.rejects(f.store.transaction(async db=>{
      const {target}=await prepareTool(db);
      await db.query("UPDATE birbcrew_ts.job_watch_cycles SET deadline=clock_timestamp()-interval '1 second' WHERE cycle_id=$1",[admission.cycle.cycleId]);
      assert.deepEqual(await watches.executionBoundary(db,{...active,kind:"inspect"}),{kind:"stopping",cycleId,reason:"timed_out"});
      const decision=await operations.claimStart(db,{...target,firstStart:"sql_nonce_v1"});
      assert.equal(decision.kind,"settled");assert.deepEqual(decision.operation.state,{kind:"cancelled",reason:"repair_limit"});
      assert.equal((await watches.cycle(db,{...key,cycleId:admission.cycle.cycleId})).stopReason,"timed_out");
      throw rolledBack;
    }),error=>error===rolledBack);
    await assert.rejects(f.store.transaction(async db=>{
      const {target,request}=await prepareTool(db);
      await operations.claimStart(db,{...target,firstStart:"sql_nonce_v1"});
      await db.query("UPDATE birbcrew_ts.job_watch_cycles SET deadline=clock_timestamp()-interval '1 second' WHERE cycle_id=$1",[admission.cycle.cycleId]);
      await db.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2)",[JSON.stringify(request),physicalStartCatalogDigest]);
    }),/repair first start is held by cycle authority/);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE job_id=$1 AND native_call_id='controlled-watch-tool'",[key.jobId])).rows[0].n,0);
    await assert.rejects(f.store.transaction(async db=>{
      const cycle=await watches.cycle(db,{...key,cycleId:admission.cycle.cycleId});
      assert.equal((await watches.reserveBudget(db,{...key,cycleId:admission.cycle.cycleId,reservationId:randomUUID(),kind:"tool",amount:cycle.maxTools-cycle.reservedTools})).kind,"reserved");
      const {rows:[row]}=await db.query("SELECT birbcrew_ts.reserve_job_watch_scope_budget($1,$2,$3,$4,'tool') AS result",
        [key.ownerId,key.jobId,execution.generation,randomUUID()]);
      assert.deepEqual(row.result,{kind:"refused",reason:"tool_limit"});
      assert.equal((await watches.cycle(db,{...key,cycleId:admission.cycle.cycleId})).stopReason,"tool_limit");
      throw rolledBack;
    }),error=>error===rolledBack);

    // The Native worker and its process termination are real. Only external
    // cleanup is controlled; the exhausted budget must prevent every POST.
    const used=(await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:admission.cycle.cycleId}))).reservedTokens;
    await f.store.transaction(db=>watches.reserveBudget(db,{...key,cycleId:admission.cycle.cycleId,reservationId:randomUUID(),kind:"model",amount:64000-used}));
    const directory=await mkdtemp(join(tmpdir(),"crew-watch-model-"));t.after(()=>rm(directory,{recursive:true,force:true}));
    await withControlledJobModelWorker({directory,helper:resolve(".proof/bin/job-worker-lock"),installationId:identity.installationId,jobId:key.jobId},f.store,async worker=>{
      const input={...active,episodeId:job.activeEpisode},options={profile:f.profile,signal:new AbortController().signal};
      const model=await worker.advance(input,options);assert.equal(model.state.kind,"watch_rejected");
      if(model.state.kind!=="watch_rejected")assert.fail();
      assert.equal(model.state.providerRequests,0);assert.equal(model.state.reason,"token_limit");
      assert.deepEqual(await worker.advance(input,options),model);
      assert.equal(f.requests(),beforeRequests+4);
      const released=await worker.release(active,{async adopt(){return execution.generation;},async quiesce(){}});
      assert.equal(released.state.kind,"released");
      assert.deepEqual(released.state.termination,model.state.termination);
    });
    await controller.tick(jobKey,tickContext);
    assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId}))).state,"token_limit");
    assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");

    await f.pool.query("UPDATE birbcrew_ts.job_watches SET retry_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
    const retryRead=await observe(7),retry=await f.store.transaction(db=>watches.admit(db,{...key,readId:retryRead.target.readId}));
    assert.equal(retry.kind,"cycle");if(retry.kind!=="cycle")assert.fail();
    assert.equal((await f.store.transaction(db=>watches.beginCycle(db,jobKey))).kind,"cycle");
    const retryClaim=await f.store.transaction(db=>f.executions.acquireWatch(db,{...jobKey,cycleId:retry.cycle.cycleId}));
    assert.equal(retryClaim.kind,"acquired");if(retryClaim.kind!=="acquired")assert.fail();
    const entered=Promise.withResolvers<void>(),invocation=new AbortController(),originalStream=f.profile.modelRuntime.streamSimple;
    let dispatched=0;selectPlainResponse();
    f.profile.modelRuntime.streamSimple=(model,context,options)=>{
      dispatched++;assert.equal(dispatched,1);originalStream.call(f.profile.modelRuntime,model,context,options);
      // Withhold the owned provider's response after dispatch. Cancellation
      // must preserve unknown usage rather than fabricate a zero-request result.
      const output=createAssistantMessageEventStream(),partial={...fauxAssistantMessage(""),api:model.api,provider:model.provider,model:model.id};
      output.push({type:"start",partial});
      const aborted=()=>output.push({type:"error",reason:"aborted",error:{...partial,stopReason:"aborted"}});
      options?.signal?.addEventListener("abort",aborted,{once:true});if(options?.signal?.aborted)aborted();
      entered.resolve();return output;
    };
    const running=controller.tick(jobKey,{signal:invocation.signal,heartbeat(){}});
    void running.catch(()=>{});
    try{
      await Promise.race([entered.promise,running.then(()=>{throw new Error("Repair ended before its expected owned provider dispatch");})]);
      await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET deadline=clock_timestamp()-interval '1 second' WHERE cycle_id=$1",[retry.cycle.cycleId]);
      assert.equal((await running).kind,"waiting");
      assert.equal(dispatched,1);assert.equal(f.requests(),beforeRequests+5);
      const {rows:[model]}=await f.pool.query("SELECT state FROM birbcrew_ts.job_model_segments WHERE worker_id=$1",[retryClaim.execution.workerId]);
      assert.equal(model.state.kind,"abandoned");assert.equal(model.state.reason,"interrupted");assert.equal(model.state.wasStarted,true);assert.equal(model.state.usage.state,"unknown");
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:retry.cycle.cycleId}))).state,"timed_out");
      const settled=await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId));
      assert.equal(settled.work,"watching_pr");assert.equal(settled.execution.kind,"idle");
      const execution=await f.store.transaction(db=>f.executions.get(db,jobKey));assert.ok(execution);assert.equal(execution.state.kind,"released");
      if(execution.state.kind!=="released")assert.fail();assert.deepEqual(execution.state.termination,model.state.termination);
      const beforeIdle=f.requests();await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeIdle);
    }finally{invocation.abort();await Promise.allSettled([running]);f.profile.modelRuntime.streamSimple=originalStream;}

    await f.pool.query("UPDATE birbcrew_ts.job_watches SET retry_due_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
    const questionRead=await observe(8),questionCycle=await f.store.transaction(db=>watches.admit(db,{...key,readId:questionRead.target.readId}));
    assert.equal(questionCycle.kind,"cycle");if(questionCycle.kind!=="cycle")assert.fail();
    let readSequence=8;
    if(interaction==="summary_spent" || interaction==="summary_limit"){
      assert.equal((await f.store.transaction(db=>watches.beginCycle(db,jobKey))).kind,"cycle");
      const predecessor=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
      if(interaction==="summary_limit"){
        const cycle=await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}));
        await f.store.transaction(db=>watches.reserveBudget(db,{...key,cycleId:cycle.cycleId,reservationId:randomUUID(),kind:"model",amount:cycle.maxTokens-cycle.reservedTokens}));
      }else selectPlainResponse();
      await f.store.transaction(db=>episodes.request(db,{...jobKey,reason:"context"}));
      const sealed=await f.store.transaction(db=>episodes.state(db,jobKey));
      if(sealed.kind==="open")assert.fail("Expected a sealed summary source");
      assert.equal((await controller.tick(jobKey,tickContext)).kind,"waiting");
      const summary=await f.pool.query(`SELECT m.state,m.purpose,e.watch_cycle_id FROM birbcrew_ts.job_model_segments m JOIN birbcrew_ts.job_executions e
        ON e.job_id=m.job_id AND e.generation=m.generation AND e.worker_id=m.worker_id WHERE m.job_id=$1 AND m.episode_id=$2 AND m.purpose->>'kind'='episode_summary'`,[key.jobId,predecessor]);
      assert.equal(summary.rows.length,1);assert.equal(summary.rows[0].watch_cycle_id,questionCycle.cycle.cycleId);
      if(interaction==="summary_spent"){
        assert.equal(summary.rows[0].state.kind,"summary_completed");
        assert.notEqual((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode,predecessor);
        await controller.tick(jobKey,tickContext);
        assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}))).state,"token_limit");
        assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
        assert.equal(f.requests(),beforeRequests+6);
        const debits=await f.pool.query(`SELECT m.purpose->>'kind' AS purpose,r.amount FROM birbcrew_ts.job_watch_budget_reservations r
          JOIN birbcrew_ts.job_model_segments m ON m.segment_id=r.reservation_id WHERE r.cycle_id=$1 AND r.kind='model' ORDER BY m.generation`,[questionCycle.cycle.cycleId]);
        assert.deepEqual(debits.rows.map(row=>row.purpose),["episode_summary"]);assert.ok(debits.rows.every(row=>row.amount>0));
        const {rows:[refused]}=await f.pool.query(`SELECT m.state FROM birbcrew_ts.job_model_segments m JOIN birbcrew_ts.job_executions e
          ON e.worker_id=m.worker_id AND e.job_id=m.job_id WHERE e.watch_cycle_id=$1 AND m.purpose->>'kind'='coding'`,[questionCycle.cycle.cycleId]);
        assert.equal(refused.state.kind,"watch_rejected");assert.equal(refused.state.providerRequests,0);
      }else{
        assert.equal(summary.rows[0].state.kind,"watch_rejected");assert.equal(summary.rows[0].state.providerRequests,0);
        assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}))).state,"token_limit");
        const job=await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId));assert.equal(job.work,"blocked");assert.equal(job.activeEpisode,predecessor);
        const source=await f.store.transaction(db=>episodes.state(db,jobKey));assert.equal(source.kind,"source_captured");assert.equal(source.sourceId,sealed.sourceId);
        await controller.tick(jobKey,tickContext);await controller.tick(jobKey,tickContext);assert.equal(f.requests(),beforeRequests+5);
        assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND episode_id=$2 AND purpose->>'kind'='episode_summary'",[key.jobId,predecessor])).rows[0].n,1);
      }
      assert.equal((await f.store.transaction(db=>f.executions.get(db,jobKey)))?.state.kind,"released");
      return;
    }
    if(interaction==="question"){
      // A controlled stale observation must not allocate a scope or call a
      // provider; the controller requests a separate, retired Root read.
      await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET completed_at=clock_timestamp()-interval '2 minutes' WHERE watch_id=$1 AND purpose='repair_dispatch' AND state='applied'",[key.watchId]);
      const requests=f.requests(),executions=(await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions WHERE job_id=$1",[key.jobId])).rows[0].n;
      await controller.tick(jobKey,tickContext);
      assert.equal(f.requests(),requests);assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions WHERE job_id=$1",[key.jobId])).rows[0].n,executions);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}))).state,"queued");
      await observe(++readSequence);
    }
    // Controlled exhausted allowance; the following Native model, refusal,
    // scope release and terminal cycle settlement use the public controller.
    if(interaction==="question_limit")await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET reserved_tools=max_tools WHERE cycle_id=$1",[questionCycle.cycle.cycleId]);
    selectInteractionResponse(interaction!=="approval"?{kind:"question",question:"Which failing check should this bounded repair prioritize?"}:
      {kind:"approval",request:publicationToolRequests.read_github_issue.parse({kind:"read_github_issue",repository:{host:"github.com",owner:"acme",name:"other"},number:3})});
    assert.equal((await controller.tick(jobKey,tickContext)).kind,"waiting");
    const automatic=await f.store.transaction(db=>f.executions.get(db,jobKey));assert.ok(automatic);
    assert.deepEqual(automatic.origin,{kind:"watch_repair",watchId:key.watchId,cycleId:questionCycle.cycle.cycleId});
    if(interaction==="question_limit"){
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}))).state,"tool_limit");
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards WHERE job_id=$1 AND body->>'kind'='question'",[key.jobId])).rows[0].n,0);
      assert.equal((await f.store.transaction(db=>f.executions.get(db,jobKey)))?.state.kind,"released");
      assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
      assert.equal(f.requests(),beforeRequests+6);
      return;
    }
    assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"waiting_owner");
    assert.equal((await f.store.transaction(db=>f.executions.get(db,jobKey)))?.state.kind,"released");
    const {rows:[question]}=await f.pool.query("SELECT card_id,version,body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'=$2",[key.jobId,interaction]);
    assert.ok(question);
    await assert.rejects(f.auth.within(f.actor.header,async(db,actor)=>{
      const commandId=randomUUID();
      await f.jobs.admit(db,actor,key.jobId,{commandId,action:interaction==="question"?
        {kind:"answer",cardId:question.card_id,version:question.version,text:"Prioritize the current failing check."}:
        {kind:"decide",cardId:question.card_id,version:question.version,choice:"reject"}});
      const receipt=interaction==="question"?await new JobQuestions().answer(db,{...jobKey,commandId}):await new JobPublication().decide(db,{...jobKey,commandId});
      assert.equal(receipt.outcome.kind,"applied");
      assert.equal((await watches.currentCycle(db,jobKey))?.cycle.cycleId,questionCycle.cycle.cycleId);
      assert.equal((await watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId})).state,"running");
      assert.deepEqual(await watches.reserveBudget(db,{...key,cycleId:questionCycle.cycle.cycleId,reservationId:randomUUID(),kind:"model",amount:1}),{kind:"reserved"});
      throw rolledBack;
    }),error=>error===rolledBack);
    if(interaction==="question"){
      const tools=(await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}))).reservedTools;
      assert.equal(tools,1);
      const card=await f.store.transaction(async db=>new JobQuestions().open(db,{...jobKey,episodeId:(await f.jobs.get(db,key.ownerId,key.jobId)).activeEpisode,nativeCallId:"watch-owner-interaction"}));
      assert.ok(card);assert.equal(card.cardId,question.card_id);
      assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}))).reservedTools,tools);
    }
    for(const control of ["pause","message"] as const)await assert.rejects(f.auth.within(f.actor.header,async(db,actor)=>{
      const commandId=randomUUID(),action=control==="pause"?{kind:"pause" as const}:{kind:"message" as const,text:"Prioritize this new owner instruction instead of the pending repair question."};
      await f.jobs.admit(db,actor,key.jobId,{commandId,action});
      const commands=new JobCommands();
      if(control==="pause")await commands.applyControl(db,{...jobKey,commandId});
      assert.deepEqual(await watches.settleCycle(db,jobKey),{kind:"finished",outcome:"cancelled",ownerSteered:control==="message"});
      assert.ok((await db.query("SELECT closed_at FROM birbcrew_ts.job_cards WHERE card_id=$1",[question.card_id])).rows[0].closed_at);
      if(control==="message")assert.equal((await commands.applyMessage(db,{...jobKey,commandId})).outcome.kind,"applied");
      else assert.equal((await f.jobs.get(db,key.ownerId,key.jobId)).execution.kind,"paused");
      throw rolledBack;
    }),error=>error===rolledBack);
    await assert.rejects(f.auth.within(f.actor.header,async(db,actor)=>{
      await db.query("UPDATE birbcrew_ts.job_watch_cycles SET deadline=clock_timestamp()-interval '1 second' WHERE cycle_id=$1",[questionCycle.cycle.cycleId]);
      const commandId=randomUUID();
      await f.jobs.admit(db,actor,key.jobId,{commandId,action:interaction==="question"?
        {kind:"answer",cardId:question.card_id,version:question.version,text:"An answer after the cycle deadline must not join the Native conversation."}:
        {kind:"decide",cardId:question.card_id,version:question.version,choice:"approve"}});
      const receipt=interaction==="question"?await new JobQuestions().answer(db,{...jobKey,commandId}):await new JobPublication().decide(db,{...jobKey,commandId});
      assert.deepEqual(receipt.outcome,{kind:"rejected",reason:"Repair cycle ended"});
      assert.deepEqual(await watches.settleCycle(db,jobKey),{kind:"finished",outcome:"timed_out",ownerSteered:false});
      throw rolledBack;
    }),error=>error===rolledBack);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET deadline=clock_timestamp()-interval '1 second' WHERE cycle_id=$1",[questionCycle.cycle.cycleId]);
    await controller.tick(jobKey,tickContext);
    assert.equal((await f.store.transaction(db=>watches.cycle(db,{...key,cycleId:questionCycle.cycle.cycleId}))).state,"timed_out");
    assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
    assert.ok((await f.pool.query("SELECT closed_at FROM birbcrew_ts.job_cards WHERE card_id=$1",[question.card_id])).rows[0].closed_at);
    const {rows:[closedEpisode]}=await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE job_id=$1 AND episode_id=(SELECT state->>'activeEpisode' FROM birbcrew_ts.coding_jobs WHERE job_id=$1)::uuid",[key.jobId]);
    const closedCheckpoint=parseCodingCheckpoint(codingJson.read(closedEpisode.checkpoint)),slot=closedCheckpoint.pending?.slots.find(slot=>slot.nativeCallId==="watch-owner-interaction");
    assert.equal(slot?.kind,"settled");if(slot?.kind!=="settled")assert.fail();
    assert.equal(slot.result.isError,true);assert.match(JSON.stringify(slot.result.content),interaction==="question"?/Repair ended \(timed_out\) before the owner answered/:/Approval closed because this repair ended \(timed_out\)/);
    const lateAnswer=randomUUID();
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:lateAnswer,action:interaction==="question"?
      {kind:"answer",cardId:question.card_id,version:question.version,text:"Too late"}:{kind:"decide",cardId:question.card_id,version:question.version,choice:"approve"}}));
    await controller.tick(jobKey,tickContext);
    assert.deepEqual((await f.store.transaction(db=>f.jobs.receipt(db,key.ownerId,key.jobId,lateAnswer))).outcome,{kind:"rejected",reason:"Card closed"});
    assert.equal(f.requests(),beforeRequests+6);
    if(interaction==="approval"){
      const {rows:[operation]}=await f.pool.query("SELECT state,delivered_at,physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1",[question.body.operationId]);
      assert.deepEqual(operation.state,{kind:"cancelled",reason:"owner_approval"});assert.ok(operation.delivered_at);assert.equal(operation.physical_start_nonce,null);
      assert.equal((await f.pool.query("SELECT record->'repository'->>'name' AS name FROM birbcrew_ts.job_repository_bindings WHERE job_id=$1 ORDER BY revision DESC LIMIT 1",[key.jobId])).rows[0].name,"widget");
    }

    const held=await reserve(readSequence+1);
    await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton",[randomUUID()]);
    assert.equal((await starts.inspectWatchRead({target:held.target,identity})).startEligible,false);
    await assert.rejects(starts.claimWatchRead(held),PhysicalStartRefused);
    assert.equal((await starts.claimWatchRead(claim)).kind,"spent");
    await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL WHERE singleton");
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:randomUUID(),action:{kind:"stop"}}));
    assert.equal((await starts.inspectWatchRead({target:held.target,identity})).startEligible,false);
    await assert.rejects(starts.claimWatchRead(held),PhysicalStartRefused);
    assert.equal(f.requests(),beforeRequests+6);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,beforeSegments+7);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_read_claims")).rows[0].n,readSequence);
  },{metadataBody:"Owned bounded publication fixture",minimalWatch:true});
  assert.equal(exercised,true);
  });
});
