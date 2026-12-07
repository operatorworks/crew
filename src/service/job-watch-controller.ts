import { canonicalDigest } from "./canonical-json.ts";
import type { MemberStore } from "./store.ts";
import { type JobBrokerClient,BrokerClientRefused } from "./job-broker-client.ts";
import { brokerWatchTarget } from "./job-watch-broker-contract.ts";
import { JobWatch } from "./job-watch.ts";
import { maintenanceAdmissionOpen } from "./installation-maintenance.ts";
import { jobWatchKey } from "./job-watch-contract.ts";
import type { JobWatchTickResult } from "./job-watch-workflow-protocol.ts";
import type { z } from "zod";

type Store=Pick<MemberStore,"transaction">;
type Broker=Pick<JobBrokerClient,"watchDispatch"|"watchStatus"|"watchRetire"|"watchCancel">;

/** Every tick reconciles the saved read and its cleanup before reserving more
 * work. Waiting is a workflow timer; it holds no coding activity or model slot. */
export class JobWatchController {
  private readonly watches=new JobWatch();
  private readonly store:Store;
  private readonly broker:Broker;
  constructor(store:Store,broker:Broker){this.store=store;this.broker=broker;}
  async tick(input:unknown):Promise<JobWatchTickResult>{
    const key=jobWatchKey.parse(input),schedule=await this.store.transaction(db=>this.watches.schedule(db,key));
    const waiting=async(delayMs:number):Promise<JobWatchTickResult>=>({kind:"waiting",
      revision:(await this.store.transaction(db=>this.watches.get(db,key))).revision,delayMs:Math.max(250,Math.min(3600000,Math.ceil(delayMs)))});
    try{
      for(const target of await this.store.transaction(db=>this.watches.retirementTargets(db,key))){
        if(schedule.terminal)await this.broker.watchCancel(target);
        const result=await this.broker.watchRetire(target);
        if(result.kind!=="removed")return waiting(1000);
        await this.store.transaction(db=>this.watches.acknowledgeRetirement(db,{target,certificateDigest:result.certificateDigest}));
      }
      if(schedule.terminal)return {kind:"terminal",revision:(await this.store.transaction(db=>this.watches.get(db,key))).revision};
      let target:z.infer<typeof brokerWatchTarget>,result:Awaited<ReturnType<Broker["watchStatus"]>>;
      if(!await this.store.transaction(maintenanceAdmissionOpen)){
        // Complete an already dispatched read without calling the dispatch
        // endpoint, which could otherwise create a new physical attempt.
        const active=await this.store.transaction(async db=>{
          const watch=await this.watches.get(db,key);
          return watch.activeReadId===null?null:await this.watches.read(db,{...key,readId:watch.activeReadId});
        });
        if(active===null)return waiting(1000);
        target=brokerWatchTarget.parse({...key,readId:active.readId,sequence:active.sequence,
          requestDigest:active.requestDigest,registrationDigest:canonicalDigest(schedule.watch.registration)});
        result=await this.broker.watchStatus(target);
      }else{
        if(schedule.purpose==="repair_dispatch"){
          const admission=await this.store.transaction(db=>this.watches.admitLatestRead(db,key));
          if(!["fresh_read_required","not_due"].includes(admission.kind))return waiting(1000);
        }
        if(schedule.watch.activeReadId===null && Date.parse(schedule.at)>Date.now())return waiting(Date.parse(schedule.at)-Date.now());
        const reserved=await this.store.transaction(db=>this.watches.reserveRead(db,{...key,purpose:schedule.purpose}));
        if(reserved.kind!=="reserved")return waiting(1000);
        target=brokerWatchTarget.parse({...key,readId:reserved.read.readId,sequence:reserved.read.sequence,
          requestDigest:reserved.read.requestDigest,registrationDigest:canonicalDigest(schedule.watch.registration)});
        result=await this.broker.watchDispatch(target);
      }
      if(result.kind==="pending")return waiting(1000);
      if(result.kind!=="settled")throw new Error("A reserved watch read has no acknowledged observation");
      await this.store.transaction(db=>result.observation.kind==="complete"?
        this.watches.recordRead(db,{...key,readId:target.readId,collection:result.observation.collection}):
        this.watches.recordReadFailure(db,{...key,readId:target.readId,reason:result.observation.reason,retryAfterMs:result.observation.retryAfterMs}));
      const retired=await this.broker.watchRetire(target);
      if(retired.kind==="removed")await this.store.transaction(db=>this.watches.acknowledgeRetirement(db,{target,certificateDigest:retired.certificateDigest}));
      return waiting(250);
    }catch(error){
      if(error instanceof BrokerClientRefused && error.code==="broker_busy")return waiting(1000);
      throw error;
    }
  }
}
