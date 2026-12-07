import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { recoveryCardSchema, jobSnapshotSchema } from "@birbcrew/client/contract";
import { codingJson } from "../../../src/service/coding-json.ts";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import type { DeviceAuth } from "../../../src/service/device-auth.ts";
import type { MemberStore } from "../../../src/service/store.ts";
import { JobStore } from "../../../src/service/job-store.ts";
import { JobOperations } from "../../../src/service/job-operations.ts";
import { JobExecutions } from "../../../src/service/job-executions.ts";
import { JobRecoveryScopes } from "../../../src/service/job-recovery-scopes.ts";
import { JobLinkedResults } from "../../../src/service/job-linked-results.ts";
import { RuntimeRefused } from "../../../src/service/job-runtime-state.ts";
import type { JobRuntimeClient } from "../../../src/service/job-runtime-client.ts";
import type { JobReconciler } from "../../../src/service/job-reconciliation.ts";
import { until } from "../delegation-control-fixture.mts";
import { withJobObservers } from "./observers.mts";
import type { driveOwnerWatchBatch } from "./watch-batches.mts";

export const linkedPrompt="fixture: explicitly authorize one separate operation after an unknown effect";
export const linkedContinuationPrompt="fixture: review the confirmed named operation in one new bounded batch";
export const linkedCommand="if test ! -e linked-first-start; then touch linked-first-start; printf original >> linked-effects; printf linked_partial; trap '' TERM; while :; do sleep 1; done; fi; printf linked >> linked-effects; head -c 8 linked-effects; sleep 3; tail -c 6 linked-effects";

/** Runs only inside the owned privileged fixture. All calls use the production
 * controller, SQL journal, private runtime, actual confined Pi and device auth. */
export async function linkedOperationJourney(input:{store:MemberStore;auth:DeviceAuth;bearer:string;ownerId:string;sourceJobId:string;
  runtime:JobRuntimeClient;reconciler:JobReconciler;requests:()=>number;prepareBatch:(commandId:string)=>ReturnType<typeof driveOwnerWatchBatch>}) {
  const jobs=new JobStore(),operations=new JobOperations(),executions=new JobExecutions(),key={ownerId:input.ownerId,jobId:input.sourceJobId};
  return withJobObservers({store:input.store,ownerId:key.ownerId,jobId:key.jobId,bearer:input.bearer},async views=>{
  const before=input.requests(),prior=await input.store.transaction(db=>executions.get(db,key));assert.ok(prior?.state.kind==="released");
  const ownerCommandId=randomUUID();
  await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.admit(db,actor,key.jobId,{commandId:ownerCommandId,action:{kind:"message",text:linkedPrompt}}));
  await input.reconciler.flush();
  const watched=await input.prepareBatch(ownerCommandId);
  const original=await until(async()=>input.store.transaction(async db=>{
    const {rows:[row]}=await db.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND native_call_id='linked-original'",[key.ownerId,key.jobId]);
    if(!row)return undefined;
    const saved=await operations.get(db,{ownerId:key.ownerId,operationId:row.operation_id});
    if(saved.generation===null)return undefined;
    try {
      const observed=await input.runtime.status({jobId:key.jobId,generation:saved.generation,operationId:saved.operationId,attemptId:saved.attemptId});
      return observed.phase.kind==="running" ? saved : undefined;
    } catch(error) {if(error instanceof RuntimeRefused && error.code==="attempt_not_found")return undefined;throw error;}
  }),"Original linked fixture command running",60_000);
  const originalExecution=await input.store.transaction(db=>executions.get(db,key));assert.ok(originalExecution);
  assert.deepEqual(originalExecution.origin,{kind:"watch_repair",watchId:watched.watchId,cycleId:watched.cycleId});
  const {rows:[spent]}=await input.store.transaction(db=>db.query(`SELECT reserved_tokens,reserved_tools,
    (SELECT count(*)::int FROM birbcrew_ts.job_watch_cycle_findings WHERE cycle_id=$1) AS findings
    FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=$1`,[watched.cycleId]));
  assert.equal(spent.findings,0);assert.ok(Number(spent.reserved_tokens)>0);
  const liveText=()=>views.second.snapshot().activeTools.find(tool=>tool.operationId===original.operationId)?.text;
  const originalPartial=(text:string|undefined)=>Boolean(text?.startsWith("Partial command output:") && text.includes("Stdout (14 source bytes):\nlinked_partial"));
  await until(()=>Promise.resolve(originalPartial(liveText()) && views.first.snapshot().activeTools.some(tool=>tool.operationId===original.operationId && originalPartial(tool.text)) || undefined),"Actual command progress reaches two official observers",15_000);
  const joined=views.attach();
  await until(()=>Promise.resolve(jobSnapshotSchema.safeParse(joined.agent.state).data?.activeTools.some(tool=>tool.operationId===original.operationId && originalPartial(tool.text)) || undefined),"Mid-command observer joins from durable progress",5000);
  assert.equal(joined.snapshot().activeTools.find(tool=>tool.operationId===original.operationId)?.text,liveText());
  const observed=await input.runtime.progress({jobId:key.jobId,generation:original.generation,operationId:original.operationId,attemptId:original.attemptId});
  assert.equal(observed.kind,"available");if(observed.kind!=="available")throw new Error("Actual runtime progress unavailable");assert.equal(observed.frame.stdout.text,"linked_partial");
  views.first.agent.abortRun();await views.first.agent.detachActiveRun();await views.first.done;
  assert.equal((await views.client.job(key.jobId)).job.desired,"running");assert.equal(input.requests(),before+1);
  await views.client.jobCommand(key.jobId,{commandId:randomUUID(),action:{kind:"interrupt"}});
  await input.reconciler.flush();
  const card=await until(async()=>input.store.transaction(async db=>{
    const {rows:[row]}=await db.query("SELECT body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL AND body->>'kind'='recovery'",[key.ownerId,key.jobId]);
    if(!row)return undefined;
    const card=recoveryCardSchema.parse(codingJson.read(row.body));return card.linkedScope.kind==="available" ? card : undefined;
  }),"Actual cleanup and complete review scope",60_000);
  assert.ok(card.linkedScope.kind==="available");assert.equal(card.operationId,original.operationId);assert.equal(card.terminationProven,true);
  await until(()=>Promise.resolve(liveText()?.includes("stopped process") && joined.snapshot().activeTools.some(tool=>tool.operationId===original.operationId && tool.text.includes("stopped process")) || undefined),"Verified termination preserves abandoned progress on both observers",5000);
  let captured=false,abandoned=0,after=0;
  for(;;){
    const history=await views.client.jobHistory(key.jobId,{limit:100,after});
    abandoned+=history.events.filter(event=>event.payload.kind==="tool" && event.payload.operationId===original.operationId && event.payload.phase==="abandoned").length;
    for(const event of history.events)if(event.payload.kind==="artifact"){
      const artifact=await views.client.jobArtifact(key.jobId,event.payload.artifactId);
      if(artifact.kind==="log" && artifact.operationId===original.operationId && artifact.content.includes("linked_partial") && artifact.content.includes("stopped process"))captured=true;
    }
    if(history.next===null)break;after=history.next;
  }
  assert.equal(captured,true);assert.equal(abandoned,1);
  const scope=await input.store.transaction(db=>new JobRecoveryScopes().get(db,{...key,artifactId:card.linkedScope.kind==="available" ? card.linkedScope.artifactId : ""}));
  assert.equal(scope.body.version,1); if(scope.body.version!==1)assert.fail();
  assert.deepEqual(scope.body.request,original.input);assert.equal(scope.scopeDigest,card.linkedScope.scopeDigest);
  assert.equal(input.requests(),before+1);
  const commandId=randomUUID();
  await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"resolveRecovery",disposition:"authorize_linked_operation",
    acknowledgePossibleDuplication:true,cardId:card.cardId,version:card.version,jobRevision:card.jobRevision,operationId:card.operationId,evidenceDigest:card.evidenceDigest,
    scopeArtifactId:scope.artifactId,scopeDigest:scope.scopeDigest}}));
  await input.reconciler.flush();
  await until(async()=>(await input.store.transaction(db=>jobs.get(db,key.ownerId,key.jobId))).execution.kind==="interrupted" || undefined,"Interrupt preserved after fresh consent",30_000);
  const child=await input.store.transaction(async db=>{
    const {rows:[row]}=await db.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND owner_command_id=$3",[key.ownerId,key.jobId,commandId]);
    assert.ok(row);return operations.get(db,{ownerId:key.ownerId,operationId:row.operation_id});
  });
  assert.equal(child.origin.kind,"owner_linked");assert.equal(child.generation,null);assert.equal(child.state.kind,"authorized");assert.equal(input.requests(),before+1);
  await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.admit(db,actor,key.jobId,{commandId:randomUUID(),action:{kind:"resume"}}));
  await input.reconciler.flush();
  const namedPartial=(text:string)=>text.startsWith("Partial command output:") && text.includes("Stdout (8 source bytes):\noriginal");
  await until(()=>Promise.resolve(views.second.snapshot().activeTools.some(tool=>tool.operationId===child.operationId && namedPartial(tool.text)) &&
    joined.snapshot().activeTools.some(tool=>tool.operationId===child.operationId && namedPartial(tool.text)) || undefined),"Actual named operation streams progress before completion",30_000);
  await until(async()=>{
    const claim=await input.store.transaction(db=>executions.get(db,key));
    const job=await input.store.transaction(db=>jobs.get(db,key.ownerId,key.jobId));
    return claim?.generation===prior.generation+2 && claim.state.kind==="released" && input.requests()===before+1 && job.work==="watching_pr" || undefined;
  },"Actual named operation returns to watch without an unbounded model continuation",90_000);
  const completed=await input.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:child.operationId}));
  assert.ok(completed.state.kind==="completed");assert.equal(completed.delivered,true);assert.equal(completed.generation,prior.generation+2);
  assert.equal(JSON.parse(completed.state.result.text).stdout.text,"originallinked");
  assert.equal((await input.store.transaction(db=>db.query("SELECT 1 FROM birbcrew_ts.job_tool_streams WHERE operation_id=$1",[child.operationId]))).rowCount,0);
  await until(()=>Promise.resolve(!views.second.snapshot().activeTools.some(tool=>tool.operationId===child.operationId) && !joined.snapshot().activeTools.some(tool=>tool.operationId===child.operationId) || undefined),"Completed output replaces provisional tool state on both observers",5000);
  const retained=await input.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:original.operationId}));
  assert.deepEqual(retained.state,{kind:"uncertain",reason:"result_unproven"});assert.equal(retained.delivered,true);
  assert.equal(canonicalDigest(completed.input),original.inputDigest);
  const delivery=await input.store.transaction(db=>new JobLinkedResults().deliver(db,{...key,operationId:child.operationId}));
  assert.equal(delivery.reference.details.report.operationId,child.operationId);assert.equal(delivery.reference.details.report.outcome.kind,"completed");
  assert.equal(delivery.checkpoint.messages.filter(message=>message.role==="custom" && canonicalDigest(message)===canonicalDigest(delivery.reference)).length,1);
  assert.equal(delivery.checkpoint.messages.filter(message=>message.role==="toolResult" && message.toolCallId==="linked-original").length,1);
  const {rows:[recovered]}=await input.store.transaction(db=>db.query("SELECT state,recovered_result_operation_id,reserved_tokens,reserved_tools FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=$1",[watched.cycleId]));
  assert.equal(recovered.state,"recovery_required");assert.equal(recovered.recovered_result_operation_id,child.operationId);
  assert.equal(recovered.reserved_tokens,spent.reserved_tokens);assert.equal(recovered.reserved_tools,spent.reserved_tools);
  const continuationId=randomUUID();
  await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.admit(db,actor,key.jobId,{commandId:continuationId,action:{kind:"message",text:linkedContinuationPrompt}}));
  const continuation=await input.prepareBatch(continuationId);assert.equal(continuation.watchId,watched.watchId);assert.notEqual(continuation.cycleId,watched.cycleId);
  await until(async()=>{
    const settled=await input.store.transaction(async db=>({claim:await executions.get(db,key),job:await jobs.get(db,key.ownerId,key.jobId),
      cycle:(await db.query<{state:string}>("SELECT state FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=$1",[continuation.cycleId])).rows[0]}));
    return settled.claim?.generation===prior.generation+3 && settled.claim.state.kind==="released" && input.requests()===before+2 &&
      settled.cycle?.state==="completed" && settled.job.work==="watching_pr" || undefined;
  },"A separate authenticated bounded batch reads the confirmed named outcome",90000);
  const continued=await input.store.transaction(db=>executions.get(db,key));assert.ok(continued);
  assert.deepEqual(continued.origin,{kind:"watch_repair",watchId:continuation.watchId,cycleId:continuation.cycleId});
  assert.equal((await input.store.transaction(db=>jobs.get(db,key.ownerId,key.jobId))).work,"watching_pr");
  return {kind:"passed",originalEffectActuallyInterrupted:true,automaticCleanupAndFullScope:true,interruptPreservedThroughConsent:true,
    exactNamedOperationCompleted:true,originalUnknownPreserved:true,realCustomReferenceReachedLaterModel:true,modelRequests:input.requests()-before,
    actualRootWatchReadsRetired:true,boundedOwnerBatches:2,zeroFeedbackRecoveryReturnedToWatch:true,
    actualToolProgressObserved:true,twoAuthenticatedObservers:true,midCommandJoin:true,disconnectPreservedRunning:true,abandonedPartialRetained:true,completionRemovedProvisional:true};
  });
}
