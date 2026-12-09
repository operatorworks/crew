import type { Client } from "@temporalio/client";
import type { MemberStore } from "./store.ts";
import { maintenanceAdmissionOpen } from "./installation-maintenance.ts";
import { jobWatchInput,jobWatchQueue,jobWatchWakeSignal,jobWatchWorkflowId } from "./job-watch-workflow-protocol.ts";
import { JobWatch } from "./job-watch.ts";
import type { z } from "zod";
import { jobWakeRevision } from "./job-workflow-protocol.ts";

const wakeup=jobWatchInput.omit({wakeRevision:true}).extend({revision:jobWakeRevision});
type Wakeup=z.infer<typeof wakeup>;
export function temporalJobWatchWake(client:Client){
  return async({ownerId,jobId,watchId,revision}:Wakeup)=>{
    await client.workflow.signalWithStart("codingWatch",{workflowId:jobWatchWorkflowId(watchId),taskQueue:jobWatchQueue,
      args:[{ownerId,jobId,watchId,wakeRevision:revision}],signal:jobWatchWakeSignal,signalArgs:[revision],
      workflowIdReusePolicy:"ALLOW_DUPLICATE_FAILED_ONLY"});
  };
}
export class JobWatchReconciler {
  private readonly store:Pick<MemberStore,"transaction">;
  private readonly send:(input:Wakeup)=>Promise<void>;
  private cursor:string|null=null;
  constructor(store:Pick<MemberStore,"transaction">,send:(input:Wakeup)=>Promise<void>){this.store=store;this.send=send;}
  private acknowledge(row:Wakeup){return this.store.transaction(async db=>{
    const result=await db.query(`DELETE FROM birbcrew_ts.job_watch_wakeups WHERE watch_id=$1 AND revision=$2`,[row.watchId,row.revision]);return result.rowCount??0;
  });}
  private settled(row:Wakeup){return this.store.transaction(async db=>{
    const watches=new JobWatch(),watch=await watches.get(db,{ownerId:row.ownerId,jobId:row.jobId,watchId:row.watchId});
    return watch.lifecycle!=="open" && watch.activeReadId===null && (await watches.retirementTargets(db,{ownerId:row.ownerId,jobId:row.jobId,watchId:row.watchId})).length===0;
  });}
  async flush(){
    const rows=await this.store.transaction(async db=>{
      const {rows:[control]}=await db.query("SELECT phase FROM birbcrew_ts.recovery_control WHERE singleton");if(control?.phase!=="active" || !await maintenanceAdmissionOpen(db))return [];
      const {rows}=await db.query(`SELECT owner_id AS "ownerId",job_id AS "jobId",watch_id AS "watchId",revision::float8 AS revision
        FROM birbcrew_ts.job_watch_wakeups ORDER BY (watch_id>$1::uuid) DESC NULLS LAST,watch_id LIMIT 64`,[this.cursor]);return rows.map(row=>wakeup.parse(row));
    });
    let acknowledged=0,unavailable=0;
    for(const row of rows){
      this.cursor=row.watchId;
      try{if(!await this.settled(row))await this.send(row);acknowledged+=await this.acknowledge(row);}
      catch{if(await this.settled(row).catch(()=>false))acknowledged+=await this.acknowledge(row);else unavailable++;}
    }
    return {attempted:rows.length,acknowledged,unavailable};
  }
}
