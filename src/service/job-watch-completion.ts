import type { z } from "zod";
import type { MemberStore } from "./store.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import type { brokerWatchTarget } from "./job-watch-broker-contract.ts";
import type { brokerWatchStatus } from "./job-watch-api-contract.ts";
import { JobWatch } from "./job-watch.ts";

/** Commit the observation before Root retirement, then retain its actual
 * removal acknowledgment. This path has no reservation or dispatch capability. */
export async function completeWatchRead(input:{store:Pick<MemberStore,"transaction">;broker:Pick<JobBrokerClient,"watchRetire">;
  target:z.infer<typeof brokerWatchTarget>;result:Exclude<z.infer<typeof brokerWatchStatus>,{kind:"pending"}>;watches?:JobWatch}){
  const {store,broker,target,result}=input,watches=input.watches??new JobWatch();
  if(result.kind==="settled")await store.transaction(db=>result.observation.kind==="complete"?
    watches.recordRead(db,{ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId,readId:target.readId,collection:result.observation.collection}):
    watches.recordReadFailure(db,{ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId,readId:target.readId,
      reason:result.observation.reason,retryAfterMs:result.observation.retryAfterMs}));
  const retired=result.kind==="removed"?result:await broker.watchRetire(target);
  if(retired.kind!=="removed")return false;
  await store.transaction(db=>watches.acknowledgeRetirement(db,{target,certificateDigest:retired.certificateDigest}));
  return true;
}
