import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { recoveryCardSchema } from "@birbcrew/client/contract";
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
import { codingJobWorkflowId } from "../../../src/service/job-workflow-protocol.ts";
import type { Client } from "@temporalio/client";
import { until } from "../delegation-control-fixture.mts";

export const linkedPrompt="fixture: explicitly authorize one separate operation after an unknown effect";
export const linkedCommand="if test ! -e linked-first-start; then touch linked-first-start; printf original >> linked-effects; trap '' TERM; while :; do sleep 1; done; fi; printf linked >> linked-effects; cat linked-effects";

/** Runs only inside the owned privileged fixture. All calls use the production
 * controller, SQL journal, private runtime, actual confined Pi and device auth. */
export async function linkedOperationJourney(input:{store:MemberStore;auth:DeviceAuth;bearer:string;ownerId:string;sourceJobId:string;
  runtime:JobRuntimeClient;temporal:Client;reconciler:JobReconciler;requests:()=>number}) {
  const jobs=new JobStore(),operations=new JobOperations(),executions=new JobExecutions(),key={ownerId:input.ownerId,jobId:randomUUID()};
  const source=await input.store.transaction(db=>jobs.get(db,key.ownerId,input.sourceJobId)),before=input.requests();
  await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.create(db,actor,source.memberId,{jobId:key.jobId,commandId:randomUUID(),title:"Separate operation",text:linkedPrompt}));
  await input.reconciler.flush();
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
  await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.admit(db,actor,key.jobId,{commandId:randomUUID(),action:{kind:"interrupt"}}));
  await input.reconciler.flush();
  const card=await until(async()=>input.store.transaction(async db=>{
    const {rows:[row]}=await db.query("SELECT body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL AND body->>'kind'='recovery'",[key.ownerId,key.jobId]);
    if(!row)return undefined;
    const card=recoveryCardSchema.parse(codingJson.read(row.body));return card.linkedScope.kind==="available" ? card : undefined;
  }),"Actual cleanup and complete review scope",60_000);
  assert.ok(card.linkedScope.kind==="available");assert.equal(card.operationId,original.operationId);assert.equal(card.terminationProven,true);
  const scope=await input.store.transaction(db=>new JobRecoveryScopes().get(db,{...key,artifactId:card.linkedScope.kind==="available" ? card.linkedScope.artifactId : ""}));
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
  await until(async()=>{
    const claim=await input.store.transaction(db=>executions.get(db,key));
    return claim?.generation===3 && claim.state.kind==="released" && input.requests()===before+2 || undefined;
  },"Actual named operation and later model continuation",90_000);
  const completed=await input.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:child.operationId}));
  assert.ok(completed.state.kind==="completed");assert.equal(completed.delivered,true);assert.equal(completed.generation,2);
  assert.equal(JSON.parse(completed.state.result.text).stdout.text,"originallinked");
  const retained=await input.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:original.operationId}));
  assert.deepEqual(retained.state,{kind:"uncertain",reason:"result_unproven"});assert.equal(retained.delivered,true);
  assert.equal(canonicalDigest(completed.input),original.inputDigest);
  const delivery=await input.store.transaction(db=>new JobLinkedResults().deliver(db,{...key,operationId:child.operationId}));
  assert.equal(delivery.reference.details.report.operationId,child.operationId);assert.equal(delivery.reference.details.report.outcome.kind,"completed");
  assert.equal(delivery.checkpoint.messages.filter(message=>message.role==="custom").length,1);
  assert.equal(delivery.checkpoint.messages.filter(message=>message.role==="toolResult").length,1);
  const stopped=randomUUID();await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.admit(db,actor,key.jobId,{commandId:stopped,action:{kind:"stop"}}));
  await input.reconciler.flush();await input.temporal.workflow.getHandle(codingJobWorkflowId(key.jobId)).result();
  assert.equal((await input.store.transaction(db=>jobs.receipt(db,key.ownerId,key.jobId,stopped))).outcome.kind,"applied");
  return {kind:"passed",originalEffectActuallyInterrupted:true,automaticCleanupAndFullScope:true,interruptPreservedThroughConsent:true,
    exactNamedOperationCompleted:true,originalUnknownPreserved:true,realCustomReferenceReachedLaterModel:true,modelRequests:input.requests()-before};
}
