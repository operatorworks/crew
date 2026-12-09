import { readFile,realpath } from "node:fs/promises";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";
import type { BrokerState } from "./job-broker-state.ts";
import type { BrokerDispatchOptions } from "./job-broker-dispatch.ts";
import type { BrokerCalls } from "./job-broker-calls.ts";
import { brokerRegistryIdentity,brokerScope } from "./job-broker-process-contract.ts";
import { brokerWatchTarget,brokerWatchWorkerInput,brokerWatchWorkerOutput,brokerWatchWorkerOutputMatches,brokerWatchPolicy } from "./job-watch-broker-contract.ts";
import { brokerWatchStatus,brokerWatchCoverageEntry } from "./job-watch-api-contract.ts";
import { brokerWatchAttempt } from "./job-watch-journal-contract.ts";
import { brokerWatchRemovalCertificate,brokerWatchUnclaimedCancellationReceipt } from "./job-watch-removal-contract.ts";
import { launchBrokerNative,requireProtectedBrokerProgram } from "./job-broker-native-launch.ts";
import { readBrokerNativeOutput } from "./job-broker-native-output.ts";
import { watchWorkerFrame } from "./job-broker-wire.ts";
import { BrokerRemovalSession,BrokerRemovalFailure } from "./job-broker-removal.ts";

type Target=z.infer<typeof brokerWatchTarget>;
type Journal=Awaited<ReturnType<BrokerState["openWatchJournal"]>>;
type Task={target:Target;cancellation:AbortController;child:ChildProcessWithoutNullStreams|null;native:ReturnType<typeof launchBrokerNative>|null;
  ready:ReturnType<typeof Promise.withResolvers<void>>;done:Promise<void>;release:()=>void;failed:boolean;session:BrokerRemovalSession|null};
const hold=()=>new BrokerStateRefused("broker_recovery_required"),same=(a:unknown,b:unknown)=>canonicalDigest(a)===canonicalDigest(b);
const conflict=()=>new BrokerStateRefused("broker_conflict");

/** Owns independent read processes through result acknowledgment and removal.
 * Every fresh fork needs a local journal permit and its own committed SQL claim.
 * Historical status and spent claims never enter the launch path. */
export class BrokerWatchDispatch {
  private readonly options:BrokerDispatchOptions;
  private readonly calls:BrokerCalls;
  private journal:Promise<Journal>|null=null;
  private readonly tasks=new Map<string,Task>();
  private readonly terminations=new Map<string,Promise<void>>();
  private admission=Promise.resolve();
  private cleanup=Promise.resolve();
  private closed=false;
  constructor(options:BrokerDispatchOptions,calls:BrokerCalls){
    if(process.getuid?.()!==0 || process.geteuid?.()!==0)throw hold();this.options=options;this.calls=calls;
  }
  private initialize(){
    if(!this.journal)this.journal=(async()=>{
      const identity=brokerRegistryIdentity.strip().parse(await this.options.state.snapshot());
      return this.options.state.openWatchJournal(await this.options.starts.inspectWatchFrontier(identity));
    })();return this.journal;
  }
  private serial<T>(run:()=>Promise<T>){const next=this.admission.then(run);this.admission=next.then(()=>{},()=>{});return next;}
  private retireSerial<T>(run:()=>Promise<T>){const next=this.cleanup.then(run);this.cleanup=next.then(()=>{},()=>{});return next;}
  private active(task:Task){if(this.closed || task.cancellation.signal.aborted)throw hold();}
  private retain(target:Target){
    const release=this.calls.acquireWorker();if(!release)throw new BrokerStateRefused("broker_busy");
    const task:Task={target,cancellation:new AbortController(),child:null,native:null,ready:Promise.withResolvers<void>(),done:Promise.resolve(),release,failed:false,session:null};
    task.ready.promise.catch(()=>{});this.tasks.set(target.readId,task);return task;
  }
  private async find(target:Target){
    const journal=await this.initialize(),saved=await journal.snapshot(),attempt=saved.slots.find(slot=>slot.attempt?.intent.target.readId===target.readId)?.attempt;
    if(attempt && !same(attempt.intent.target,target))throw conflict();return {journal,saved,attempt:attempt??null};
  }
  async preflight(){
    const config=this.options.configuration;
    if(process.versions.node!=="24.22.3" || await realpath(process.execPath)!==config.node)throw hold();
    await requireProtectedBrokerProgram(config.watchWorker,false);
    await this.options.starts.assertWatchControls();
    const journal=await this.initialize(),snapshot=await journal.snapshot();
    for(const slot of snapshot.slots)if(slot.attempt && !this.tasks.has(slot.attempt.intent.target.readId)){
      const task=this.retain(slot.attempt.intent.target);task.ready.resolve();
      if(slot.attempt.phase.kind!=="completed")await this.settleInterrupted(task.target);
    }
  }
  async coverage(){
    if(!this.journal)return [];
    const journal=await this.journal,snapshot=await journal.snapshot();
    return snapshot.slots.flatMap(slot=>{
      if(!slot.attempt)return [];
      const {intent,phase,physical}=slot.attempt,launch=phase.kind==="interrupted"?phase.launch:phase;
      const scope="handle" in launch?brokerScope.parse({attemptId:intent.target.readId,bootId:launch.handle.supervisor.bootId,
        credentialUid:launch.handle.credentialUid,cgroupInode:launch.handle.cgroupInode}):phase.kind==="interrupted"?phase.scope:null;
      return [brokerWatchCoverageEntry.parse({target:intent.target,slot:slot.slot,epoch:slot.epoch,phase:phase.kind,physical:scope,
        removed:physical?.kind==="removed",cleanupFailed:this.tasks.get(intent.target.readId)?.failed??false})];
    });
  }
  async status(input:unknown):Promise<z.infer<typeof brokerWatchStatus>>{
    const target=brokerWatchTarget.parse(input),{saved,attempt}=await this.find(target);
    if(attempt){
      if(attempt.phase.kind==="completed")return {kind:"settled",target,observation:attempt.phase.output.observation};
      if(attempt.phase.kind==="interrupted" && (attempt.phase.death!==null || !("handle" in attempt.phase.launch)))return {kind:"settled",target,
        observation:{kind:"deferred",reason:"github_unavailable",retryAfterMs:0}};
      return {kind:"pending",target};
    }
    const inspection=await this.options.starts.inspectWatchRead({target,identity:saved.identity});
    if(inspection.claim && inspection.retirement){
      const slot=saved.slots[inspection.claim.slot];
      if(!slot || slot.epoch<inspection.claim.epoch || slot.epoch===inspection.claim.epoch && slot.attempt!==null)throw hold();
      return {kind:"removed",target,certificateDigest:inspection.retirement.certificateDigest};
    }
    if(inspection.state==="discarded" && inspection.claim===null && !this.tasks.has(target.readId)){
      // No live local permit or attempt remains; SQL cancellation is permanent.
      // Preserve a prior acknowledgment when the bounded local slot was reused.
      const receipt=brokerWatchUnclaimedCancellationReceipt.parse({version:1,kind:"unclaimed_cancelled",target,identity:saved.identity,state:"discarded"});
      return {kind:"removed",target,certificateDigest:inspection.acknowledgedRetirementDigest??canonicalDigest(receipt)};
    }
    return {kind:"pending",target};
  }
  async dispatch(input:unknown){
    const target=brokerWatchTarget.parse(input);
    const task=await this.serial(async()=>{
      if(this.closed)throw hold();
      const prior=this.tasks.get(target.readId);if(prior){if(!same(prior.target,target))throw conflict();return prior;}
      const {attempt,saved}=await this.find(target);if(attempt)return null;
      const material=await this.options.starts.inspectWatchRead({target,identity:saved.identity});
      if(material.state!=="reserved")return null;
      const task=this.retain(target);task.done=this.run(task);task.done.catch(()=>{task.failed=true;});return task;
    });
    if(task)await task.ready.promise;return this.status(target);
  }
  private async run(task:Task){
    const {starts,workspaces,processes,credentials,configuration}=this.options,journal=await this.initialize();let reserved=false,reservationAttempted=false;
    try{
      const snapshot=await journal.snapshot(),material=await starts.inspectWatchRead({target:task.target,identity:snapshot.identity});this.active(task);
      if(material.claim || !material.startEligible || material.request===null)throw hold();
      const lease=await workspaces.allocateBroker(task.target.jobId);this.active(task);
      if(lease.credentialUid!==configuration.credentialUid || lease.credentialGid!==configuration.credentialGid)throw hold();
      reservationAttempted=true;
      const retained=await journal.reserve({target:task.target,registration:material.registration,lease,
        bootId:(await readFile("/proc/sys/kernel/random/boot_id","utf8")).trim(),createdAt:new Date().toISOString()});
      reserved=true;task.ready.resolve();
      if(retained.kind!=="reserved")return;
      task.native=await this.serial(async()=>{
        this.active(task);await journal.begin(retained.permit);this.active(task);
        return launchBrokerNative({task,attemptId:task.target.readId,jobId:task.target.jobId,configuration,worker:configuration.watchWorker,lease,mode:"read_only",
          recordExit:exit=>journal.recordExit(task.target,exit)});
      });
      const handle=await processes.observeReady(await task.native.ready,{lease,mode:"read_only"});this.active(task);
      const gated=await journal.retainHandle(task.target,handle);if(gated.phase.kind!=="gated")throw hold();
      const decision=await starts.claimWatchRead(gated.phase.claim);this.active(task);
      await journal.spend(task.target,decision);this.active(task);
      const input=brokerWatchWorkerInput.parse({claim:gated.phase.claim,request:material.request,credentials:await credentials.loadWatch()});this.active(task);
      task.native.child.stdin.write(handle.nonce+"\n");
      await pipeline(Readable.from(watchWorkerFrame(input)),task.native.child.stdin,{signal:task.cancellation.signal});
      const exit=await task.native.closed;if(exit.code!==0 || exit.signal!==null)throw hold();
      const death=await processes.proveDeath(handle);
      const bytes=await readBrokerNativeOutput({lease,attemptId:task.target.readId,maximumBytes:brokerWatchPolicy.outputBytes,
        signal:task.cancellation.signal,cleanupFailed:()=>{task.failed=true;}});
      const output=brokerWatchWorkerOutput.parse(JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes.bytes)));
      if(!brokerWatchWorkerOutputMatches(input,output))throw hold();
      await journal.complete(task.target,{death,output});
    }catch(error){
      if(!reserved){if(!reservationAttempted){this.tasks.delete(task.target.readId);task.release();}else task.failed=true;task.ready.reject(error);throw error;}
      await journal.interrupt(task.target);
    }finally{
      task.child?.stdin.destroy();task.child?.kill("SIGKILL");
      if(task.native)try{await task.native.closed;}catch{task.failed=true;}
      if(reserved)await this.settleInterrupted(task.target);
    }
  }
  private settleInterrupted(target:Target){
    const prior=this.terminations.get(target.readId);if(prior)return prior;
    const next=this.terminateInterrupted(target);this.terminations.set(target.readId,next);
    void next.finally(()=>{if(this.terminations.get(target.readId)===next)this.terminations.delete(target.readId);}).catch(()=>{});return next;
  }
  private async terminateInterrupted(target:Target){
    const {journal,attempt}=await this.find(target);if(!attempt || attempt.phase.kind==="completed" || attempt.physical!==null)return;
    const interrupted=await journal.interrupt(target);if(interrupted.phase.kind!=="interrupted")throw hold();
    if(interrupted.phase.death!==null)return;
    const {launch}=interrupted.phase;
    if("handle" in launch){
      await journal.recordDeath(target,await this.options.processes.terminate(launch.handle));return;
    }
    let scope=interrupted.phase.scope;
    if(!scope && launch.kind==="launching"){
      const found=(await this.options.processes.inventory()).find(value=>value.attemptId===target.readId);
      if(found){scope=await this.options.processes.discoverScope({attemptId:found.attemptId,cgroupInode:found.cgroupInode});await journal.discovered(target,scope);}
    }
    if(scope)await journal.recordDeath(target,await this.options.processes.terminateDiscovered(scope));
  }
  async cancel(input:unknown){
    const target=brokerWatchTarget.parse(input),task=await this.serial(async()=>{
      const task=this.tasks.get(target.readId);if(task){if(!same(task.target,target))throw conflict();task.cancellation.abort();task.child?.stdin.destroy();task.child?.kill("SIGKILL");}return task;
    });
    if(task)await task.done;
    await this.settleInterrupted(target);return this.status(target);
  }
  async retire(input:unknown){
    const target=brokerWatchTarget.parse(input);
    return this.retireSerial(async()=>{
      const task=this.tasks.get(target.readId);if(task)await task.done;
      const {journal,saved,attempt}=await this.find(target);if(!attempt)return this.status(target);
      if(!task)throw hold();
      const inspection=await this.options.starts.inspectWatchRead({target,identity:saved.identity});
      if(inspection.state==="reserved")return this.status(target);
      try{
        if(task.session){await task.session.close();task.session=null;}
        let certificate:z.infer<typeof brokerWatchRemovalCertificate>;
        if(attempt.physical===null){
          const authority={inspectionDigest:canonicalDigest(inspection),acknowledgmentDigest:inspection.observationDigest,
            claimDigest:inspection.claim===null?null:canonicalDigest(inspection.claim)};
          const partial=attempt.phase.kind==="interrupted" && !("handle" in attempt.phase.launch);
          if(partial && inspection.claim!==null)throw hold();
          const prepared=partial?await BrokerRemovalSession.prepareWatchUnclaimed({cgroupRoot:this.options.configuration.cgroupRoot,
            processes:this.options.processes,attempt,authority:{...authority,claimDigest:null}}):
            await BrokerRemovalSession.prepareWatch({cgroupRoot:this.options.configuration.cgroupRoot,processes:this.options.processes,attempt,authority});
          task.session=prepared.session;await journal.beginRemoval({target,inspection,plan:prepared.plan});
          try{
            if(prepared.plan.version===2)await task.session.removeWatchUnclaimed({plan:prepared.plan,processes:this.options.processes});
            else await task.session.remove({plan:prepared.plan,processes:this.options.processes});
          }finally{await task.session.close();task.session=null;}
          const body={version:prepared.plan.version,plan:prepared.plan,absent:{scope:true,home:true,tmp:true,output:true}};
          certificate=brokerWatchRemovalCertificate.parse({...body,evidenceDigest:canonicalDigest(body)});
          await journal.finishRemoval({target,certificate});
        }else{
          const plan=attempt.physical.kind==="removed"?attempt.physical.certificate.plan:attempt.physical.plan;
          task.session=plan.version===2?await BrokerRemovalSession.resumeWatchUnclaimed({cgroupRoot:this.options.configuration.cgroupRoot,plan}):
            await BrokerRemovalSession.resume({cgroupRoot:this.options.configuration.cgroupRoot,plan});
          try{
            if(attempt.physical.kind==="removed")await task.session.assertAbsent();
            else if(plan.version===2)await task.session.removeWatchUnclaimed({plan,processes:this.options.processes});
            else await task.session.remove({plan,processes:this.options.processes});
          }finally{await task.session.close();task.session=null;}
          const body={version:plan.version,plan,absent:{scope:true,home:true,tmp:true,output:true}};
          certificate=brokerWatchRemovalCertificate.parse({...body,evidenceDigest:canonicalDigest(body)});
          await journal.finishRemoval({target,certificate});
        }
        const retired=inspection.claim===null?inspection:await this.options.starts.retireWatchRead({claim:inspection.claim,
          certificateDigest:canonicalDigest(certificate),acknowledgmentDigest:inspection.observationDigest});
        await journal.release({target,inspection:retired});this.tasks.delete(target.readId);task.release();
        return {kind:"removed" as const,target,certificateDigest:canonicalDigest(certificate)};
      }catch(error){if(error instanceof BrokerRemovalFailure)task.session=error.session;task.failed=true;throw hold();}
    });
  }
  stopAdmission(){this.closed=true;for(const task of this.tasks.values()){task.cancellation.abort();task.child?.stdin.destroy();task.child?.kill("SIGKILL");}}
  async shutdown(){
    this.stopAdmission();const results=await Promise.allSettled([...this.tasks.values()].map(task=>this.cancel(task.target)));
    if(results.some(result=>result.status==="rejected"))throw hold();
  }
}
