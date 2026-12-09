import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const identity = z.strictObject({ installation: z.uuid(), instance: z.uuid(), generation: z.uuid().nullable(), phase: z.enum(['active','preparing','held','restored']) });
export type FenceIdentity = z.infer<typeof identity>;
const storedEpoch = z.strictObject({ epoch: z.number().int().nonnegative() });
export const fenceObservation = identity.extend({ epoch: storedEpoch.shape.epoch });
const restoreSelection = z.strictObject({ expected: fenceObservation, generation: z.uuid() });
const restoreTransfer = z.strictObject({ installation:z.uuid(), source:z.uuid(), target:z.uuid(), generation:z.uuid() });
const stoppedJobs = z.array(z.uuid()).max(500000);
export type FenceObservation = z.infer<typeof fenceObservation>;
export type RestoreFenceSelection = z.infer<typeof restoreSelection>;
const missing = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'ENOENT';
/** Restored timeline e draws audit IDs from [e<<44, (e+1)<<44); below this the last range ends within 2^63-1. */
export const fenceEpochLimit = 2 ** 19;
/** A refusal whose message is safe to show the operator: no connection strings, paths or provider output. */
export class RecoveryRefusedError extends Error {
  constructor(message: string) { super(message); this.name = 'RecoveryRefusedError'; }
}
/** Implement this interface using a linearizable authority shared by both hosts.
 * Never put its state in a recovery bundle or restore it from a snapshot. */
export interface RecoveryFence {
  observeOwnership(installation: string): Promise<FenceObservation>;
  initialize(installation: string, instance: string): Promise<void>;
  hold(installation: string, instance: string, generation: string): Promise<void>;
  seal(installation: string, instance: string, generation: string): Promise<void>;
  verify(installation: string, instance: string, generation: string): Promise<void>;
  /** Moves authority from the held source to target and returns the authority epoch, which
   * orders restored audit identities (recovery.ts acceptRestoreImpl). The move sets it to
   * max(epoch + 1, minimumEpoch); a retried transfer to the same target returns it, raised
   * to minimumEpoch if lower; nothing lowers it. When the result would reach fenceEpochLimit,
   * throw a RecoveryRefusedError before changing anything, so authority stays with the source
   * and the CLI shows the operator why (it hides any other error's message). */
  transfer(installation: string, source: string, target: string, generation: string, minimumEpoch: number): Promise<number>;
  verifyActivation(installation: string, instance: string, generation: string): Promise<void>;
  retainStoppedJobs(installation: string, instance: string, generation: string, jobs: readonly string[]): Promise<string[]>;
  activate(installation: string, instance: string, generation: string): Promise<void>;
}
/** Source automation needs an ownership observation before stopping services.
 * This does not revoke an old host's independent process/network authority. */
export interface SourceRecoveryFence extends RecoveryFence {
  verifyOwner(installation: string, instance: string): Promise<Pick<FenceIdentity, 'phase' | 'generation'>>;
}
/** Trusted restore operators authenticate the selected capture and independently
 * fence the observed source before selecting its generation. This capability
 * orders ownership; it never establishes physical source fencing itself. */
export interface RestoreRecoveryFence extends SourceRecoveryFence {
  observeOwnership(installation: string): Promise<FenceObservation>;
  selectRestoreGeneration(input: RestoreFenceSelection): Promise<void>;
}
/** Private shared POSIX filesystem authority. Atomic mkdir/rename semantics required.
 * Lock debris after a crash fails closed; an operator must establish no owner is
 * running before removing it. NFS semantics and arbitrary clones are not claimed. */
export class FileRecoveryFence implements RestoreRecoveryFence {
  readonly directory: string;
  constructor(directory: string) { this.directory=directory; if (!isAbsolute(directory)) throw new Error('Fence requires an absolute private shared directory'); }
  // The epoch lives in epoch.json, beside a state.json that earlier releases parse strictly, so
  // a rolled-back release still reads the fence. It ignores epoch.json, and a missing file reads
  // as 0. An epoch left behind by transfers an earlier release made is harmless only because
  // acceptance requires the capturing release's application commit (recovery.ts), so this
  // release never retries a transfer an earlier one made: that retry would return the stale
  // epoch, which belongs to an earlier timeline. A move from a held source takes the stored
  // epoch plus one, and acceptance raises it past every ID in the restored database.
  private async change(run: (old: FenceIdentity | null, epoch: number, syncDirectory: () => Promise<void>) =>
    (FenceIdentity & { epoch?: number }) | Promise<FenceIdentity & { epoch?: number }>) {
    await mkdir(this.directory, {recursive:true,mode:0o700});
    const lock=join(this.directory,'lock');
    const syncDirectory=async()=>{const handle=await open(this.directory,'r');try{await handle.sync();}finally{await handle.close();}};
    await mkdir(lock,{mode:0o700});
    await syncDirectory(); // no stale-lock timeout: never steal a live owner
    const temporary=join(this.directory,`.state-${randomUUID()}`);
    const temporaryEpoch=join(this.directory,`.epoch-${randomUUID()}`);
    try {
      let old: FenceIdentity|null=null;
      try { old=identity.parse(JSON.parse(await readFile(join(this.directory,'state.json'),'utf8'))); }
      catch(e) { if (!missing(e)) throw e; }
      let epoch=0;
      try { epoch=storedEpoch.parse(JSON.parse(await readFile(join(this.directory,'epoch.json'),'utf8'))).epoch; }
      catch(e) { if (!missing(e)) throw e; }
      const {epoch:raised=epoch,...state}=await run(old,epoch,syncDirectory);
      const next=identity.parse(state);
      if (raised!==epoch) {
        if (!Number.isSafeInteger(raised)||raised<epoch) throw new Error('Fence epoch cannot fall');
        // Before the state that moves authority: a crash between leaves the epoch higher than needed, never lower.
        await writeFile(temporaryEpoch,JSON.stringify({epoch:raised}),{mode:0o600,flag:'wx',flush:true});
        await rename(temporaryEpoch,join(this.directory,'epoch.json'));
        await syncDirectory();
      }
      await writeFile(temporary,JSON.stringify(next),{mode:0o600,flag:'wx',flush:true});
      await rename(temporary,join(this.directory,'state.json'));
      await syncDirectory(); // ownership transfer must be durable before returning
    } finally { await rm(temporary,{force:true}); await rm(temporaryEpoch,{force:true}); await rm(lock,{recursive:true}); await syncDirectory(); }
  }
  async initialize(installation:string,instance:string) {
    await this.change(old=>{if(old && (old.installation!==installation||old.instance!==instance)) throw new Error('Fence already belongs to another installation');return old??{installation,instance,generation:null,phase:'active'};});
  }
  async verifyOwner(installation:string,instance:string) {
    let observed:Pick<FenceIdentity,'phase'|'generation'>|undefined;
    await this.change(old=>{
      if(!old || old.installation!==installation || old.instance!==instance)throw new Error('Source is fenced or authority is missing');
      observed={phase:old.phase,generation:old.generation};return old;
    });
    return identity.pick({phase:true,generation:true}).parse(observed);
  }
  async observeOwnership(installation:string) {
    const requested=z.uuid().parse(installation);let observed:FenceObservation|undefined;
    await this.change((old,epoch)=>{
      if(!old || old.installation!==requested)throw new RecoveryRefusedError('Recovery authority is missing or belongs to another installation.');
      observed={...old,epoch};return old;
    });
    return fenceObservation.parse(observed);
  }
  async selectRestoreGeneration(input:unknown) {
    const {expected,generation}=restoreSelection.parse(input);
    await this.change((old,epoch)=>{
      if(!old || old.installation!==expected.installation || old.instance!==expected.instance || epoch!==expected.epoch)
        throw new RecoveryRefusedError('Restore ownership observation changed; recheck the current source authority.');
      // A lost reply to this exact selection grants no new authority or epoch.
      if(old.phase==='held' && old.generation===generation)return old;
      if(old.phase!==expected.phase || old.generation!==expected.generation)
        throw new RecoveryRefusedError('Restore ownership observation changed; recheck the current source authority.');
      if(epoch+1>=fenceEpochLimit)
        throw new RecoveryRefusedError('No recovery authority epoch remains for another transfer; the selected generation is unchanged.');
      return {...old,generation,phase:'held'};
    });
  }
  async hold(installation:string,instance:string,generation:string) {
    await this.change(old=>{if(!old||old.installation!==installation||old.instance!==instance||(old.phase!=='active'&&old.generation!==generation)) throw new Error('Source is fenced'); return old.phase==='held'?old:{...old,generation,phase:'preparing'};});
  }
  async seal(installation:string,instance:string,generation:string) {
    await this.change(old=>{if(!old||old.installation!==installation||old.instance!==instance||old.generation!==generation||!['preparing','held'].includes(old.phase)) throw new Error('Source preparation mismatch');return {...old,phase:'held'};});
  }
  async verify(installation:string,instance:string,generation:string) {
    await this.change(old=>{if(!old||old.installation!==installation||old.instance!==instance||old.generation!==generation||old.phase==='active') throw new Error('Recovery fence mismatch');return old;});
  }
  async transfer(installation:string,source:string,target:string,generation:string,minimumEpoch=0) {
    const transfer=restoreTransfer.parse({installation,source,target,generation});
    let epoch=0;
    await this.change(async(old,stored,syncDirectory)=>{
      if(!old||old.installation!==installation||old.generation!==generation||!(old.instance===source&&old.phase==='held'||old.instance===target&&old.phase==='restored')) throw new Error('Restore overlap or source not held');
      // A retry's minimum is normally met already: the held target database refuses every audit insert before it draws an ID.
      epoch=Math.max(old.phase==='held'?stored+1:stored,minimumEpoch);
      if(!Number.isSafeInteger(epoch)||epoch>=fenceEpochLimit) throw new RecoveryRefusedError(`The transfer needs recovery fence epoch ${epoch}, past the last audit identity epoch, ${fenceEpochLimit-1}, so the fence refused it and is unchanged.${old.phase==='held'?' Authority stays with the held source, which can resume.':''}`);
      // A retained capture may originate on a host other than the current source.
      // Persist the actual transfer source before moving authority to the target.
      const path=join(this.directory,'transfer.json');
      if(old.phase==='restored'){
        let receipt:z.infer<typeof restoreTransfer>;
        try{receipt=restoreTransfer.parse(JSON.parse(await readFile(path,'utf8')));}
        catch(error){if(missing(error))throw new RecoveryRefusedError('The independent restore transfer receipt is missing.');throw error;}
        if(receipt.installation!==installation||receipt.source!==source||receipt.target!==target||receipt.generation!==generation)
          throw new RecoveryRefusedError('The restore source differs from the independent transfer receipt.');
      }else{
        const temporary=join(this.directory,`.transfer-${randomUUID()}`);
        try{
          await writeFile(temporary,JSON.stringify(transfer),{mode:0o600,flag:'wx',flush:true});
          await rename(temporary,path);await syncDirectory();
        }finally{await rm(temporary,{force:true});}
      }
      return {...old,instance:target,phase:'restored',epoch};
    });
    return epoch;
  }
  async verifyActivation(installation:string,instance:string,generation:string) {
    await this.change(old=>{if(!old||old.installation!==installation||old.instance!==instance||old.generation!==generation) throw new Error('Instance is fenced');return old;});
  }
  async retainStoppedJobs(installation:string,instance:string,generation:string,jobs:readonly string[]) {
    const pending=stoppedJobs.parse(jobs);
    let retained:string[]=[];
    await this.change(async(old,_epoch,syncDirectory)=>{
      if(!old||old.installation!==installation||old.instance!==instance||old.generation!==generation||
        !['restored','active'].includes(old.phase)) throw new RecoveryRefusedError('Instance is fenced.');
      const path=join(this.directory,'stopped-jobs.json');
      let previous:string[]=[];
      try {previous=stoppedJobs.parse(JSON.parse(await readFile(path,'utf8')));}
      catch(error){if(!missing(error))throw error;}
      retained=stoppedJobs.parse([...new Set([...previous,...pending])].sort());
      if(retained.length!==previous.length){
        const temporary=join(this.directory,`.stopped-jobs-${randomUUID()}`);
        try {
          await writeFile(temporary,JSON.stringify(retained),{mode:0o600,flag:'wx',flush:true});
          await rename(temporary,path);
          await syncDirectory();
        }finally{await rm(temporary,{force:true});}
      }
      return old;
    });
    return retained;
  }
  async activate(installation:string,instance:string,generation:string) {
    await this.change(old=>{if(!old||old.installation!==installation||old.instance!==instance||old.generation!==generation) throw new Error('Instance is fenced');return {...old,phase:'active'}; // retain generation until the next hold, allowing crash-safe retry
    });
  }
}
