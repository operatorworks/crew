import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { contentText, fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import type { MemberStore } from "../../../src/service/store.ts";
import type { DeviceAuth } from "../../../src/service/device-auth.ts";
import type { JobReconciler } from "../../../src/service/job-reconciliation.ts";
import type { JobRuntimeClient } from "../../../src/service/job-runtime-client.ts";
import { JobStore } from "../../../src/service/job-store.ts";
import { InstallationMaintenance } from "../../../src/service/installation-maintenance.ts";
import { runtimeCoverageHasNoJobWriters } from "../../../src/service/job-runtime-api-contract.ts";
import { until } from "../delegation-control-fixture.mts";
import { maintenanceJourneyEvidence } from "./maintenance-journey-contract.mts";

export const maintenancePrompt="fixture: preserve owner intent during installation maintenance";
const callId="native-maintenance-never-started",observed=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
let responseHeld=false;
const releasedInterruption=z.strictObject({operation_id:z.uuid(),attempt_id:z.uuid(),generation:z.int().positive(),
  state:z.strictObject({kind:z.literal("cancelled"),reason:z.literal("installation_maintenance")}),
  physical_start_nonce:z.null(),hold_id:z.uuid(),execution:z.literal("released")});
export function maintenanceNativeMessage(context:Context){
  const result=context.messages.find(message=>message.role==="toolResult" && message.toolCallId===callId);
  if(result){assert.ok(result.role==="toolResult" && result.isError);assert.match(contentText(result.content),/installation maintenance/);
    return fauxAssistantMessage("The proposed command was not dispatched. Its intent has been reconciled; leave the existing workspace unchanged.");}
  return fauxAssistantMessage([fauxToolCall("run_command",{command:"printf unexpected > maintenance-should-not-exist",purpose:"test"},{id:callId})],{stopReason:"toolUse"});
}
export function holdMaintenanceResponse(emit:()=>void){
  assert.equal(responseHeld,false);responseHeld=true;observed.resolve();void release.promise.then(emit);
}

/** Actual confined Native response, SQL, privileged runtime inventory and
 * teardown. The command must never acquire a nonce or a physical attempt. */
export async function maintenanceCodingJourney(input:{pool:Pool;store:MemberStore;auth:DeviceAuth;bearer:string;
  ownerId:string;jobId:string;runtime:JobRuntimeClient;reconciler:JobReconciler;requests():number;
  admission:{kind:"ordinary"}|{kind:"watched";prepareBatch(commandId:string):Promise<unknown>}}){
  const jobs=new JobStore(),maintenance=new InstallationMaintenance(input.pool),before=input.requests();
  const key={ownerId:input.ownerId,jobId:input.jobId},holdId=randomUUID(),commandId=randomUUID();let held=false;
  try{
    await input.auth.within(`Bearer ${input.bearer}`,(db,actor)=>jobs.admit(db,actor,input.jobId,
      {commandId,action:{kind:"message",text:maintenancePrompt}}));
    if(input.admission.kind==="watched")await input.admission.prepareBatch(commandId);
    await input.reconciler.flush();
    await until(async()=>responseHeld?true:undefined,"Owned maintenance Native request reached its provider",60000);
    await observed.promise;await maintenance.begin({holdId,purpose:"backup"});held=true;release.resolve();
    const operation=await until(async()=>{
      const {rows:[row]}=await input.pool.query(`SELECT o.operation_id,o.attempt_id,o.generation::float8 AS generation,
        o.state,o.physical_start_nonce,i.hold_id,e.state->>'kind' AS execution
        FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.maintenance_operation_interruptions i USING(operation_id)
        JOIN birbcrew_ts.job_executions e ON e.job_id=o.job_id AND e.generation=o.generation
        WHERE o.job_id=$1 AND o.native_call_id=$2`,[input.jobId,callId]);
      return row?.execution==="released"?releasedInterruption.parse(row):undefined;
    },"Maintenance cancelled and genuinely released the owned Native execution",60000);
    assert.deepEqual(operation.state,{kind:"cancelled",reason:"installation_maintenance"});
    assert.equal(operation.hold_id,holdId);assert.equal(operation.physical_start_nonce,null);assert.equal(input.requests(),before+1);
    assert.equal((await input.store.transaction(db=>jobs.get(db,input.ownerId,input.jobId))).desired,"running");
    assert.equal((await maintenance.status()).phase,"held");
    const inventory=await input.runtime.inventory();
    assert.equal(inventory.registry.attempts.some(attempt=>attempt.attemptId===operation.attempt_id),false);
    assert.equal(runtimeCoverageHasNoJobWriters(inventory,{jobId:input.jobId,generation:operation.generation}),true);
    assert.equal(Number((await input.pool.query("SELECT count(*) FROM birbcrew_ts.job_execution_slots WHERE job_id=$1",[input.jobId])).rows[0].count),0);
    await maintenance.release(holdId);held=false;await input.reconciler.flush();
    await until(async()=>input.requests()===before+2 && !(await input.pool.query(
      "SELECT 1 FROM birbcrew_ts.job_execution_slots WHERE job_id=$1",[input.jobId])).rowCount?true:undefined,
      "One model reconciliation after maintenance leaves the command undispatched",60000);
    const after=await input.runtime.inventory();assert.equal(after.registry.attempts.some(attempt=>attempt.attemptId===operation.attempt_id),false);
    return maintenanceJourneyEvidence.parse({actualNativeResponseHeld:true,actualSqlMaintenanceAttribution:true,actualRuntimeAttemptAbsent:true,
      actualRootScopeQuiesced:true,actualSlotReleased:true,ownerDesiredPreserved:true,oneExplicitModelReconciliation:true,commandLaunches:0});
  }finally{release.resolve();if(held)await maintenance.release(holdId);}
}
