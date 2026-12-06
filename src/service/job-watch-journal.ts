import { constants } from "node:fs";
import { lstat, open, rename, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";
import { brokerRegistryIdentity, brokerHandle, brokerExit, brokerDeath, brokerScope } from "./job-broker-process-contract.ts";
import { brokerWatchTarget, brokerWatchWorkerOutput } from "./job-watch-broker-contract.ts";
import { brokerWatchFrontier, brokerWatchReservation, brokerWatchAttempt, brokerWatchJournal } from "./job-watch-journal-contract.ts";
import { brokerWatchStartDecision,brokerWatchInspection } from "./job-watch-start-contract.ts";
import { brokerWatchRemovalPlan,brokerWatchRemovalCertificate } from "./job-watch-removal-contract.ts";

type Journal=z.infer<typeof brokerWatchJournal>;
type Attempt=z.infer<typeof brokerWatchAttempt>;
type Serial=<T>(operation:()=>Promise<T>)=>Promise<T>;
type Permit={readonly readId:string};
const hold=()=>new BrokerStateRefused("broker_recovery_required"),conflict=()=>new BrokerStateRefused("broker_conflict");
const same=(left:unknown,right:unknown)=>canonicalDigest(left)===canonicalDigest(right);
const missing=(error:unknown)=>error instanceof Error && "code" in error && error.code==="ENOENT";
const maximumBytes=20*1024**2,pending=".watch-next",committed="watch.json",marker="watch-instance.json";

/** Uses the owning BrokerState's inherited directory lock and serial writer.
 * Its four current slots retain no historical poll bodies or credentials.
 * Only reserve's in-memory permit can cross reserved -> launching. */
export class BrokerWatchJournal {
  private readonly root:string;
  private readonly serial:Serial;
  private value:Journal;
  private broken=false;
  private readonly permits=new WeakMap<Permit,string>();
  private constructor(input:{root:string;serial:Serial;identity:z.infer<typeof brokerRegistryIdentity>}) {
    this.root=input.root;this.serial=input.serial;
    this.value=brokerWatchJournal.parse({version:1,identity:input.identity,revision:0,
      slots:Array.from({length:4},(_,slot)=>({slot,epoch:0,attempt:null}))});
  }
  static async open(input:{root:string;serial:Serial;identity:z.infer<typeof brokerRegistryIdentity>;frontier:unknown}) {
    const frontier=brokerWatchFrontier.parse(input.frontier),journal=new BrokerWatchJournal(input);
    if(!same(brokerRegistryIdentity.strip().parse(frontier),input.identity))throw hold();
    let savedMarker:unknown;
    try {savedMarker=await journal.read(marker);}
    catch(error){
      if(!missing(error) || frontier.slots.some(slot=>slot.epoch!==0))throw hold();
      for(const name of [committed,pending]){
        try {await lstat(join(input.root,name));throw hold();}catch(error){if(!missing(error))throw error;}
      }
      await journal.writeNew(marker,JSON.stringify(input.identity));
      await journal.writeNew(committed,JSON.stringify(journal.value));
      return journal;
    }
    if(!same(brokerRegistryIdentity.parse(savedMarker),input.identity))throw hold();
    journal.value=brokerWatchJournal.parse(await journal.read(committed));
    if(!same(journal.value.identity,input.identity))throw hold();
    for(const slot of frontier.slots){
      const local=journal.value.slots[slot.slot];
      if(!local || local.epoch<slot.epoch || slot.claim!==null && slot.retirement===null &&
        (!local.attempt || !same(local.attempt.intent.target,slot.claim.target)))throw hold();
      if(slot.claim!==null && slot.retirement===null && local.attempt){
        const phase=local.attempt.phase,launch=phase.kind==="interrupted"?phase.launch:phase;
        if(!("claim" in launch) || !same(launch.claim,slot.claim))throw hold();
      }
    }
    try {await journal.readBytes(pending,true);await unlink(join(input.root,pending));await journal.sync();}
    catch(error){if(!missing(error))throw hold();}
    await journal.persist({...journal.value,slots:journal.value.slots.map(slot=>{
      if(!slot.attempt || slot.attempt.phase.kind==="completed" || slot.attempt.phase.kind==="interrupted")return slot;
      return {...slot,attempt:{...slot.attempt,phase:{kind:"interrupted",launch:slot.attempt.phase,scope:null,death:null}}};
    })});
    return journal;
  }
  private async readBytes(name:string,allowEmpty=false):Promise<Buffer> {
    const path=join(this.root,name),file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before=await file.stat({bigint:true});
      if(!before.isFile() || before.uid!==BigInt(process.getuid?.()??-1) || before.nlink!==1n || (before.mode&0o7777n)!==0o600n ||
        before.size<(allowEmpty?0n:1n) || before.size>BigInt(maximumBytes))throw hold();
      const bytes=await file.readFile(),after=await file.stat({bigint:true}),named=await lstat(path,{bigint:true});
      if(bytes.length!==Number(before.size) || after.ctimeNs!==before.ctimeNs || after.mtimeNs!==before.mtimeNs || after.size!==before.size ||
        after.nlink!==1n || named.dev!==before.dev || named.ino!==before.ino || named.ctimeNs!==before.ctimeNs)throw hold();
      return bytes;
    }finally{await file.close();}
  }
  private async read(name:string):Promise<unknown>{return JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await this.readBytes(name)));}
  private async sync(){const file=await open(this.root,constants.O_RDONLY|constants.O_DIRECTORY);try{await file.sync();}finally{await file.close();}}
  private async writeNew(name:string,bytes:string){
    const file=await open(join(this.root,name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}await this.sync();
  }
  private async verify(){
    try{if(this.broken || !same(await this.read(marker),this.value.identity) || !same(await this.read(committed),this.value))throw hold();}
    catch{this.broken=true;throw hold();}
  }
  private async persist(input:Journal){
    if(this.broken || input.revision!==this.value.revision)throw hold();
    const next=brokerWatchJournal.parse({...input,revision:input.revision+1}),free=await statfs(this.root,{bigint:true});
    if(free.bavail*free.bsize<64n*1024n**2n || free.ffree<2n)throw new BrokerStateRefused("broker_capacity");
    try{
      await this.verify();await this.writeNew(pending,JSON.stringify(next));await rename(join(this.root,pending),join(this.root,committed));await this.sync();
      this.value=next;
    }catch{this.broken=true;throw hold();}
  }
  private find(input:unknown){
    const target=brokerWatchTarget.parse(input),slot=this.value.slots.find(slot=>slot.attempt && same(slot.attempt.intent.target,target));
    if(!slot?.attempt)throw conflict();return {slot,attempt:slot.attempt};
  }
  private async replace(attempt:Attempt){
    const parsed=brokerWatchAttempt.parse(attempt),found=this.find(parsed.intent.target);
    if(!same(found.attempt.intent,parsed.intent))throw conflict();
    await this.persist({...this.value,slots:this.value.slots.map(slot=>slot.slot===parsed.intent.slot?{...slot,attempt:parsed}:slot)});
    return structuredClone(parsed);
  }
  snapshot(){return this.serial(async()=>{await this.verify();return structuredClone(this.value);});}
  reserve(input:unknown){return this.serial(async()=>{
    await this.verify();const proposed=brokerWatchReservation.parse(input);
    const existing=this.value.slots.find(slot=>slot.attempt?.intent.target.watchId===proposed.target.watchId);
    if(existing?.attempt){
      if(!same(existing.attempt.intent.target,proposed.target))throw conflict();
      return {kind:"existing",attempt:structuredClone(existing.attempt)} as const;
    }
    const slot=this.value.slots.find(slot=>slot.attempt===null && slot.epoch<Number.MAX_SAFE_INTEGER);
    if(!slot)throw new BrokerStateRefused("broker_busy");
    const attempt=brokerWatchAttempt.parse({intent:{...proposed,slot:slot.slot,epoch:slot.epoch+1},phase:{kind:"reserved"},exit:null,physical:null});
    await this.persist({...this.value,slots:this.value.slots.map(value=>value.slot===slot.slot?{...value,epoch:attempt.intent.epoch,attempt}:value)});
    const permit:Permit={readId:attempt.intent.target.readId};this.permits.set(permit,canonicalDigest(attempt.intent));
    return {kind:"reserved",attempt:structuredClone(attempt),permit} as const;
  });}
  begin(permit:Permit){return this.serial(async()=>{
    await this.verify();const digest=this.permits.get(permit);this.permits.delete(permit);
    const attempt=this.value.slots.find(slot=>slot.attempt?.intent.target.readId===permit.readId)?.attempt;
    if(!attempt || !digest || canonicalDigest(attempt.intent)!==digest || attempt.phase.kind!=="reserved")throw hold();
    return this.replace({...attempt,phase:{kind:"launching"}});
  });}
  retainHandle(target:unknown,input:unknown){return this.serial(async()=>{
    await this.verify();const {attempt}=this.find(target),handle=brokerHandle.parse(input);
    if(attempt.phase.kind!=="launching")throw hold();
    const claim={version:1 as const,target:attempt.intent.target,identity:this.value.identity,slot:attempt.intent.slot,epoch:attempt.intent.epoch,
      nonce:handle.nonce,handleDigest:canonicalDigest(handle)};
    return this.replace({...attempt,phase:{kind:"gated",handle,claim}});
  });}
  spend(target:unknown,input:unknown){return this.serial(async()=>{
    await this.verify();const {attempt}=this.find(target),decision=brokerWatchStartDecision.parse(input);
    if(attempt.phase.kind!=="gated" || decision.kind!=="claimed" || !same(attempt.phase.claim,decision.claim))throw hold();
    return this.replace({...attempt,phase:{...attempt.phase,kind:"spent",claimedAt:decision.claimedAt}});
  });}
  recordExit(target:unknown,input:unknown){return this.serial(async()=>{
    await this.verify();const {attempt}=this.find(target),exit=brokerExit.nullable().parse(input);
    if(attempt.exit!==null && !same(attempt.exit,exit))throw hold();return this.replace({...attempt,exit});
  });}
  complete(target:unknown,input:unknown){return this.serial(async()=>{
    await this.verify();const {attempt}=this.find(target),result=z.strictObject({death:brokerDeath,output:brokerWatchWorkerOutput}).parse(input);
    if(attempt.phase.kind!=="spent" || attempt.exit?.kind!=="exit" || attempt.exit.code!==0)throw hold();
    return this.replace({...attempt,phase:{...attempt.phase,...result,kind:"completed"}});
  });}
  interrupt(target:unknown){return this.serial(async()=>{
    await this.verify();const {attempt}=this.find(target);
    if(attempt.phase.kind==="completed" || attempt.phase.kind==="interrupted")return structuredClone(attempt);
    return this.replace({...attempt,phase:{kind:"interrupted",launch:attempt.phase,scope:null,death:null}});
  });}
  discovered(target:unknown,input:unknown){return this.serial(async()=>{
    await this.verify();const {attempt}=this.find(target),scope=brokerScope.parse(input);
    if(attempt.phase.kind!=="interrupted" || attempt.phase.launch.kind!=="launching" || attempt.phase.scope && !same(attempt.phase.scope,scope))throw hold();
    return this.replace({...attempt,phase:{...attempt.phase,scope}});
  });}
  recordDeath(target:unknown,input:unknown){return this.serial(async()=>{
    await this.verify();const {attempt}=this.find(target),death=brokerDeath.parse(input);
    if(attempt.phase.kind!=="interrupted" || attempt.phase.death && !same(attempt.phase.death,death))throw hold();
    return this.replace({...attempt,phase:{...attempt.phase,death}});
  });}
  private acknowledged(attempt:Attempt,inspection:z.infer<typeof brokerWatchInspection>){
    if(!same(inspection.target,attempt.intent.target) || !same(inspection.identity,this.value.identity) ||
      !same(inspection.registration,attempt.intent.registration) || inspection.state==="reserved")throw hold();
    const phase=attempt.phase,launch=phase.kind==="interrupted"?phase.launch:phase;
    if(phase.kind!=="completed" && phase.kind!=="interrupted")throw hold();
    if(inspection.claim!==null){if(!("claim" in launch) || !same(inspection.claim,launch.claim))throw hold();}
    else if(phase.kind==="completed" || launch.kind==="spent")throw hold();
    if(inspection.state==="discarded" && inspection.observationDigest===null)return;
    const observation=phase.kind==="completed"?phase.output.observation:{kind:"deferred",reason:"github_unavailable",retryAfterMs:0} as const;
    const expected=observation.kind==="complete"?canonicalDigest(observation.collection):canonicalDigest({reason:observation.reason,retryAfterMs:observation.retryAfterMs});
    if(inspection.observationDigest!==expected || (phase.kind==="interrupted" && inspection.state!=="discarded"))throw hold();
  }
  beginRemoval(input:unknown){return this.serial(async()=>{
    if(process.getuid?.()!==0 || process.geteuid?.()!==0)throw hold();
    await this.verify();const {target,inspection,plan}=z.strictObject({target:brokerWatchTarget,inspection:brokerWatchInspection,plan:brokerWatchRemovalPlan}).parse(input);
    const {attempt}=this.find(target);this.acknowledged(attempt,inspection);
    const authority={inspectionDigest:canonicalDigest(inspection),acknowledgmentDigest:inspection.observationDigest,
      claimDigest:inspection.claim===null?null:canonicalDigest(inspection.claim)};
    if(!same(plan.authority,authority))throw hold();
    if(attempt.physical!==null){if(attempt.physical.kind!=="removing" || !same(attempt.physical.plan,plan))throw hold();return structuredClone(attempt);}
    return this.replace({...attempt,physical:{kind:"removing",plan}});
  });}
  finishRemoval(input:unknown){return this.serial(async()=>{
    if(process.getuid?.()!==0 || process.geteuid?.()!==0)throw hold();
    await this.verify();const {target,certificate}=z.strictObject({target:brokerWatchTarget,certificate:brokerWatchRemovalCertificate}).parse(input),{attempt}=this.find(target);
    if(attempt.physical?.kind==="removed"){
      if(!same(attempt.physical.certificate,certificate))throw hold();return structuredClone(attempt);
    }
    if(attempt.physical?.kind!=="removing" || !same(attempt.physical.plan,certificate.plan))throw hold();
    return this.replace({...attempt,physical:{kind:"removed",certificate}});
  });}
  release(input:unknown){return this.serial(async()=>{
    if(process.getuid?.()!==0 || process.geteuid?.()!==0)throw hold();
    await this.verify();const {target,inspection}=z.strictObject({target:brokerWatchTarget,inspection:brokerWatchInspection}).parse(input),{slot,attempt}=this.find(target);
    this.acknowledged(attempt,inspection);
    if(attempt.physical?.kind!=="removed")throw hold();
    if(inspection.claim!==null){if(inspection.retirement?.certificateDigest!==canonicalDigest(attempt.physical.certificate))throw hold();}
    else if(inspection.retirement!==null || canonicalDigest(inspection)!==attempt.physical.certificate.plan.authority.inspectionDigest)throw hold();
    await this.persist({...this.value,slots:this.value.slots.map(value=>value.slot===slot.slot?{...value,attempt:null}:value)});
  });}
}
