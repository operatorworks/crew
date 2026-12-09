import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { workspaceToolKind } from "@birbcrew/client/contract";
import { controlledJobController, controlledToolRelay, withControlledJobModelWorker } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { operationIdSchema, recoveryCardSchema } from "@birbcrew/client/contract";
import { codingJson } from "../../src/service/coding-json.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { runtimeDispatch, runtimeAcknowledgment, runtimeTarget, runtimeLinkedOperation, runtimeProgress, type RuntimeWorkspaceAttempt } from "../../src/service/job-runtime-state.ts";
import { parseCodingCheckpoint, appendCodingOwnerMessage, requireCodingReferenceCapacity, CodingCapacityError } from "../../src/service/pi-coding-state.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { JobModelSegments } from "../../src/service/job-model-segments.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobLinkedResults } from "../../src/service/job-linked-results.ts";
import { withControllerWorkflow } from "./job-workflow-fixtures.ts";
import { until } from "../proof/delegation-control-fixture.mts";
import { codingJobWorkflowId } from "../../src/service/job-workflow-protocol.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { controllerFixture as fixture } from "./job-controller-fixtures.ts";

test("fresh linked consent atomically retains the real Native outcome, cancels siblings and queues a generation-free operation",async t=>{
  for(const mode of ["running","paused","queued message","queued message rejected","interrupted","stop before permission","restore before permission","restore after queued owner cancellation","stop after permission","stop after unstarted generations","second unknown completed","second unknown stopped","owner result adopted","owner unknown retained","owner released unknown retained","controller completed","controller lost dispatch","controller lost acknowledgment","controller paused grant","controller stopped grant","controller interrupted adoption","controller lost permission reply","controller consent","controller changed scope","controller Stop during dispatch","controller Pause during dispatch","controller queued message","controller automatic cleanup","controller automatic lost cleanup reply","controller automatic incomplete enumeration","controller automatic live enumeration","controller automatic changed scope","controller automatic paused","controller automatic interrupted","controller Temporal"] as const)await t.test(mode,async t=>{
    const paused=mode==="paused", initiallyPaused=paused || mode==="controller automatic paused";
    const secondUnknown=mode.startsWith("second unknown") || mode==="owner unknown retained" || mode==="owner released unknown retained";
    let expectedReference:string|undefined;
    let expectedOwnerMessage:string|undefined;
    const f=await fixture(t,(context,ordinal)=>{
      if(ordinal>1) {
        assert.ok(expectedReference);assert.ok(JSON.stringify(context.messages).includes(expectedReference));
        assert.ok(JSON.stringify(context.messages).includes("Application reference data, not an owner instruction"));
        if(expectedOwnerMessage)assert.ok(context.messages.some(message=>message.role==="user" && message.content===expectedOwnerMessage));
        return fauxAssistantMessage("Observed the separate operation result.");
      }
      return fauxAssistantMessage([
      paused ? fauxToolCall("write_file",{path:"exact.txt",text:"head\u0000🪶tail",expectedDigest:null},{id:"unknown-command"}) : fauxToolCall("run_command",{command:"printf fixture",purpose:"test"},{id:"unknown-command"}),
      fauxToolCall("ask_owner",{question:"Which next step?"},{id:"pending-question"}),
      fauxToolCall("write_file",{path:"never-written",text:"Must not run",expectedDigest:null},{id:"cancelled-write"}),
      ],{stopReason:"toolUse"});
    });
    assert.equal((await f.controller().tick(f.key,f.context)).kind,"waiting");
    const recovery=new JobRecovery(),operations=new JobOperations(),scopes=new JobRecoveryScopes();
    const prior=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(prior);
    const original=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:prior.operationId}));
    const claim=await f.store.transaction(db=>f.executions.get(db,f.key));assert.ok(claim);
    const termination={containerId:"a".repeat(64),terminatedAt:new Date().toISOString(),noDescendants:true as const,evidenceDigest:"b".repeat(64)};
    const attempt:RuntimeWorkspaceAttempt={jobId:original.jobId,generation:claim.generation,operationId:original.operationId,attemptId:original.attemptId,
      inputDigest:original.inputDigest,toolKind:workspaceToolKind.parse(original.kind),containerName:`crew-attempt-${original.attemptId}`,
      phase:{kind:"uncertain",containerId:termination.containerId,reason:"result_unproven",termination}};
    const scopeObservation={jobId:original.jobId,generation:claim.generation,operationId:original.operationId,attemptId:original.attemptId,
      inputDigest:original.inputDigest,installationId:f.config.installationId,policyDigest:"c".repeat(64),workspaceDigest:"d".repeat(64),terminationDigest:canonicalDigest(termination)};
    let scope:Awaited<ReturnType<JobRecoveryScopes["get"]>>;
    if(mode.startsWith("controller automatic")) {
      if(initiallyPaused)await f.admit("pause");
      if(mode==="controller automatic interrupted")await f.admit("interrupt");
      let terminations=0,quiescences=0,inspections=0;
      const automatic=controlledJobController(f.config,{store:f.store,profile:async()=>{throw new Error("Automatic recovery must not load a profile");},runtime:{...f.runtime,
        async status(){return attempt;},async terminate(){terminations++;
          if(mode==="controller automatic incomplete enumeration" && terminations===1)return [];
          if(mode==="controller automatic live enumeration" && terminations===1)return [{...attempt,phase:{kind:"running",containerId:termination.containerId,deadline:new Date().toISOString()} as const}];
          return [attempt];},
        async quiesce(input:unknown){await f.runtime.quiesce(input);if(++quiescences===1 && mode==="controller automatic lost cleanup reply")throw new Error("Lost automatic cleanup reply");},
        async inspectLinkedScope(){inspections++;return mode==="controller automatic changed scope" && inspections===1 ? {...scopeObservation,attemptId:randomUUID()} : scopeObservation;},
      }});
      await automatic.tick(f.key,f.context);assert.equal(f.requests(),1);
      let current=await f.store.transaction(db=>f.executions.get(db,f.key));assert.ok(current);
      if(mode==="controller automatic incomplete enumeration" || mode==="controller automatic live enumeration") {
        assert.equal(current.state.kind,"active");assert.equal(quiescences,0);await automatic.tick(f.key,f.context);
      }
      if(mode==="controller automatic lost cleanup reply") {
        assert.ok(current.state.kind==="releasing" && "cleanup" in current.state);const artifactId=current.state.cleanup.attemptsArtifactId;
        await automatic.tick(f.key,f.context);current=await f.store.transaction(db=>f.executions.get(db,f.key));
        assert.ok(current?.state.kind==="released" && "cleanup" in current.state);assert.equal(current.state.cleanup.attemptsArtifactId,artifactId);assert.equal(terminations,1);
      }
      assert.equal((await f.store.transaction(db=>f.executions.get(db,f.key)))?.state.kind,"released");
      assert.equal((await f.store.transaction(db=>scopes.current(db,original))),null);await automatic.tick(f.key,f.context);
      if(mode==="controller automatic changed scope") {
        assert.equal((await f.store.transaction(db=>scopes.current(db,original))),null);await automatic.tick(f.key,f.context);
      }
      const recorded=await f.store.transaction(db=>scopes.current(db,original));assert.ok(recorded);scope=recorded;
      assert.equal((await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:original.operationId}))).delivered,false);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE origin_kind='owner_linked'")).rows[0].n,0);
      assert.equal((await f.job()).execution.kind,"recovery_required");assert.equal(f.requests(),1);
    } else {
      await withControlledJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
        worker=>worker.releaseRecovery({...f.key,generation:claim.generation,workerId:claim.workerId,attempts:[attempt]},f.runtime));
      if(paused)await f.admit("pause");
      scope=await f.store.transaction(db=>scopes.record(db,{...f.key,installationId:f.config.installationId,observation:scopeObservation}));
    }
    const card=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(card);
    assert.equal(card.terminationProven,true);assert.equal(card.linkedScope.kind,"available");
    assert.notEqual(card.evidenceDigest,prior.evidenceDigest);
    const action={kind:"resolveRecovery",disposition:"authorize_linked_operation",acknowledgePossibleDuplication:true,
      cardId:card.cardId,version:card.version,jobRevision:card.jobRevision,operationId:card.operationId,evidenceDigest:card.evidenceDigest,
      scopeArtifactId:scope.artifactId,scopeDigest:scope.scopeDigest};
    const admit=(commandId:string,action:unknown)=>f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,f.key.jobId,{commandId,action}));
    const wrong=randomUUID();await admit(wrong,{...action,scopeDigest:"e".repeat(64)});
    assert.equal((await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId:wrong}))).outcome.kind,"rejected");
    const commandId=randomUUID();await admit(commandId,action);
    const checkpoint=codingJson.read(await f.readCheckpoint()),job=await f.job();
    await assert.rejects(f.store.transaction(async db=>{await recovery.resolve(db,{...f.key,commandId});throw new Error("Rollback applied consent");}),/Rollback applied consent/);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),checkpoint);assert.deepEqual(await f.job(),job);
    assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,commandId))).outcome.kind,"admitted");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE origin_kind='owner_linked'")).rows[0].n,0);
    if(mode==="controller consent")await controlledJobController(f.config,{store:f.store,runtime:f.runtime,
      profile:async()=>{throw new Error("Applying consent must not load a model profile");}}).tick(f.key,f.context);
    const receipt=await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId}));assert.equal(receipt.outcome.kind,"applied");
    assert.deepEqual(await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId})),receipt);
    const childRow=(await f.pool.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE origin_kind='owner_linked'")).rows[0];
    const child=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:childRow.operation_id}));
    assert.deepEqual(child.state,{kind:"authorized"});assert.equal(child.generation,null);assert.notEqual(child.attemptId,original.attemptId);
    assert.deepEqual(child.input,original.input);assert.equal(child.inputDigest,original.inputDigest);
    const retained=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:original.operationId}));
    assert.deepEqual(retained.state,original.state);assert.equal(retained.delivered,true);
    let settled=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));assert.equal(settled.pending,null);
    const results=settled.messages.filter(message=>message.role==="toolResult");assert.equal(results.length,3);
    assert.ok(results.every(result=>result.isError));assert.match(results[0].content[0].text,/unknown command outcome/);
    assert.ok(results[0].content[0].text.includes(child.operationId));assert.match(results[1].content[0].text,/superseded question/);
    assert.match(results[2].content[0].text,/Not dispatched/);assert.equal(f.requests(),1);
    assert.equal((await f.job()).desired,initiallyPaused ? "paused" : "running");assert.equal((await f.job()).execution.kind,initiallyPaused ? "paused" : "idle");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
    await assert.rejects(f.store.transaction(db=>operations.adopt(db,{...f.key,previousGeneration:claim.generation,adoptionId:randomUUID()})),{code:"recovery_required"});
    if(mode==="queued message" || mode==="queued message rejected") {
      const commands=new JobCommands();
      const applyMessage=async(text:string)=>{
        const commandId=randomUUID();await admit(commandId,{kind:"message",text});
        return {commandId,receipt:await f.store.transaction(db=>commands.applyMessage(db,{...f.key,commandId}))};
      };
      if(mode==="queued message") {
        expectedOwnerMessage="  Continue after the already authorized request.\ne\u0301";
        assert.equal((await applyMessage(expectedOwnerMessage)).receipt.outcome.kind,"applied");
      } else {
        for(let count=0;count<16;count++)assert.equal((await applyMessage(count<15 ? "\n".repeat(65536) : "x".repeat(65536))).receipt.outcome.kind,"applied");
        const before=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint())),text="z".repeat(40000),rejected=await applyMessage(text);
        assert.equal(rejected.receipt.outcome.kind,"rejected");
        if(rejected.receipt.outcome.kind==="rejected")assert.match(rejected.receipt.outcome.reason,/cannot fit before the authorized operation/);
        const candidate=appendCodingOwnerMessage(before,{commandId:rejected.commandId,text,timestamp:0});
        assert.throws(()=>requireCodingReferenceCapacity(candidate),CodingCapacityError);
        assert.deepEqual(codingJson.read(await f.readCheckpoint()),before);
      }
      settled=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));assert.equal(f.requests(),1);
    }
    if(mode==="interrupted") {
      const commands=new JobCommands(),interrupt=await f.admit("interrupt");
      assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...f.key,commandId:interrupt.commandId}))).outcome.kind,"applied");
      assert.equal((await f.job()).execution.kind,"interrupted");
      assert.deepEqual(await f.store.transaction(db=>f.executions.acquireLinked(db,{...f.key,operationId:child.operationId})),{kind:"parked"});
      const resume=await f.admit("resume");assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...f.key,commandId:resume.commandId}))).outcome.kind,"applied");
      assert.equal(f.requests(),1);
    }
    const stopQueued=async(queued:Awaited<ReturnType<JobOperations["get"]>>=child)=>{
      const stop=await f.admit("stop"),commands=new JobCommands(),stopKey={...f.key,commandId:stop.commandId};
      const before=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
      await assert.rejects(f.store.transaction(async db=>{await commands.applyControl(db,stopKey);throw new Error("Rollback queued Stop");}),/Rollback queued Stop/);
      assert.deepEqual(codingJson.read(await f.readCheckpoint()),before);
      assert.deepEqual((await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:queued.operationId}))).state,{kind:"authorized"});
      assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,stop.commandId))).outcome.kind,"admitted");
      const receipt=await f.store.transaction(db=>commands.applyControl(db,stopKey));assert.equal(receipt.outcome.kind,"applied");
      assert.deepEqual(await f.store.transaction(db=>commands.applyControl(db,stopKey)),receipt);
      const cancelled=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:queued.operationId}));
      assert.equal(cancelled.generation,null);assert.equal(cancelled.state.kind,"cancelled_unstarted");assert.equal(cancelled.delivered,true);
      assert.deepEqual(await f.store.transaction(db=>operations.cancelLinked(db,{...f.key,operationId:queued.operationId,commandId:stop.commandId})),cancelled);
      const final=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
      assert.equal(final.messages.length,before.messages.length+1);assert.equal(final.messages.filter(message=>message.role==="toolResult").length,3);
      const reference=final.messages.at(-1);assert.ok(reference?.role==="custom" && reference.customType==="crew.linked-effect-result.v1");assert.deepEqual(reference.details.report.outcome,{kind:"not_dispatched",reason:"owner_stop"});
      assert.deepEqual(final.ownerReceipts,settled.ownerReceipts);assert.equal(f.requests(),1);
      assert.equal((await f.job()).execution.kind,"stopped");assert.equal((await f.job()).desired,"stopped");
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
      const originalNow=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:original.operationId}));
      assert.deepEqual(originalNow.state,original.state);assert.equal(originalNow.delivered,true);
      await assert.rejects(f.store.transaction(db=>operations.linkedPermissionRequest(db,{...f.key,operationId:queued.operationId,installationId:f.config.installationId})),{code:"operation_conflict"});
    };
    if(mode==="restore before permission" || mode==="restore after queued owner cancellation"){
      const commands=new JobCommands(),messageId=randomUUID();
      const repository={host:"github.com",owner:"owned-fixture",name:"repository"};
      await admit(messageId,{kind:"message",text:"Inspect https://github.com/owned-fixture/repository/issues/1"});
      assert.equal((await f.store.transaction(db=>commands.applyMessage(db,{...f.key,commandId:messageId}))).outcome.kind,"applied");
      assert.equal((await f.store.transaction(db=>new JobPublication().prepareRepository(db,{...f.key,repository,transport:"ssh"}))).kind,"bound");
      const ownerStop=mode==="restore after queued owner cancellation"?await f.admit("stop"):null;
      if(ownerStop){
        await f.store.transaction(db=>operations.cancelLinked(db,{...f.key,operationId:child.operationId,commandId:ownerStop.commandId}));
        assert.equal((await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}))).delivered,false);
        const prior=await f.job();
        await f.store.transaction(db=>f.jobs.transition(db,f.key.ownerId,f.key.jobId,{desired:prior.desired,work:prior.work,
          execution:{kind:"recovery_required",operationId:operationIdSchema.parse(child.operationId)}}));
      }
      const restore=await controlledRestore(t,f.pool);await restore.accept();const history=await restore.historyBinding();
      await restore.recovery.bindRestoredHistory(history,async()=>history.observations);
      const branch=`codex/crew-${f.key.jobId}`;
      const inspect=async()=>({repository:{id:2,full_name:"owned-fixture/repository",html_url:"https://github.com/owned-fixture/repository",default_branch:"main"},
        principal:{id:1,login:"owned-fixture"},branches:[{ref:"refs/heads/"+branch,object:{type:"commit",sha:"a".repeat(40)}}],pulls:[]});
      const plan=[{repository,repositoryId:2,principalId:1,jobs:[{jobId:f.key.jobId,branch,commit:null,pulls:[]}]}];
      const evidence=await restore.recovery.inventoryRestoredGitHub(plan,inspect);
      await restore.recovery.resolveRestoredGitHub({disposition:"retain_remote_stop_jobs",inventoryDigest:evidence.inventoryDigest,plan},inspect);
      const before=(await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands")).rows[0].n;
      await restore.recovery.resume(restore.hooks,restore.manifest,inspect);
      const cancelled=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
      assert.equal(cancelled.generation,null);assert.equal(cancelled.delivered,true);
      assert.equal(cancelled.state.kind,"cancelled_unstarted");
      if(cancelled.state.kind!=="cancelled_unstarted")assert.fail();
      assert.equal(cancelled.state.reason,ownerStop?"owner_stop":"installation_restore");
      if(ownerStop)assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,ownerStop.commandId))).outcome.kind,"applied");
      assert.equal((await f.job()).execution.kind,"stopped");
      assert.equal((await f.controller().tick(f.key,f.context)).kind,"terminal");
      assert.equal(f.requests(),1);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands")).rows[0].n,before,"No device command is fabricated");
      return;
    }
    if(mode==="stop before permission"){await stopQueued();return;}
    const permissionKey={...f.key,operationId:child.operationId,installationId:f.config.installationId};
    const expected=await f.store.transaction(db=>operations.linkedPermissionRequest(db,permissionKey));
    if(mode.startsWith("controller ")) {
      if(mode==="controller automatic paused" || mode==="controller automatic interrupted")await f.admit("resume");
      if(mode==="controller queued message") {
        expectedOwnerMessage="Run the already authorized request, then read this message.";
        await admit(randomUUID(),{kind:"message",text:expectedOwnerMessage});
      }
      let dispatches=0,acks=0,inspections=0,grants=0,observation:RuntimeWorkspaceAttempt|undefined;
      const runtime={...f.runtime,
        async inspectLinkedScope(input:unknown){const value=runtimeTarget.parse(input);inspections++;assert.equal(value.operationId,original.operationId);
          return mode==="controller changed scope" && inspections===1 ? {...expected.scope,workspaceDigest:"0".repeat(64)} : expected.scope;},
        async authorizeLinkedOperation(input:unknown){grants++;const permission=runtimeLinkedOperation.parse(input);assert.deepEqual(permission,expected.permission);
          if(mode==="controller paused grant" && grants===1)await f.admit("pause");
          if(mode==="controller stopped grant" && grants===1)await f.admit("stop");
          if(mode==="controller lost permission reply" && grants===1)throw new Error("Lost permission reply");
          return permission;},
        async adopt(input:unknown){const generation=await f.runtime.adopt(input);
          if(mode==="controller interrupted adoption" && generation===claim.generation+1)await f.admit("interrupt");return generation;},
        async dispatch(input:unknown){const value=runtimeDispatch.parse(input);dispatches++;assert.deepEqual(value.request,original.input);
          if(mode==="controller Stop during dispatch")await f.admit("stop");
          if(mode==="controller Pause during dispatch")await f.admit("pause");
          const job=await f.job();assert.equal(job.execution.kind,"running");if(job.execution.kind==="running")assert.equal(job.execution.operationId,child.operationId);
          observation={jobId:f.key.jobId,generation:value.generation,operationId:child.operationId,attemptId:child.attemptId,inputDigest:child.inputDigest,
            toolKind:workspaceToolKind.parse(child.kind),containerName:`crew-attempt-${child.attemptId}`,phase:{kind:"completed",result:{text:"Controller result\u0000exact",isError:false},
              exit:{containerId:"f".repeat(64),finishedAt:new Date().toISOString(),exitCode:0,noDescendants:true,evidenceDigest:"e".repeat(64)}}};
          if(mode==="controller lost dispatch")throw new Error("Lost controller dispatch reply");return observation;},
        async status(input:unknown){const value=runtimeTarget.parse(input);assert.equal(value.operationId,child.operationId);assert.ok(observation);return observation;},
        async acknowledge(input:unknown){const value=runtimeAcknowledgment.parse(input);acks++;assert.ok(observation);
          if(observation.phase.kind==="completed")observation={...observation,phase:{kind:"retired",resultDigest:value.resultDigest,exit:observation.phase.exit}};
          if(mode==="controller lost acknowledgment" && acks===1)throw new Error("Lost controller acknowledgment reply");return observation;},
      };

      if(mode==="controller Temporal") {
        expectedReference=child.operationId;
        const controller=controlledJobController(f.config,{store:f.store,runtime,profile:async()=>{
          const saved=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
          assert.equal(saved.state.kind,"completed");assert.equal(saved.delivered,true);assert.equal(acks,1);
          assert.equal((await f.store.transaction(db=>f.executions.get(db,f.key)))?.state.kind,"released");return f.profile;
        }});
        await withControllerWorkflow(f.config.directory,f.store,controller,async workflow=>{
        assert.equal((await workflow.reconciler.flush()).acknowledged,1);
        await until(async()=>f.requests()===2 && (await f.store.transaction(db=>f.executions.get(db,f.key)))?.state.kind==="released" || undefined,"Named owner workflow and later Native continuation",30_000);
        assert.equal(dispatches,1);assert.equal(acks,1);assert.equal(inspections,1);assert.equal(grants,1);
        const stop=await f.admit("stop");assert.equal((await workflow.reconciler.flush()).acknowledged,1);
        await workflow.client.workflow.getHandle(codingJobWorkflowId(f.key.jobId)).result();
        assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,stop.commandId))).outcome.kind,"applied");
        assert.equal((await f.job()).execution.kind,"stopped");assert.equal(f.requests(),2);
        });return;
      }
      const controller=controlledJobController(f.config,{store:f.store,runtime,profile:async()=>{throw new Error("Direct owner execution must not load a model profile");}});
      if(mode==="controller changed scope") {
        await assert.rejects(controller.tick(f.key,f.context),{code:"operation_conflict"});assert.equal(grants,0);assert.equal(dispatches,0);
      }
      if(mode==="controller lost permission reply") {
        await assert.rejects(controller.tick(f.key,f.context),/Lost permission reply/);assert.equal(dispatches,0);
        assert.equal((await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}))).generation,null);
      }
      if(mode==="controller lost acknowledgment")await assert.rejects(controller.tick(f.key,f.context),/Lost controller acknowledgment reply/);
      else await controller.tick(f.key,f.context);
      if(mode==="controller stopped grant") {
        assert.equal((await f.job()).execution.kind,"stopped");assert.equal(dispatches,0);assert.equal(acks,0);
        assert.equal((await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}))).state.kind,"cancelled_unstarted");return;
      }
      if(mode==="controller paused grant" || mode==="controller interrupted adoption") {
        assert.equal(dispatches,0);assert.equal(f.requests(),1);
        const queued=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));assert.equal(queued.generation,null);
        assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
        await f.admit("resume");await controller.tick(f.key,f.context);assert.equal(inspections,1);assert.equal(grants,1);
      }
      if(mode==="controller lost acknowledgment")await controller.tick(f.key,f.context);
      if(mode==="controller lost dispatch") {
        assert.equal((await f.job()).execution.kind,"recovery_required");assert.equal(dispatches,1);assert.equal(f.requests(),1);
        await controller.tick(f.key,f.context);const offered=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(offered);
        await admit(randomUUID(),{kind:"resolveRecovery",disposition:"adopt_verified_result",acknowledgePossibleDuplication:false,
          cardId:offered.cardId,version:offered.version,jobRevision:offered.jobRevision,operationId:child.operationId,evidenceDigest:offered.evidenceDigest});
        await controller.tick(f.key,f.context);
      }
      assert.equal(dispatches,1);assert.equal(f.requests(),1);assert.equal(acks,mode==="controller lost acknowledgment" ? 2 : 1);
      const completed=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
      assert.equal(completed.state.kind,"completed");assert.equal(completed.delivered,true);
      assert.equal((await f.store.transaction(db=>f.executions.get(db,f.key)))?.state.kind,"released");
      if(mode==="controller Stop during dispatch") {assert.equal((await f.job()).execution.kind,"stopped");return;}
      if(mode==="controller Pause during dispatch") {assert.equal((await f.job()).desired,"paused");await f.admit("resume");}
      expectedReference=child.operationId;await f.controller(f.profile,runtime).tick(f.key,f.context);assert.equal(f.requests(),2);assert.equal(dispatches,1);return;
    }

    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET linked_successor_id=$2 WHERE operation_id=$1",[original.operationId,child.operationId]),{code:"23514"});
    await assert.rejects(f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected,
      scope:{...expected.scope,workspaceDigest:"e".repeat(64)}})),{code:"operation_conflict"});
    await assert.rejects(f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected,
      permission:{...expected.permission,newAttemptId:randomUUID()}})),{code:"operation_conflict"});
    assert.equal((await f.pool.query("SELECT linked_successor_id FROM birbcrew_ts.job_operations WHERE operation_id=$1",[original.operationId])).rows[0].linked_successor_id,null);
    assert.deepEqual(await f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected})),expected);
    assert.deepEqual(await f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected})),expected);
    assert.equal((await f.pool.query("SELECT linked_successor_id FROM birbcrew_ts.job_operations WHERE operation_id=$1",[original.operationId])).rows[0].linked_successor_id,child.operationId);
    assert.deepEqual(await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId})),child);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),settled);assert.equal(f.requests(),1);
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    await assert.rejects(f.store.transaction(db=>operations.adopt(db,{...f.key,previousGeneration:claim.generation,adoptionId:randomUUID()})),{code:"recovery_required"});
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET linked_permission=NULL WHERE operation_id=$1",[child.operationId]),{code:"23514"});
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET linked_successor_id=NULL WHERE operation_id=$1",[original.operationId]),{code:"23514"});
    if(mode==="stop after permission"){await stopQueued();return;}
    const named={...f.key,operationId:child.operationId};
    if(paused) {
      assert.deepEqual(await f.store.transaction(db=>f.executions.acquireLinked(db,named)),{kind:"parked"});
      await f.admit("resume");
    }
    for(const generation of [claim.generation+1,claim.generation+2]) {
      const admitted=await f.store.transaction(db=>f.executions.acquireLinked(db,named));
      assert.ok(admitted.kind==="acquired");assert.equal(admitted.execution.generation,generation);
      assert.deepEqual(admitted.execution.origin,{kind:"owner_linked",operationId:child.operationId});
      const repeated=await f.store.transaction(db=>f.executions.acquireLinked(db,named));
      assert.ok(repeated.kind==="existing");assert.deepEqual(repeated.execution,admitted.execution);
      await assert.rejects(f.store.transaction(db=>f.executions.acquire(db,f.key)),{code:"operation_conflict"});
      await assert.rejects(f.store.transaction(db=>new JobModelSegments().reserve(db,{...f.key,generation,
        workerId:admitted.execution.workerId,episodeId:child.episodeId})),{code:"operation_busy"});
      await f.runtime.adopt({jobId:f.key.jobId,previousGeneration:generation-1,adoptionId:admitted.execution.adoptionId});
      await withControlledJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
        worker=>worker.release({...f.key,generation,workerId:admitted.execution.workerId},f.runtime));
      const stillQueued=await f.store.transaction((db):ReturnType<JobOperations["get"]>=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
      assert.deepEqual(stillQueued,child);
      assert.equal(f.requests(),1);
    }
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
    if(mode==="stop after unstarted generations"){await stopQueued();return;}
    const commands=new JobCommands();
    for(const pending of await f.store.transaction(db=>commands.pending(db,f.key))) {
      assert.ok(pending.payload.kind==="pause" || pending.payload.kind==="resume");
      assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...f.key,commandId:pending.receipt.commandId}))).outcome.kind,"applied");
    }
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET generation=99,state=$2 WHERE operation_id=$1",[child.operationId,JSON.stringify({kind:"dispatched"})]),{code:"23514"});
    const active=await f.store.transaction(db=>f.executions.acquireLinked(db,named));assert.ok(active.kind==="acquired");
    const generation=active.execution.generation;let dispatches=0,acknowledgments=0,observation:RuntimeWorkspaceAttempt|undefined;
    const runtime={
      async progress(){return runtimeProgress.parse({kind:"unavailable"});},
      async dispatch(input:unknown) {
        const value=runtimeDispatch.parse(input);dispatches++;
        assert.deepEqual(value.request,original.input);assert.equal(value.operationId,child.operationId);assert.equal(value.attemptId,child.attemptId);
        assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations WHERE operation_id=$1",[child.operationId])).rows[0].kind,"dispatched");
        observation={jobId:f.key.jobId,generation,operationId:child.operationId,attemptId:child.attemptId,inputDigest:child.inputDigest,toolKind:workspaceToolKind.parse(child.kind),
          containerName:`crew-attempt-${child.attemptId}`,phase:{kind:"completed",result:{text:paused || mode==="owner result adopted" ? "Controlled\u0000named runtime receipt" : "Controlled named runtime receipt",isError:false},
            exit:{containerId:"f".repeat(64),finishedAt:new Date().toISOString(),exitCode:0,noDescendants:true,evidenceDigest:"e".repeat(64)}}};
        if(secondUnknown)observation={...observation,phase:{kind:"uncertain",reason:"result_unproven",containerId:"f".repeat(64),termination:{
          containerId:"f".repeat(64),terminatedAt:new Date().toISOString(),noDescendants:true,evidenceDigest:"e".repeat(64)}}};
        if(!paused)throw new Error("Lost named dispatch reply");
        return observation;
      },
      async status() {assert.ok(observation);return observation;},
      async acknowledge(input:unknown) {
        const value=runtimeAcknowledgment.parse(input);acknowledgments++;assert.ok(observation);
        if(observation.phase.kind==="completed")observation={...observation,phase:{kind:"retired",resultDigest:value.resultDigest,exit:observation.phase.exit}};
        if(acknowledgments===1 && mode!=="owner result adopted")throw new Error("Lost named acknowledgment reply");return observation;
      },
    };
    const relay=controlledToolRelay({store:f.store,runtime}),request={...f.key,generation,operationId:child.operationId,kind:"owner_linked"};
    assert.equal((await relay.advance(request)).state.kind,paused ? "completed" : "uncertain");
    if(mode==="owner result adopted") {
      await f.store.transaction(db=>f.jobs.transition(db,f.key.ownerId,f.key.jobId,{desired:"running",work:"blocked",
        execution:{kind:"recovery_required",operationId:operationIdSchema.parse(child.operationId)}}));
      const controller=controlledJobController(f.config,{store:f.store,runtime:{...f.runtime,...runtime},profile:async()=>{throw new Error("Owner recovery must not load a model profile");}});
      await controller.tick(f.key,f.context);
      const card=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(card && card.terminationProven);
      const adoptedCommand=randomUUID();await admit(adoptedCommand,{kind:"resolveRecovery",disposition:"adopt_verified_result",acknowledgePossibleDuplication:false,
        cardId:card.cardId,version:card.version,jobRevision:card.jobRevision,operationId:child.operationId,evidenceDigest:card.evidenceDigest});
      await controller.tick(f.key,f.context);assert.equal(f.requests(),1);assert.equal(dispatches,1);assert.equal(acknowledgments,1);
      assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,adoptedCommand))).outcome.kind,"applied");
      const adopted=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
      assert.equal(adopted.state.kind,"completed");assert.equal(adopted.delivered,true);
      const checkpoint=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
      assert.equal(checkpoint.messages.filter(message=>message.role==="custom").length,1);assert.equal(checkpoint.messages.filter(message=>message.role==="toolResult").length,3);
      expectedReference=child.operationId;await f.controller().tick(f.key,f.context);assert.equal(f.requests(),2);assert.equal(dispatches,1);return;
    }
    const completed=await controlledToolRelay({store:f.store,runtime}).advance(request);
    if(secondUnknown) {
      assert.equal(completed.state.kind,"uncertain");assert.equal(dispatches,1);assert.equal(f.requests(),1);
      const unknownAttempt=observation;assert.ok(unknownAttempt?.phase.kind==="uncertain" && unknownAttempt.phase.termination);
      const unknownTermination=unknownAttempt.phase.termination;
      await f.store.transaction(db=>f.jobs.transition(db,f.key.ownerId,f.key.jobId,{desired:"running",work:"blocked",
        execution:{kind:"recovery_required",operationId:operationIdSchema.parse(child.operationId)}}));
      if(mode==="owner unknown retained" || mode==="owner released unknown retained") {
        if(mode==="owner released unknown retained")await withControlledJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
          worker=>worker.releaseRecovery({...f.key,generation,workerId:active.execution.workerId,attempts:[attempt,unknownAttempt]},f.runtime));
        const card=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(card);
        const retainedCommand=randomUUID();await admit(retainedCommand,{kind:"resolveRecovery",disposition:"retain_uncertainty_and_stop",acknowledgePossibleDuplication:false,
          cardId:card.cardId,version:card.version,jobRevision:card.jobRevision,operationId:child.operationId,evidenceDigest:card.evidenceDigest});
        let terminations=0;
        const controller=controlledJobController(f.config,{store:f.store,runtime:{...f.runtime,...runtime,async terminate(input:unknown){
          const scope=runtimeDispatch.omit({operationId:true,attemptId:true,request:true}).parse(input);assert.equal(scope.generation,generation);terminations++;return [attempt,unknownAttempt];}},
          profile:async()=>{throw new Error("Owner Stop must not load a model profile");}});
        assert.equal((await controller.tick(f.key,f.context)).kind,"terminal");
        assert.equal(terminations,mode==="owner unknown retained" ? 1 : 0);assert.equal(dispatches,1);assert.equal(f.requests(),1);
        const unknown=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
        assert.deepEqual(unknown.state,completed.state);assert.equal(unknown.delivered,true);
        const outcome=await f.store.transaction(db=>new JobLinkedResults().deliver(db,{...f.key,operationId:child.operationId}));
        assert.equal(outcome.reference.details.report.outcome.kind,"retained_unknown");
        const artifact=await f.store.transaction(db=>new JobLinkedResults().get(db,{...f.key,artifactId:outcome.artifactId}));
        assert.ok(artifact.body.outcome.kind==="retained_unknown" && "stopProof" in artifact.body.outcome);
        assert.equal(artifact.body.outcome.stopProof.commandId,retainedCommand);assert.equal(artifact.body.outcome.stopProof.generation,generation);
        assert.equal((await f.job()).execution.kind,"stopped");assert.equal((await f.job()).desired,"stopped");
        assert.equal(outcome.checkpoint.messages.filter(message=>message.role==="custom").length,1);
        assert.equal(outcome.checkpoint.messages.filter(message=>message.role==="toolResult").length,3);
        await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_stop_proofs SET record='{}' WHERE job_id=$1",[f.key.jobId]),{code:"23514"});
        return;
      }
      await withControlledJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
        worker=>worker.releaseRecovery({...f.key,generation,workerId:active.execution.workerId,attempts:[attempt,unknownAttempt]},f.runtime));
      const secondScope=await f.store.transaction(db=>scopes.record(db,{...f.key,installationId:f.config.installationId,observation:{
        jobId:f.key.jobId,generation,operationId:child.operationId,attemptId:child.attemptId,inputDigest:child.inputDigest,
        installationId:f.config.installationId,policyDigest:"c".repeat(64),workspaceDigest:"d".repeat(64),terminationDigest:canonicalDigest(unknownTermination)}}));
      const secondCard=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(secondCard && secondCard.linkedScope.kind==="available");
      assert.notEqual(secondScope.artifactId,scope.artifactId);assert.notEqual(secondScope.scopeDigest,scope.scopeDigest);
      const nextAction={kind:"resolveRecovery",disposition:"authorize_linked_operation",acknowledgePossibleDuplication:true,
        cardId:secondCard.cardId,version:secondCard.version,jobRevision:secondCard.jobRevision,operationId:child.operationId,evidenceDigest:secondCard.evidenceDigest,
        scopeArtifactId:secondScope.artifactId,scopeDigest:secondScope.scopeDigest};
      const oldScopeCommand=randomUUID();await admit(oldScopeCommand,{...nextAction,scopeArtifactId:scope.artifactId,scopeDigest:scope.scopeDigest});
      assert.equal((await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId:oldScopeCommand}))).outcome.kind,"rejected");
      const nextCommand=randomUUID();await admit(nextCommand,nextAction);
      const applied=await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId:nextCommand}));assert.equal(applied.outcome.kind,"applied");
      assert.deepEqual(await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId:nextCommand})),applied);
      const nextRow=(await f.pool.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE parent_operation_id=$1",[child.operationId])).rows[0];
      const successor=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:nextRow.operation_id}));
      assert.equal(successor.generation,null);assert.notEqual(successor.operationId,child.operationId);assert.notEqual(successor.attemptId,child.attemptId);
      const stillUnknown=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
      assert.deepEqual(stillUnknown.state,completed.state);assert.equal(stillUnknown.delivered,true);
      const linkedResults=new JobLinkedResults(),retention=await f.store.transaction(db=>linkedResults.deliver(db,{...f.key,operationId:child.operationId}));
      assert.equal(retention.reference.details.report.outcome.kind,"retained_unknown");
      assert.equal(retention.checkpoint.messages.filter(message=>message.role==="custom").length,1);
      assert.equal(retention.checkpoint.messages.filter(message=>message.role==="toolResult").length,3);assert.equal(f.requests(),1);
      const retainedArtifact=await f.store.transaction(db=>linkedResults.get(db,{...f.key,artifactId:retention.artifactId}));
      assert.ok(retainedArtifact.body.outcome.kind==="retained_unknown" && "successorOperationId" in retainedArtifact.body.outcome);assert.equal(retainedArtifact.body.outcome.successorOperationId,successor.operationId);
      assert.equal(retainedArtifact.body.outcome.retentionCommandId,nextCommand);assert.equal("result" in retainedArtifact.body.outcome,false);
      if(mode==="second unknown stopped"){await stopQueued(successor);return;}
      const nextPermissionKey={...f.key,operationId:successor.operationId,installationId:f.config.installationId};
      const nextPermission=await f.store.transaction(db=>operations.linkedPermissionRequest(db,nextPermissionKey));
      await f.store.transaction(db=>operations.saveLinkedPermission(db,{...nextPermissionKey,...nextPermission}));
      const nextClaim=await f.store.transaction(db=>f.executions.acquireLinked(db,{...f.key,operationId:successor.operationId}));assert.ok(nextClaim.kind==="acquired");
      let nextObservation:RuntimeWorkspaceAttempt|undefined,nextDispatches=0;
      const nextRuntime={
        async progress(){return runtimeProgress.parse({kind:"unavailable"});},
        async dispatch(input:unknown) {
          const {request,...scope}=runtimeDispatch.parse(input);nextDispatches++;
          assert.equal(scope.operationId,successor.operationId);assert.equal(scope.attemptId,successor.attemptId);assert.deepEqual(request,successor.input);
          nextObservation={...scope,inputDigest:successor.inputDigest,toolKind:workspaceToolKind.parse(successor.kind),containerName:`crew-attempt-${scope.attemptId}`,
            phase:{kind:"completed",result:{text:"Known result for the third separate operation",isError:false},exit:{containerId:"d".repeat(64),
              finishedAt:new Date().toISOString(),exitCode:0,noDescendants:true,evidenceDigest:"b".repeat(64)}}};return nextObservation;
        },
        async status(){assert.ok(nextObservation);return nextObservation;},
        async acknowledge(input:unknown){const value=runtimeAcknowledgment.parse(input);assert.ok(nextObservation?.phase.kind==="completed");
          return {...nextObservation,phase:{kind:"retired" as const,resultDigest:value.resultDigest,exit:nextObservation.phase.exit}};},
      };
      const nextRelay=controlledToolRelay({store:f.store,runtime:nextRuntime}),nextTarget={...f.key,generation:nextClaim.execution.generation,operationId:successor.operationId};
      assert.equal((await nextRelay.advance({...nextTarget,kind:"owner_linked"})).state.kind,"completed");
      const delivered=await f.store.transaction(db=>linkedResults.deliver(db,{...f.key,operationId:successor.operationId}));await nextRelay.releaseResult(nextTarget);
      assert.equal(nextDispatches,1);assert.equal(dispatches,1);assert.equal(f.requests(),1);
      assert.equal(delivered.checkpoint.messages.filter(message=>message.role==="custom").length,2);
      assert.equal(delivered.checkpoint.messages.filter(message=>message.role==="toolResult").length,3);
      assert.deepEqual((await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}))).state,completed.state);
      expectedReference=successor.operationId;
      await withControlledJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
        worker=>worker.release({...f.key,generation:nextClaim.execution.generation,workerId:nextClaim.execution.workerId},f.runtime));
      await f.controller().tick(f.key,f.context);assert.equal(f.requests(),2);assert.equal(nextDispatches,1);assert.equal(dispatches,1);
      const replay=await f.store.transaction(db=>linkedResults.deliver(db,{...f.key,operationId:child.operationId}));assert.deepEqual(replay.reference,retention.reference);
      return;
    }
    assert.equal(completed.state.kind,"completed");
    assert.equal(dispatches,1);assert.equal(completed.generation,generation);assert.equal(completed.operationId,child.operationId);
    await assert.rejects(f.store.transaction(db=>deliverCodingResult(db,{...f.key,generation,operationId:child.operationId,attemptId:child.attemptId})),{code:"operation_conflict"});
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    const linkedResults=new JobLinkedResults(),deliveryKey={...f.key,operationId:child.operationId};
    await assert.rejects(f.store.transaction(async db=>{await linkedResults.deliver(db,deliveryKey);throw new Error("Rollback custom delivery");}),/Rollback custom delivery/);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),settled);
    const delivery=await f.store.transaction(db=>linkedResults.deliver(db,deliveryKey));
    assert.deepEqual(await f.store.transaction(db=>linkedResults.deliver(db,deliveryKey)),delivery);
    const artifact=await f.store.transaction(db=>linkedResults.get(db,{...f.key,artifactId:delivery.artifactId}));
    assert.ok(artifact.body.outcome.kind==="completed");
    assert.deepEqual(artifact.body.outcome.result,completed.state.kind==="completed" ? completed.state.result : null);
    assert.equal(artifact.artifact.kind,"log");assert.equal(artifact.artifact.truncated,false);
    const raw=artifact.body.outcome.result.text;
    assert.equal(raw.includes("\u0000") ? JSON.parse(artifact.artifact.content.slice(artifact.artifact.content.indexOf("\n")+1)) : artifact.artifact.content,raw);
    assert.equal(artifact.artifact.content.includes(f.config.installationId),false);
    assert.equal(delivery.reference.role,"custom");assert.equal(delivery.reference.details.report.operationId,child.operationId);
    assert.deepEqual(delivery.checkpoint.ownerReceipts,settled.ownerReceipts);assert.equal(delivery.checkpoint.messages.length,settled.messages.length+1);
    assert.equal(delivery.checkpoint.messages.filter(message=>message.role==="toolResult").length,3);
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_artifacts SET body='{}' WHERE artifact_id=$1",[delivery.artifactId]),{code:"23514"});
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    await assert.rejects(relay.releaseResult({...f.key,generation,operationId:child.operationId}),/Lost named acknowledgment reply/);
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    const retired=await relay.releaseResult({...f.key,generation,operationId:child.operationId});assert.ok("backend" in retired);
    assert.equal(retired.attempt.phase.kind,"retired");
    assert.equal(acknowledgments,2);assert.equal(dispatches,1);assert.equal(f.requests(),1);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),delivery.checkpoint);
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,false);
    expectedReference=child.operationId;
    await withControlledJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
      worker=>worker.release({...f.key,generation,workerId:active.execution.workerId},f.runtime));
    await f.controller().tick(f.key,f.context);assert.equal(f.requests(),2);assert.equal(dispatches,1);
    const continued=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
    assert.deepEqual(continued.messages.slice(0,delivery.checkpoint.messages.length),delivery.checkpoint.messages);
    assert.deepEqual(continued.ownerReceipts,settled.ownerReceipts);
  });
});

