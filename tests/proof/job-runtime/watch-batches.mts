import assert from "node:assert/strict";
import type { JobBrokerClient } from "../../../src/service/job-broker-client.ts";
import type { JobReconciler } from "../../../src/service/job-reconciliation.ts";
import type { MemberStore } from "../../../src/service/store.ts";
import type { PiProfile } from "../../../src/service/pi.ts";
import { JobWatch } from "../../../src/service/job-watch.ts";
import { JobWatchController } from "../../../src/service/job-watch-controller.ts";
import { until } from "../delegation-control-fixture.mts";

/** Owned offline readiness is controlled. Read claims, GH workers and their
 * retirement certificates come from the actual privileged broker. */
export async function driveOwnerWatchBatch(input:{store:MemberStore;broker:JobBrokerClient;reconciler:JobReconciler;
  ownerId:string;jobId:string;commandId:string;model:Pick<PiProfile["model"],"provider"|"id">}){
  const key={ownerId:input.ownerId,jobId:input.jobId},watches=new JobWatch();
  const watch=await input.store.transaction(db=>watches.register(db,key));assert.ok(watch);assert.equal(watch.lifecycle,"open");
  const watchKey={...key,watchId:watch.watchId},controller=new JobWatchController(input.store,input.broker);
  await input.store.transaction(db=>db.query(`INSERT INTO birbcrew_ts.model_readiness(profile_id,descriptor)
    SELECT profile,$3::jsonb FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2
    ON CONFLICT(profile_id) DO UPDATE SET descriptor=excluded.descriptor,checked_at=clock_timestamp()`,
  [key.ownerId,key.jobId,JSON.stringify({readiness:"ready",provider:input.model.provider,modelId:input.model.id})]));
  const cycle=await until(async()=>{
    await input.reconciler.flush();await controller.tick(watchKey);await input.reconciler.flush();
    const {rows:[row]}=await input.store.transaction(db=>db.query<{cycleId:string}>(`SELECT cycle_id AS "cycleId"
      FROM birbcrew_ts.job_watch_cycles WHERE watch_id=$1 AND cause_kind='owner_batch' AND cause_key=$2`,[watch.watchId,`owner:${input.commandId}`]));
    return row?await input.store.transaction(db=>watches.cycle(db,{...watchKey,cycleId:row.cycleId})):undefined;
  },"A fresh Root PR read admits the exact authenticated owner batch",60000);
  const {rows:[read]}=await input.store.transaction(db=>db.query<{retired:boolean;purpose:string}>(`SELECT r.purpose,
    claim.retired_at IS NOT NULL AND claim.certificate_digest=r.retirement_digest AS retired
    FROM birbcrew_ts.job_watch_reads r JOIN birbcrew_ts.job_watch_read_claims claim ON claim.read_id=r.read_id
    WHERE r.read_id=$1 AND r.watch_id=$2`,[cycle.readId,watch.watchId]));
  assert.equal(read?.purpose,"repair_dispatch");assert.equal(read?.retired,true);
  assert.equal(cycle.maxTokens,64000);assert.equal(cycle.maxTools,100);
  return {watchId:watch.watchId,cycleId:cycle.cycleId};
}
