import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerWatchPolicy, brokerWatchClaim, brokerWatchTarget, brokerWatchWorkerOutput } from "./job-watch-broker-contract.ts";
import { brokerRegistryIdentity, brokerHandle, brokerDeath, brokerScope, brokerExit } from "./job-broker-process-contract.ts";
import { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { jobWatchRegistration } from "./job-watch-contract.ts";
import { brokerWatchPhysicalRemoval } from "./job-watch-removal-contract.ts";

const counter=z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),timestamp=z.iso.datetime();
const retirement=z.strictObject({certificateDigest:z.string().regex(/^[a-f0-9]{64}$/),retiredAt:timestamp});
export const brokerWatchFrontier=brokerRegistryIdentity.extend({slots:z.array(z.strictObject({slot:z.int().min(0).max(3),epoch:counter,
  claim:brokerWatchClaim.nullable(),retirement:retirement.nullable()})).length(brokerWatchPolicy.slots)})
  .refine(value=>value.slots.every((slot,index)=>slot.slot===index && (slot.epoch===0)===(slot.claim===null) &&
    (slot.retirement===null || slot.claim!==null) && (slot.claim===null || slot.claim.slot===index && slot.claim.epoch===slot.epoch &&
      canonicalDigest(slot.claim.identity)===canonicalDigest(brokerRegistryIdentity.strip().parse(value)))));

export const brokerWatchReservation=z.strictObject({target:brokerWatchTarget,registration:jobWatchRegistration,lease:brokerWorkspaceLease,bootId:z.uuid(),createdAt:timestamp});
export const brokerWatchIntent=brokerWatchReservation.extend({slot:z.int().min(0).max(3),epoch:counter.positive()}).refine(value=>
  value.target.jobId===value.lease.jobId && value.target.jobId===value.registration.jobId && value.target.ownerId===value.registration.ownerId &&
  value.target.registrationDigest===canonicalDigest(value.registration));
const gated=z.strictObject({handle:brokerHandle,claim:brokerWatchClaim});
export const brokerWatchLaunch=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("reserved")}),
  z.strictObject({kind:z.literal("launching")}),
  gated.extend({kind:z.literal("gated")}),
  gated.extend({kind:z.literal("spent"),claimedAt:timestamp}),
]);
export const brokerWatchTerminal=z.discriminatedUnion("kind",[
  gated.extend({kind:z.literal("completed"),claimedAt:timestamp,death:brokerDeath,output:brokerWatchWorkerOutput}),
  z.strictObject({kind:z.literal("interrupted"),launch:brokerWatchLaunch,scope:brokerScope.nullable(),death:brokerDeath.nullable()}),
]);
export const brokerWatchAttempt=z.strictObject({intent:brokerWatchIntent,phase:z.union([brokerWatchLaunch,brokerWatchTerminal]),exit:brokerExit.nullable(),physical:brokerWatchPhysicalRemoval.nullable()})
  .refine(({intent,phase,exit,physical})=>{
    if(physical!==null){
      if(phase.kind!=="completed" && phase.kind!=="interrupted")return false;
      const plan=physical.kind==="removing"?physical.plan:physical.certificate.plan;
      const launch=phase.kind==="interrupted"?phase.launch:phase;
      if(canonicalDigest(plan.target)!==canonicalDigest(intent.target) || canonicalDigest(plan.lease)!==canonicalDigest(intent.lease) ||
        plan.terminalDigest!==canonicalDigest({intent,phase,exit}))return false;
      if(plan.version===1){
        if(!("handle" in launch) || canonicalDigest(plan.handle)!==canonicalDigest(launch.handle))return false;
      }else{
        if(phase.kind!=="interrupted" || "handle" in launch)return false;
        if(plan.execution.kind==="absent"){
          if(phase.scope!==null || phase.death!==null || plan.execution.bootId!==intent.bootId)return false;
        }else if(phase.scope===null || phase.death===null || canonicalDigest(plan.execution.scope)!==canonicalDigest(phase.scope) ||
          canonicalDigest(plan.execution.death)!==canonicalDigest(phase.death))return false;
      }
    }
    const launch=phase.kind==="interrupted"?phase.launch:phase;
    if("handle" in launch){
      const {handle,claim}=launch;
      if(handle.attemptId!==intent.target.readId || handle.views.mode!=="read_only" || handle.supervisor.bootId!==intent.bootId ||
        handle.credentialUid!==intent.lease.credentialUid || handle.views.device!==intent.lease.device || handle.views.rootInode!==intent.lease.rootInode ||
        handle.views.projectId!==intent.lease.projectId || handle.views.hardBytes!==intent.lease.bytes || handle.views.hardInodes!==intent.lease.inodes ||
        handle.workspaceLeaseDigest!==canonicalDigest(intent.lease) || claim.handleDigest!==canonicalDigest(handle) || claim.nonce!==handle.nonce ||
        claim.slot!==intent.slot || claim.epoch!==intent.epoch || canonicalDigest(claim.target)!==canonicalDigest(intent.target))return false;
    }
    if(phase.kind==="completed")return canonicalDigest(phase.output.claim)===canonicalDigest(phase.claim) &&
      phase.death.attemptId===phase.handle.attemptId && phase.death.cgroupInode===phase.handle.cgroupInode && phase.death.bootId===intent.bootId &&
      [phase.handle.supervisor,phase.handle.worker].every(actor=>phase.death.observedProcesses.some(observed=>canonicalDigest(observed)===canonicalDigest(actor)));
    if(phase.kind==="interrupted")return (phase.scope===null || phase.scope.attemptId===intent.target.readId && phase.scope.bootId===intent.bootId && phase.scope.credentialUid===intent.lease.credentialUid) &&
      (phase.death===null || phase.death.attemptId===intent.target.readId && phase.death.bootId===intent.bootId &&
        ("handle" in phase.launch ? phase.death.cgroupInode===phase.launch.handle.cgroupInode : phase.scope!==null && phase.death.cgroupInode===phase.scope.cgroupInode));
    return true;
  });
export const brokerWatchJournal=z.strictObject({version:z.literal(1),identity:brokerRegistryIdentity,revision:counter,
  slots:z.array(z.strictObject({slot:z.int().min(0).max(3),epoch:counter,attempt:brokerWatchAttempt.nullable()})).length(brokerWatchPolicy.slots)})
  .refine(value=>value.slots.every((slot,index)=>slot.slot===index && (slot.attempt===null ||
    slot.epoch===slot.attempt.intent.epoch && slot.slot===slot.attempt.intent.slot && (()=>{
      const phase=slot.attempt.phase,launch=phase.kind==="interrupted"?phase.launch:phase;
      return !("claim" in launch) || canonicalDigest(launch.claim.identity)===canonicalDigest(value.identity);
    })())) && new Set(value.slots.flatMap(slot=>slot.attempt?[slot.attempt.intent.target.watchId]:[])).size===value.slots.filter(slot=>slot.attempt!==null).length &&
    Buffer.byteLength(JSON.stringify(value))<=20*1024**2);
