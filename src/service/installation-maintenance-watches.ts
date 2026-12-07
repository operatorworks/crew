import { z } from "zod";
import type { MemberStore } from "./store.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import { JobWatch } from "./job-watch.ts";
import { completeWatchRead } from "./job-watch-completion.ts";
import { brokerWatchTarget } from "./job-watch-broker-contract.ts";
import { jobWatchKey } from "./job-watch-contract.ts";

type Store=Pick<MemberStore,"transaction">;
type Broker=Pick<JobBrokerClient,"watchStatus"|"watchRetire"|"watchCancel">;

/** One bounded operator drain step. Never dispatches a new watch read. Claimed
 * readers settle through their existing deadlines and status/retirement path. */
export async function drainMaintenanceWatches(input:{store:Store;broker:Broker;holdId:string}){
  const holdId=z.uuid().parse(input.holdId),watches=new JobWatch();
  const keys=await input.store.transaction(async db=>{
    if(!(await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE")).rowCount ||
      !(await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' AND hold_id=$1 FOR SHARE",[holdId])).rowCount)
      throw new Error("Watch drain requires the current active maintenance hold");
    const {rows}=await db.query(`SELECT DISTINCT w.owner_id AS "ownerId",w.job_id AS "jobId",w.watch_id AS "watchId"
      FROM birbcrew_ts.job_watch_reads r JOIN birbcrew_ts.job_watches w USING(watch_id)
      WHERE r.retirement_digest IS NULL ORDER BY "watchId" LIMIT 4`);
    return rows.map(row=>jobWatchKey.parse(row));
  });
  let interrupted=0;
  for(const key of keys){
    const targets=await input.store.transaction(async db=>{
      const {rows}=await db.query(`SELECT w.owner_id AS "ownerId",w.job_id AS "jobId",w.watch_id AS "watchId",r.read_id AS "readId",
        r.sequence::float8 AS sequence,r.request_digest AS "requestDigest",w.registration_digest AS "registrationDigest"
        FROM birbcrew_ts.job_watch_reads r JOIN birbcrew_ts.job_watches w USING(watch_id)
        WHERE w.watch_id=$1 AND r.retirement_digest IS NULL ORDER BY r.sequence LIMIT 4`,[key.watchId]);
      return rows.map(row=>brokerWatchTarget.parse(row));
    });
    for(const target of targets){
      const result=await input.store.transaction(db=>watches.interruptUnclaimedForMaintenance(db,{target,holdId}));
      if(result.kind==="interrupted")interrupted++;
      if(result.kind==="interrupted" || result.kind==="discarded")await input.broker.watchCancel(target);
      const status=await input.broker.watchStatus(target);
      if(status.kind!=="pending")await completeWatchRead({store:input.store,broker:input.broker,target,result:status});
    }
  }
  const remaining=await input.store.transaction(async db=>{
    const {rows:[row]}=await db.query(`SELECT (SELECT count(DISTINCT watch_id)::int FROM birbcrew_ts.job_watch_reads WHERE retirement_digest IS NULL) AS count,
      EXISTS(SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' AND hold_id=$1) AND
      EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active') AS held`,[holdId]);
    const value=z.strictObject({count:z.int().nonnegative(),held:z.boolean()}).parse(row);
    if(!value.held)throw new Error("Watch drain lost its maintenance hold");
    return value.count;
  });
  return {examined:keys.length,interrupted,remaining};
}
