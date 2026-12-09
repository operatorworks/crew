import type { JobHistory } from "./job-restored-history-contract.ts";
import { JobPublicationConsent } from "./job-publication-consent.ts";
import { repositoryApprovalWaits } from "./job-approval-waits.ts";
import { JobPublication } from "./job-publication.ts";
import { JobWatch } from "./job-watch.ts";
import { maintenanceAdmissionOpen } from "./installation-maintenance.ts";
import { JobWatchResolutions } from "./job-watch-resolutions.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Context } from "@temporalio/activity";
import { z } from "zod";
import { operationIdSchema } from "@birbcrew/client/contract";
import type { MemberStore } from "./store.ts";
import type { PiProfile } from "./pi.ts";
import { effectsCoverageActive } from "./job-effects-contract.ts";
import type { JobEffects } from "./job-effects.ts";
import type { JobRuntimeClient } from "./job-runtime-client.ts";
import { JobStore, jobRestoreQuarantined } from "./job-store.ts";
import type { JobExecution } from "./job-executions.ts";
import { JobLinkedResults } from "./job-linked-results.ts";
import { JobExecutions,jobExecutionAdoption } from "./job-executions.ts";
import { JobCommands } from "./job-commands.ts";
import { JobQuestions } from "./job-questions.ts";
import { JobRecovery } from "./job-recovery.ts";
import { JobPublicationRecovery } from "./job-publication-recovery.ts";
import { JobRecoveryScopes } from "./job-recovery-scopes.ts";
import { JobRecoveryResults } from "./job-recovery-results.ts";
import { JobPublicationReconciliation, publicationReadbackEligible } from "./job-publication-reconciliation.ts";
import { JobStopProofs } from "./job-stop-proofs.ts";
import { JobEpisodes } from "./job-episodes.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import { JobToolRelay } from "./job-tool-relay.ts";
import { captureToolProgress } from "./job-tool-progress.ts";
import { deliverCodingResult } from "./job-coding-results.ts";
import { withJobModelWorker } from "./job-model-worker.ts";
import { codingCalls, parseCodingCheckpoint, settleCodingTool, readyCodingCheckpoint, requireCodingReferenceCapacity, CodingCapacityError } from "./pi-coding-state.ts";
import { jobOperationDescriptor, parseCodingProposal } from "./job-tool-catalog.ts";
import { codingJobKey, jobWakeRevision, type CodingJobActivities, type CodingJobKey, type JobTickResult } from "./job-workflow-protocol.ts";

const configuration = z.strictObject({ directory: z.string().startsWith("/"), helper: z.string().startsWith("/"), installationId: z.uuid() });
const snapshot = z.strictObject({ profile: z.string().min(1), instructions: z.string().nullable(),
  memorySnapshot: z.array(z.strictObject({ memory_id: z.uuid(), body: z.string() })) });
export type CodingJobProfile = (key: CodingJobKey, saved: z.infer<typeof snapshot>) => Promise<PiProfile>;
type Runtime = Pick<JobRuntimeClient, "progress" | "inspectLinkedScope" | "authorizeLinkedOperation">;
type Effects = Pick<JobEffects, "adopt" | "prepareBrokerWorkspace" | "readCandidateSource" | "readPublicationSource" | "terminate" | "quiesce" | "dispatch" | "status" | "readDispatch" | "readStatus" | "readRetire" | "inspectPublicationScope" | "authorizePublication" | "acknowledge" | "captureWorkspace">;
type ModelWorker = Parameters<Parameters<typeof withJobModelWorker>[2]>[0];
type ExecutionContext = { signal: AbortSignal; heartbeat: () => void };

/** One invocation owns one native cycle and its bounded tool batch. SQL and
 * physical receipts, rather than an activity attempt number, govern retries. */
export class JobController {
  private readonly config: z.infer<typeof configuration>;
  private readonly store: Pick<MemberStore, "transaction">;
  private readonly runtime: Runtime;
  private readonly effects: Effects;
  private readonly profile: CodingJobProfile;
  private readonly jobs = new JobStore();
  private readonly executions = new JobExecutions();
  private readonly commands = new JobCommands();
  private readonly episodes = new JobEpisodes();
  private readonly questions = new JobQuestions();
  private readonly recovery = new JobRecovery();
  private readonly operations = new JobOperations();
  private readonly relay: JobToolRelay;
  private readonly watches=new JobWatch();
  private readonly publicationReads: JobPublicationReconciliation;
  private readonly publicationRecovery: JobPublicationRecovery;
  constructor(input: unknown, dependencies: { history: JobHistory; store: Pick<MemberStore, "transaction">; runtime: Runtime; effects: Effects; profile: CodingJobProfile }) {
    this.publicationRecovery = new JobPublicationRecovery(dependencies);
    this.config = configuration.parse(input); this.store = dependencies.store; this.runtime = dependencies.runtime; this.effects = dependencies.effects; this.profile = dependencies.profile;
    this.relay = new JobToolRelay({ history: dependencies.history, store: this.store, runtime: this.runtime, effects: this.effects });
    this.publicationReads = new JobPublicationReconciliation({ store: this.store, effects: this.effects });
  }
  private async resolveProfile(key: CodingJobKey, saved: z.infer<typeof snapshot>) {
    const profile = await this.profile(key, saved);
    return this.store.transaction(db => this.episodes.pinProfile(db, key, profile));
  }
  private async read(key: CodingJobKey) {
    return this.store.transaction(async db => {
      if (!(await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE")).rowCount) throw new OperationRefused("recovery_required");
      const job = await this.jobs.get(db, key.ownerId, key.jobId, true);
      const { rows: [row] } = await db.query(`SELECT profile,instructions,memory_snapshot,last_admission FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2`, [key.ownerId, key.jobId]);
      const { rows: [episode] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`, [key.ownerId, key.jobId, job.activeEpisode]);
      if (!episode) throw new OperationRefused("recovery_required");
      return { job, revision: jobWakeRevision.parse(Number(row.last_admission)),
        snapshot: snapshot.parse({ profile: row.profile, instructions: row.instructions, memorySnapshot: row.memory_snapshot }),
        checkpoint: episode.checkpoint === null ? null : parseCodingCheckpoint(codingJson.read(episode.checkpoint)),
        pending: await this.commands.pending(db, key), execution: await this.executions.get(db, key) };
    });
  }
  private async apply(key: CodingJobKey) {
    await this.store.transaction(db => new JobPublication().expire(db,key));
    // Each command commits its receipt and native mutation together. A later
    // failure cannot roll back previously applied owner steering.
    for (let count = 0; count < 256; count++) {
      const saved = await this.read(key);
      const resolution = saved.pending.find(row => row.payload.kind === "resolveRecovery");
      if (saved.job.execution.kind === "recovery_required") {
        if (!resolution) return;
        await this.store.transaction(db => this.recovery.resolve(db, { ...key, commandId: resolution.receipt.commandId }));
        if ((await this.read(key)).job.execution.kind !== "recovery_required") return;
        continue;
      }
      const control = saved.pending.find(row => ["stop", "interrupt", "pause", "resume"].includes(row.payload.kind));
      const waits = await this.store.transaction(db => repositoryApprovalWaits(db,key,saved.checkpoint));
      const command = control ?? (waits.length ? saved.pending.find(row => row.payload.kind === "decide") : saved.checkpoint?.pending?.slots.some(slot => slot.kind === "proposed" && slot.toolName === "ask_owner")
        ? saved.pending.find(row => row.payload.kind === "answer") : saved.pending[0]);
      if (!command) return;
      const target = { ...key, commandId: command.receipt.commandId };
      try {
        switch (command.payload.kind) {
          case "create": case "message": await this.store.transaction(db => this.commands.applyMessage(db, target)); break;
          case "decide": await this.store.transaction(db => new JobPublication().decide(db, target)); break;
          case "answer": await this.store.transaction(db => this.questions.answer(db, target)); break;
          case "pause": case "resume": case "interrupt": case "stop": await this.store.transaction(db => this.commands.applyControl(db, target)); break;
          case "resolveRecovery": await this.store.transaction(db => this.recovery.resolve(db,target)); break;
          default: return;
        }
      } catch (error) {
        if (error instanceof CodingCapacityError) return;
        if (error instanceof OperationRefused && error.code === "operation_busy") return;
        throw error;
      }
    }
  }
  private async result(key: CodingJobKey): Promise<JobTickResult> {
    const saved = await this.read(key), revision = saved.revision;
    if (saved.job.execution.kind === "recovery_required") {
      await this.store.transaction(db => this.recovery.open(db, key));
      return { kind: "waiting", revision, delayMs: 10_000 };
    }
    if (!saved.execution || saved.execution.state.kind === "released") {
      if (saved.job.execution.kind === "stopped" || (["merged", "closed_unmerged"].includes(saved.job.work) && saved.job.execution.kind !== "stopping")) return { kind: "terminal", revision };
      const checkpoint = saved.checkpoint;
      if ((await this.store.transaction(db => db.query(`SELECT 1 FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND rollover->>'kind'<>'open'
        UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND purpose->>'kind'='episode_summary' LIMIT 1`,
      [key.ownerId,key.jobId,saved.job.activeEpisode]))).rowCount) return { kind: "waiting", revision, delayMs: 10_000 };
      const ready = checkpoint && !checkpoint.pending?.slots.some(slot => slot.kind === "proposed") ? readyCodingCheckpoint(checkpoint) : null;
      if (ready && (await this.store.transaction(db => db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2
        AND episode_id=$3 AND input_digest=$4 AND state->>'kind' IN ('rejected','input_rejected','watch_rejected') LIMIT 1`, [key.ownerId,key.jobId,ready.episodeId,canonicalDigest(ready)]))).rowCount) {
        return { kind: "waiting", revision, delayMs: 10_000 };
      }
      const last = ready?.messages.findLast(message => message.role !== "system");
      if (saved.job.desired === "running" && !["paused", "interrupted", "recovery_required"].includes(saved.job.execution.kind) &&
          !["waiting_owner", "watching_pr"].includes(saved.job.work) && (last?.role === "user" || last?.role === "toolResult" ||
            (last?.role === "custom" && last.customType === "crew.linked-effect-result.v1"))) return { kind: "ready", revision };
    }
    return { kind: "waiting", revision, delayMs: saved.execution?.state.kind === "active" ? 2_000 : 10_000 };
  }
  private async finish(key: CodingJobKey) {
    await this.apply(key);
    await this.store.transaction(async db => {
      const settled=await this.watches.settleCycle(db,key);
      const job = await this.jobs.get(db, key.ownerId, key.jobId, true);
      const watch=await this.watches.register(db,key);
      const recovered=watch?await this.watches.settleRecovered(db,{...key,watchId:watch.watchId}):null;
      const {rows:[failed]}=await db.query("SELECT birbcrew_ts.job_publication_failed_ancestor($1,$2) AS operation_id",[key.ownerId,key.jobId]);
      const unknown=settled.kind==="recovery_required"?settled.operationId:failed?.operation_id;
      if(unknown && job.desired!=="stopped" && !(await jobRestoreQuarantined(db, key.jobId))) {
        if(job.execution.kind!=="recovery_required" || job.execution.operationId!==unknown)
          await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,work:"blocked",execution:{kind:"recovery_required",operationId:operationIdSchema.parse(unknown)}});
      } else {
        const closed=(settled.kind==="finished" || settled.kind==="episode_blocked" || recovered?.kind==="resumed") && job.desired!=="stopped" && !["merged","closed_unmerged"].includes(job.work);
        let work=closed && settled.kind==="episode_blocked"?"blocked" as const:closed && settled.kind==="finished" && !settled.ownerSteered?"watching_pr" as const:job.work;
        if(closed && recovered?.kind==="resumed" && !recovered.ownerSteered && watch?.lifecycle==="open")work="watching_pr";
        if(!closed && settled.kind!=="episode_blocked" && watch?.lifecycle==="open" && watch.activeCycleId===null && job.desired==="running" && ["running","idle"].includes(job.execution.kind) &&
            (await this.commands.pending(db,key)).length===0){
          const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode]);
          const checkpoint=episode?.checkpoint===null?null:parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
          const last=checkpoint?.messages.findLast(message=>message.role!=="system");
          if(!checkpoint?.pending?.slots.some(slot=>slot.kind==="proposed") &&
              ((last?.role==="assistant" && last.stopReason==="stop") || (last?.role==="custom" && last.customType==="crew.episode-summary.v1"))){
            const prepared=await this.episodes.prepareWatch(db,{...key,publicationOperationId:watch.registration.publication.producer.operationId});
            work=prepared.kind==="ready"?"watching_pr":"implementing";
          }
        }
        const idle=job.execution.kind==="running" || (closed && job.execution.kind==="stopping");
        if(idle || work!==job.work)await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,work,execution:idle?{kind:"idle"}:job.execution});
      }
    });
    return this.result(key);
  }
  private acquireExecution(key:CodingJobKey){
    return this.store.transaction(async db=>{
      const current=await this.executions.get(db,key),cycle=await this.watches.currentCycle(db,key);
      if(current && current.state.kind!=="released"){
        if(current.origin.kind==="watch_repair")return this.executions.acquireWatch(db,{...key,cycleId:current.origin.cycleId});
        if(cycle)throw new OperationRefused("operation_conflict");
        return this.executions.acquire(db,key);
      }
      if(cycle){
        const prepared=await this.watches.beginCycle(db,key);
        if(prepared.kind!=="cycle")return {kind:"waiting_watch" as const};
        return this.executions.acquireWatch(db,{...key,cycleId:prepared.cycle.cycleId});
      }
      return this.executions.acquire(db,key);
    });
  }
  private prepareRepairEpisode(key:CodingJobKey){
    return this.store.transaction(async db=>{
      const job=await this.jobs.get(db,key.ownerId,key.jobId,true),cycle=await this.watches.currentCycle(db,key);
      if(!cycle || cycle.cycle.state!=="queued" || job.desired!=="running")return "ready" as const;
      const execution=await this.executions.get(db,key);
      if(!execution || execution.state.kind!=="released" || execution.origin.kind!=="watch_repair" || execution.origin.watchId!==cycle.watch.watchId)return "ready" as const;
      const {rows:[episode]}=await db.query("SELECT checkpoint,rollover->>'kind' AS phase FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode]);
      if(episode?.phase!=="open")return "ready" as const;
      const checkpoint=readyCodingCheckpoint(parseCodingCheckpoint(codingJson.read(episode.checkpoint)));
      const {rowCount}=await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments m
        JOIN birbcrew_ts.job_watch_cycles previous ON previous.cycle_id=$7
        WHERE m.owner_id=$1 AND m.job_id=$2 AND m.episode_id=$3 AND m.generation=$4 AND m.worker_id=$5
          AND m.input_digest=$6 AND m.purpose->>'kind'='coding' AND m.state->>'kind'='watch_rejected'
          AND m.state->>'reason'='token_limit' AND m.state->>'cycleId'=previous.cycle_id::text
          AND previous.state='token_limit' AND previous.finished_at IS NOT NULL`,
        [key.ownerId,key.jobId,job.activeEpisode,execution.generation,execution.workerId,canonicalDigest(checkpoint),execution.origin.cycleId]);
      // A new cycle pays for this summary before it retries the exact prompt
      // its predecessor could not afford. No old reservation is refunded.
      if(rowCount){
        const begun=await this.watches.beginCycle(db,key);
        if(begun.kind!=="cycle")return "waiting_watch" as const;
        await this.episodes.request(db,{...key,reason:"context"});
      }
      return "ready" as const;
    });
  }
  private async runEpisode(key: CodingJobKey, worker: ModelWorker, context: ExecutionContext): Promise<JobTickResult> {
    await this.apply(key);
    let saved = await this.read(key), source = await this.store.transaction(db => this.episodes.retryCapture(db, key));
    const summary = await this.store.transaction(db => this.episodes.summary(db, key));
    const held=!await this.store.transaction(maintenanceAdmissionOpen);
    let profile:PiProfile|undefined;
    if (!saved.execution || saved.execution.state.kind === "released") {
      if(held)return {kind:"waiting",revision:saved.revision,delayMs:1000};
      if (saved.job.desired !== "running" || ["paused","interrupted","stopped","recovery_required"].includes(saved.job.execution.kind) || source.kind === "source_blocked") return this.result(key);
      if (summary) {
        if (summary.state.kind === "summary_completed") {
          await this.store.transaction(db => this.episodes.activate(db, { ...key, episodeId: saved.job.activeEpisode }));
          return this.finish(key);
        }
        return this.result(key);
      }
      if(!context.signal.aborted && !saved.pending.some(row=>row.payload.kind==="stop" || row.payload.kind==="interrupt"))
        profile=await this.resolveProfile(key,saved.snapshot);
    }
    const admission = await this.acquireExecution(key);
    if(admission.kind==="waiting_watch")return {kind:"waiting",revision:(await this.read(key)).revision,delayMs:1000};
    if (admission.kind === "parked") return this.result(key);
    if (admission.kind === "waiting_capacity") return { kind: "waiting", revision: saved.revision, delayMs: 1_000 };
    const claim = admission.execution, scope = { ...key, generation: claim.generation, workerId: claim.workerId };
    if (admission.kind === "releasing") { await worker.release(scope, this.effects); return this.finish(key); }
    const urgent = saved.job.desired === "stopped" || saved.pending.some(row => row.payload.kind === "stop" || row.payload.kind === "interrupt");
    if (!urgent && source.kind !== "source_blocked" && (summary?.state.kind === "started" || !held && (!summary || summary.state.kind === "reserved"))) {
      try {
        profile ??= await this.resolveProfile(key, saved.snapshot);
      } catch (error) { if (summary?.state.kind !== "started") await worker.release(scope, this.effects); throw error; }
    }
    const adopted = await this.adoptExecution(claim, !urgent && !context.signal.aborted && !held);
    if (!effectsCoverageActive(adopted.coverage)) { await worker.release(scope, this.effects); return this.finish(key); }
    await this.inExecution(key, claim, context, async signal => {
      if (!profile || signal.aborted) return;
      if (source.kind === "source_pending") {
        if(!await this.store.transaction(maintenanceAdmissionOpen))return;
        try {
          source = await this.store.transaction(db => this.episodes.assignCapture(db, scope));
          if (source.kind !== "source_pending" || source.capture.kind !== "scoped") throw new OperationRefused("operation_conflict");
          const observation = await this.effects.captureWorkspace({ jobId: key.jobId, generation: claim.generation, captureId: source.capture.captureId });
          source = await this.store.transaction(db => this.episodes.capture(db, { ...scope, observation, installationId: this.config.installationId }));
        } catch (error) {
          if (error instanceof OperationRefused && error.code === "operation_busy") return;
          await this.store.transaction(db => this.episodes.blockCapture(db, scope));
          console.error(JSON.stringify({ event: "coding_episode_source_unavailable", jobId: key.jobId, generation: claim.generation }));
          return;
        }
      }
      if (source.kind === "source_captured") {
        if(summary?.state.kind!=="started" && !await this.store.transaction(maintenanceAdmissionOpen))return;
        try { await worker.summarize({ ...scope, episodeId: saved.job.activeEpisode, sourceId: source.sourceId }, { profile, signal }); }
        catch (error) { if (!(error instanceof OperationRefused) || error.code !== "operation_busy") throw error; }
      }
    });
    await worker.release(scope, this.effects);
    await this.apply(key); saved = await this.read(key);
    const completed = await this.store.transaction(db => this.episodes.summary(db, key));
    if (completed?.state.kind === "summary_completed" && saved.job.desired === "running" && !["paused","interrupted","stopped","recovery_required"].includes(saved.job.execution.kind)) {
      await this.store.transaction(db => this.episodes.activate(db, { ...key, episodeId: saved.job.activeEpisode }));
    }
    return this.finish(key);
  }
  private async terminateExecution(claim: JobExecution) {
    // A committed SQL claim can survive a crash before every backend adopts it.
    // Seal admission immediately while reconciling that same adoption; cleanup
    // then covers any authority whose adoption reply arrived late.
    const adopting = this.effects.adopt(jobExecutionAdoption(claim));
    const stopping = this.effects.terminate({ jobId: claim.jobId, generation: claim.generation });
    const [, result] = await Promise.allSettled([adopting, stopping]);
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }
  private async adoptExecution(claim: JobExecution, prepareWorkspace: boolean) {
    const adopted = await this.effects.adopt(jobExecutionAdoption(claim));
    if (adopted.generation !== claim.generation) throw new OperationRefused("operation_conflict");
    if (effectsCoverageActive(adopted.coverage) && prepareWorkspace) {
      const scope = { ownerId: claim.ownerId, jobId: claim.jobId, generation: claim.generation, workerId: claim.workerId };
      const prior = await this.store.transaction(db => this.executions.brokerWorkspace(db, scope));
      if (prior) {
        if (canonicalDigest(prior.identity) !== canonicalDigest(adopted.coverage.identity.broker)) throw new OperationRefused("operation_conflict");
        return adopted;
      }
      const preparation = await this.effects.prepareBrokerWorkspace({ jobId: claim.jobId, generation: claim.generation, adoptionId: claim.adoptionId });
      await this.store.transaction(db => this.executions.recordBrokerWorkspace(db, { ...scope, installationId: this.config.installationId, preparation }));
    }
    return adopted;
  }
  private async inExecution<T>(key:CodingJobKey,claim:JobExecution,context:ExecutionContext,run:(signal:AbortSignal)=>Promise<T>):Promise<T> {
    const scope={...key,generation:claim.generation,workerId:claim.workerId};
    const stop = new AbortController(), timedOut=new AbortController(),signal = AbortSignal.any([context.signal, stop.signal, timedOut.signal]);
    let poll: Promise<void> | undefined, termination: Promise<unknown> | undefined;
    let limit:Promise<unknown>|undefined;
    const deadline=setTimeout(()=>{
      limit=claim.origin.kind==="watch_repair"?
        this.store.transaction(db=>this.watches.executionBoundary(db,{...scope,kind:"stop",reason:"timed_out"})):Promise.resolve();
      void limit.then(()=>timedOut.abort(),()=>timedOut.abort());
    },10*60_000);
    const terminate = () => { termination ??= this.terminateExecution(claim); void termination.catch(() => {}); };
    signal.addEventListener("abort", terminate, { once: true });
    if (signal.aborted) terminate();
    const inspect = async () => {
      context.heartbeat();
      const current = await this.read(key);
      await this.store.transaction(db => this.executions.heartbeat(db, scope));
      const boundary=claim.origin.kind==="watch_repair"?await this.store.transaction(db=>this.watches.executionBoundary(db,{...scope,kind:"inspect"})):null;
      if (boundary?.kind==="stopping" || current.job.desired === "stopped" || current.pending.some(row => row.payload.kind === "stop" || row.payload.kind === "interrupt") || ["merged", "closed_unmerged"].includes(current.job.work)) stop.abort();
    };
    const timer = setInterval(() => {
      poll ??= inspect().catch(() => { stop.abort(); }).finally(() => { poll = undefined; });
    }, 250);
    try { await inspect(); return await run(signal); }
    finally { clearTimeout(deadline);clearInterval(timer); signal.removeEventListener("abort",terminate);await limit; await poll; await termination; }
  }
  private async ownerOperation(key:CodingJobKey) {
    return this.store.transaction(async db=>{
      const {rows}=await db.query<{operation_id:string}>(`SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2
        AND origin_kind='owner_linked' AND (state->>'kind' IN ('authorized','dispatched') OR
          (state->>'kind' IN ('uncertain','cancelled_unstarted') AND delivered_at IS NULL) OR
          (state->>'kind'='completed' AND NOT birbcrew_ts.job_result_settled(job_operations))) LIMIT 2`,[key.ownerId,key.jobId]);
      if(rows.length>1)throw new OperationRefused("operation_conflict");
      const execution=await this.executions.get(db,key);
      const id=rows[0]?.operation_id ?? (execution && execution.state.kind!=="released" && (execution.origin.kind==="owner_linked" || execution.origin.kind==="publication_owner") ? execution.origin.operationId : null);
      return id ? this.operations.get(db,{ownerId:key.ownerId,operationId:id}) : null;
    });
  }
  private async runOwner(key:CodingJobKey,operation:JobOperation,worker:ModelWorker,context:ExecutionContext):Promise<JobTickResult> {
    await this.apply(key);
    let saved=await this.read(key);
    operation=await this.store.transaction(db=>this.operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId}));
    if(operation.state.kind==="authorized" && saved.job.desired==="running" && saved.job.execution.kind!=="interrupted" && !context.signal.aborted) {
      try {
        await this.store.transaction(async db=>{
          const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,operation.episodeId]);
          requireCodingReferenceCapacity(codingJson.read(episode?.checkpoint));
        });
      } catch(error) { if(error instanceof CodingCapacityError)return {kind:"waiting",revision:saved.revision,delayMs:10_000}; throw error; }
      const permissionKey={...key,operationId:operation.operationId,installationId:this.config.installationId};
      const recorded=await this.store.transaction(async db=>(await db.query("SELECT linked_permission IS NOT NULL AS saved FROM birbcrew_ts.job_operations WHERE operation_id=$1",[operation.operationId])).rows[0].saved===true);
      if(recorded && operation.backend==="runtime")await this.store.transaction(db=>this.operations.linkedPermissionRequest(db,permissionKey));
      if(!recorded) {
        if(operation.backend==="broker") {
          const consent=new JobPublicationConsent(),request=await this.store.transaction(db=>consent.permissionRequest(db,{...key,operationId:operation.operationId}));
          const grant=await this.effects.authorizePublication(request);
          await this.apply(key);
          operation=await this.store.transaction(db=>this.operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId}));
          if(operation.state.kind!=="authorized")return this.finish(key);
          try {await this.store.transaction(db=>consent.savePermission(db,{...{...key,operationId:operation.operationId},grant}));}
          catch(error) {if(error instanceof OperationRefused && error.code==="operation_busy")return this.result(key);throw error;}
        } else {
          const request=await this.store.transaction(db=>this.operations.linkedPermissionRequest(db,permissionKey));
          if(!saved.execution)throw new OperationRefused("recovery_required");
          const scope=await this.runtime.inspectLinkedScope({generation:saved.execution.generation,
            jobId:key.jobId,operationId:request.permission.operationId,attemptId:request.permission.attemptId});
          if(canonicalDigest(scope)!==canonicalDigest(request.scope))throw new OperationRefused("operation_conflict");
          const permission=await this.runtime.authorizeLinkedOperation(request.permission);
          await this.apply(key);
          operation=await this.store.transaction(db=>this.operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId}));
          if(operation.state.kind!=="authorized")return this.finish(key);
          try {await this.store.transaction(db=>this.operations.saveLinkedPermission(db,{...permissionKey,scope,permission}));}
          catch(error) {if(error instanceof OperationRefused && error.code==="operation_busy")return this.result(key);throw error;}
        }
      }
    }
    saved=await this.read(key);
    if(operation.state.kind==="authorized" && (!saved.execution || saved.execution.state.kind==="released") &&
      (saved.job.desired!=="running" || saved.job.execution.kind==="interrupted" || context.signal.aborted))return this.result(key);
    if(operation.state.kind==="cancelled_unstarted" && (!saved.execution || saved.execution.state.kind==="released"))return this.finish(key);
    const admission=await this.store.transaction(async db=>{
      try {return await this.executions.acquireLinked(db,{...key,operationId:operation.operationId});}
      catch(error) {
        if(!(error instanceof OperationRefused) || error.code!=="operation_busy")throw error;
        const job=await this.jobs.get(db,key.ownerId,key.jobId,true);
        if(job.work!=="blocked")await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,work:"blocked",execution:job.execution});
        return {kind:"held_source"} as const;
      }
    });
    if(admission.kind==="held_source")return {kind:"waiting",revision:(await this.read(key)).revision,delayMs:10_000};
    if(admission.kind==="parked")return this.result(key);
    if(admission.kind==="waiting_capacity")return {kind:"waiting",revision:saved.revision,delayMs:1_000};
    const claim=admission.execution,scope={...key,generation:claim.generation,workerId:claim.workerId};
    if(admission.kind==="releasing") {await worker.release(scope,this.effects);return this.finish(key);}
    const adopted=await this.adoptExecution(claim,saved.job.desired==="running"&&!context.signal.aborted);
    if(!effectsCoverageActive(adopted.coverage)){await worker.release(scope,this.effects);return this.finish(key);}
    const pending=await this.inExecution(key,claim,context,async signal=>{
      let current=await this.store.transaction(db=>this.operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId}));
      if(current.state.kind==="authorized" && signal.aborted)return;
      const request={...key,generation:claim.generation,operationId:operation.operationId,kind:"owner_linked"};
      try {
        if(current.state.kind!=="cancelled_unstarted")current=await this.relay.advance(request);
      } catch(error) {if(error instanceof OperationRefused && error.code==="operation_busy")return;throw error;}
      while(current.state.kind==="dispatched") {await delay(250);current=await this.relay.advance(request);}
      if(current.state.kind==="uncertain") {
        await this.store.transaction(async db=>{
          const job=await this.jobs.get(db,key.ownerId,key.jobId,true);
          await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,work:"blocked",execution:{kind:"recovery_required",operationId:operationIdSchema.parse(current.operationId)}});
        });
        await this.apply(key);return this.result(key);
      }
      if(current.state.kind==="completed" || current.state.kind==="cancelled_unstarted")await this.store.transaction(db=>new JobLinkedResults().deliver(db,{...key,operationId:operation.operationId}));
      if(current.state.kind==="completed")await this.relay.releaseResult({...key,generation:claim.generation,operationId:operation.operationId});
    });
    if(pending)return pending;
    await worker.release(scope,this.effects);return this.finish(key);
  }
  private async stopRecoveredExecution(
    key: CodingJobKey,
    claim: JobExecution,
    worker: ModelWorker,
    opts?: { operation?: boolean; desiredStopped?: boolean; readCleanup?: Awaited<ReturnType<Effects["quiesce"]>> },
  ) {
    // Urgent termination is attempted even while its outcome is unknown. Neither
    // a transport failure nor this request can release the retained slot.
    const scope = { ...key, generation: claim.generation, workerId: claim.workerId };
    try {
      const proofs = new JobStopProofs(), commandId = await this.store.transaction(db => proofs.consent(db, key));
      const existingProof = await this.store.transaction(db => proofs.get(db, scope));
      if (claim.state.kind === "active") {
        const effects = await this.terminateExecution(claim);
        if (!commandId) {
          if (opts?.operation && !opts?.desiredStopped) await worker.releaseRecovery({ ...scope, effects }, this.effects);
          return "released_without_consent" as const;
        }
        if (!existingProof) await this.store.transaction(db => proofs.record(db, { ...scope, commandId, installationId: this.config.installationId, noDescendants: true, effects }));
        await this.store.transaction(db => this.recovery.settleStoppedGeneration(db, scope));
      }
      if (commandId) {
        if (claim.state.kind === "released" && "cleanup" in claim.state) {
          // The finalized certificate already binds complete effect and model
          // death. The new applied Stop supplies terminal consent.
          const effects = opts?.readCleanup ?? ("effects" in claim.state ? claim.state.effects : await this.effects.quiesce({ jobId: key.jobId, generation: claim.generation }));
          if (!existingProof) await this.store.transaction(db => proofs.record(db, { ...scope, commandId, installationId: this.config.installationId, noDescendants: true, effects }));
          await this.store.transaction(db => this.recovery.settleStoppedGeneration(db, scope));
        }
        if (claim.state.kind !== "released") await worker.release(scope, this.effects);
        await this.store.transaction(db => this.recovery.confirmStop(db, scope));
      }
    } catch { console.error(JSON.stringify({ event: "coding_job_recovery_termination_pending", jobId: key.jobId })); }
    return "handled" as const;
  }
  private async prepareRecovery(key:CodingJobKey,operation:JobOperation,claim:JobExecution,worker:ModelWorker) {
    if(claim.state.kind!=="released") {
      const scope={...key,generation:claim.generation,workerId:claim.workerId};
      if(claim.state.kind==="releasing") {
        if(!("cleanup" in claim.state))throw new OperationRefused("recovery_required");
        await worker.release(scope,this.effects);
      } else {
        const effects=await this.terminateExecution(claim);
        await worker.releaseRecovery({...scope,effects},this.effects);
      }
      return; // The worker is sealed. A fresh tick may inspect the released scope.
    }
    if(operation.backend==="broker")return this.publicationRecovery.prepare(operation);
    if(operation.backend!=="runtime" || jobOperationDescriptor(operation.kind).descriptor.ownerLinkedRecovery!=="same_scope" || operation.state.kind!=="uncertain" || operation.delivered || !("cleanup" in claim.state))return;
    const scopes=new JobRecoveryScopes();
    if(await this.store.transaction(db=>scopes.current(db,operation)))return;
    const observation=await this.runtime.inspectLinkedScope({jobId:key.jobId,generation:claim.generation,
      operationId:operation.operationId,attemptId:operation.attemptId});
    await this.store.transaction(db=>scopes.record(db,{...key,installationId:this.config.installationId,observation}));
  }
  /** The operator must explicitly drive held work: normal wake delivery parks.
   * Keep the exact hold locked throughout so a concurrent release cannot turn
   * this cleanup invocation into admission for another inference request. */
  async drainMaintenance(input: unknown, context: ExecutionContext): Promise<JobTickResult> {
    const { holdId, ...key } = codingJobKey.extend({ holdId: z.uuid() }).parse(input);
    return this.store.transaction(async db => {
      if (!(await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE")).rowCount ||
          !(await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' AND hold_id=$1 FOR SHARE", [holdId])).rowCount)
        throw new OperationRefused("recovery_required");
      context.signal.throwIfAborted();
      return this.tick(key, context);
    });
  }
  private async continueQuarantineStop(
    key: CodingJobKey,
    current: Awaited<ReturnType<JobController["read"]>>,
    worker: Parameters<Parameters<typeof withJobModelWorker>[2]>[0],
  ) {
    if (current.job.desired !== "stopped" || current.job.execution.kind !== "stopping" || !current.execution) return null;
    const consent = await this.store.transaction(db => new JobStopProofs().consent(db, key));
    if (!consent) return null;
    // If this `stopping` execution was entered by adopting a verified local
    // completion AFTER the quarantine Stop resolved, settle that adopted
    // completion first while still skipping pre-restore unacknowledged Source
    // completions so scoped Stop can never be stranded.
    const stoppingOpId = current.job.execution.operationId;
    const adoptedUnsettled = await this.store.transaction(async db => {
      const { rowCount } = await db.query(
        `SELECT 1 FROM birbcrew_ts.job_operations op
         WHERE op.owner_id=$1 AND op.job_id=$2 AND op.generation=$3 AND op.operation_id=$4
           AND op.state->>'kind'='completed' AND op.delivered_at IS NOT NULL
           AND NOT birbcrew_ts.job_result_settled(op)
           AND EXISTS (
             SELECT 1 FROM birbcrew_ts.job_commands cmd
             WHERE cmd.owner_id=$1 AND cmd.job_id=$2
               AND cmd.payload->>'kind'='resolveRecovery'
               AND cmd.payload->>'disposition'='adopt_verified_result'
               AND cmd.payload->>'operationId'=$4::text
               AND cmd.receipt->'outcome'->>'kind'='applied'
               AND cmd.admission_sequence > COALESCE((
                 SELECT MAX(q_cmd.admission_sequence)
                 FROM birbcrew_ts.job_restore_quarantines q
                 JOIN birbcrew_ts.job_commands q_cmd
                   ON q_cmd.owner_id=q.owner_id AND q_cmd.command_id=q.resolution_command_id
                 WHERE q.owner_id=$1 AND q.job_id=$2 AND q.resolved_at IS NOT NULL AND q.superseded_at IS NULL
               ), 0)
           )`,
        [key.ownerId, key.jobId, current.execution!.generation, stoppingOpId]);
      return (rowCount ?? 0) > 0;
    });
    if (adoptedUnsettled) {
      try {
        await this.relay.releaseResult({ ...key, generation: current.execution.generation, operationId: stoppingOpId });
      } catch (error) {
        if (!(error instanceof OperationRefused && error.code === "recovery_required")) throw error;
      }
    }
    await this.stopRecoveredExecution(key, current.execution, worker, { desiredStopped: true });
    return this.finish(key);
  }
  async tick(input: unknown, context: ExecutionContext): Promise<JobTickResult> {
    const key = codingJobKey.parse(input), base = await lstat(this.config.directory);
    if (!base.isDirectory() || base.uid !== process.getuid?.() || (base.mode & 0o7777) !== 0o700 || await realpath(this.config.directory) !== this.config.directory) throw new OperationRefused("recovery_required");
    const directory = join(this.config.directory, key.jobId); await mkdir(directory, { mode: 0o700, recursive: true });
    return withJobModelWorker({ ...this.config, directory, jobId: key.jobId }, this.store, async worker => {
      let saved = await this.read(key);
      let profile: PiProfile | undefined;
      if (saved.job.desired === "stopped" && saved.job.execution.kind === "stopped" && (!saved.execution || saved.execution.state.kind === "released")) {
        return this.finish(key);
      }
      const stoppedEarly = await this.continueQuarantineStop(key, saved, worker);
      if (stoppedEarly) return stoppedEarly;
      const activelyQuarantined = saved.job.execution.kind === "recovery_required" && await this.store.transaction(db => jobRestoreQuarantined(db, key.jobId));
      if (!activelyQuarantined && saved.execution && (saved.execution.origin.kind === "model" || saved.execution.origin.kind==="watch_repair" || saved.execution.state.kind === "released")) {
        const generation = saved.execution.generation;
        const completed = await this.store.transaction(db => db.query<{ operation_id: string }>(`SELECT operation_id FROM birbcrew_ts.job_operations
          WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND state->>'kind'='completed' AND delivered_at IS NOT NULL AND NOT birbcrew_ts.job_result_settled(job_operations)`,
        [key.ownerId, key.jobId, generation]));
        let settled = 0;
        for (const row of completed.rows) {
          try {
            await this.relay.releaseResult({ ...key, generation, operationId: row.operation_id });
            settled++;
          } catch (error) {
            if (saved.job.execution.kind === "recovery_required" && error instanceof OperationRefused && error.code === "recovery_required") {
              // Keep source_held pre-restore completions pending without blocking
              // owner recovery resolution or Stop confirmation on a reopened local card.
              continue;
            }
            throw error;
          }
        }
        if (settled > 0 && saved.execution.state.kind === "released") return this.finish(key);
      }
      if((!saved.execution || saved.execution.state.kind==="released") && !await this.store.transaction(maintenanceAdmissionOpen)){
        await this.apply(key);
        return {kind:"waiting",revision:(await this.read(key)).revision,delayMs:1000};
      }
      if((!saved.execution || saved.execution.state.kind==="released") && await this.store.transaction(db=>this.watches.currentCycle(db,key))){
        await this.finish(key);saved=await this.read(key);
      }
      if (saved.job.execution.kind === "recovery_required") {
        const operationId = saved.job.execution.operationId;
        const operation = await this.store.transaction(async db => {
          if (!(await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3 AND delivered_at IS NULL", [key.ownerId, key.jobId, operationId])).rowCount) return null;
          return this.operations.get(db, { ownerId: key.ownerId, operationId });
        });
        if (operation) {
          try {
            const inspection = await this.relay.inspect(operation), observed = inspection.observation;
            if (inspection.kind === "current" && observed.backend === "runtime" &&
              (observed.attempt.phase.kind === "running" || observed.attempt.phase.kind === "starting"))
              await captureToolProgress({ store: this.store, runtime: this.runtime, operation });
            await this.store.transaction(db => new JobRecoveryResults().record(db, { ...key, operationId, inspection }));
          } catch { console.error(JSON.stringify({ event: "coding_job_recovery_readback_pending", jobId: key.jobId })); }
        }
        await this.store.transaction(db => this.recovery.open(db, key));
        await this.apply(key); saved = await this.read(key);
        if (saved.job.execution.kind !== "recovery_required") {
          const stoppedAfterResolve = await this.continueQuarantineStop(key, saved, worker);
          if (stoppedAfterResolve) return stoppedAfterResolve;
          if (!operation && saved.job.execution.kind === "stopped") return this.finish(key);
          if (!saved.execution || !operation) throw new OperationRefused("recovery_required");
          const resolved=await this.store.transaction(db=>this.operations.get(db,{ownerId:key.ownerId,operationId}));
          if(resolved.state.kind==="completed")await this.relay.releaseResult({ ...key, generation: operation.generation, operationId });
          if(saved.execution.state.kind!=="released")await worker.release({ ...key, generation: saved.execution.generation, workerId: saved.execution.workerId }, this.effects);
          return this.finish(key);
        }
        const publicationReadLane = operation !== null && publicationReadbackEligible(operation);
        let readCleanup: Awaited<ReturnType<Effects["quiesce"]>> | undefined;
        if (publicationReadLane && saved.execution?.state.kind === "released" &&
            (saved.job.desired !== "running" || saved.pending.some(row => row.payload.kind === "interrupt"))) {
          try { readCleanup = await this.effects.quiesce({ jobId: key.jobId, generation: saved.execution.generation }); }
          catch { console.error(JSON.stringify({ event: "coding_job_read_termination_pending", jobId: key.jobId })); return this.result(key); }
        }
        if ((saved.job.desired === "stopped" || saved.pending.some(row => row.payload.kind === "interrupt")) && saved.execution) {
          const stopped = await this.stopRecoveredExecution(key, saved.execution, worker, {
            operation: operation !== null, desiredStopped: saved.job.desired === "stopped", readCleanup,
          });
          if (stopped === "released_without_consent") return this.result(key);
        }
        let publicationScopeReady=false;
        if(operation && saved.execution && saved.job.desired!=="stopped" &&
          (saved.execution.state.kind!=="active" || !saved.pending.some(row=>row.payload.kind==="interrupt"))) {
          try { publicationScopeReady=(await this.prepareRecovery(key,operation,saved.execution,worker))==="scope_ready"; }
          catch { console.error(JSON.stringify({event:"coding_job_recovery_cleanup_pending",jobId:key.jobId})); }
        }
        if (operation && publicationReadLane && !publicationScopeReady && saved.execution?.state.kind === "released") {
          try { await this.publicationReads.step(operation); }
          catch { console.error(JSON.stringify({ event: "coding_job_publication_read_pending", jobId: key.jobId })); }
        }
        return this.result(key);
      }
      const owner=await this.ownerOperation(key);
      if(owner)return this.runOwner(key,owner,worker,context);
      if(await this.store.transaction(db=>this.watches.pendingOwnerBatch(db,key))){
        await this.apply(key);saved=await this.read(key);
        if(saved.job.desired!=="stopped" && await this.store.transaction(db=>this.watches.pendingOwnerBatch(db,key)))return {kind:"waiting",revision:saved.revision,delayMs:1000};
      }
      if ((await this.store.transaction(db => this.episodes.state(db, key))).kind !== "open") return this.runEpisode(key, worker, context);
      if (!saved.execution || saved.execution.state.kind === "released") {
        if (!saved.checkpoint && !saved.pending.some(command => command.payload.kind === "stop")) {
          profile = await this.resolveProfile(key, saved.snapshot);
          const model = { api: profile.model.api, provider: profile.model.provider, id: profile.model.id };
          await this.store.transaction(db => this.commands.initialize(db, key, model));
        }
        await this.apply(key); saved = await this.read(key);
        if(saved.job.desired!=="stopped" && await this.store.transaction(db=>this.watches.pendingOwnerBatch(db,key)))return {kind:"waiting",revision:saved.revision,delayMs:1000};
        const outcome = await this.result(key);
        const cycle=await this.store.transaction(db=>this.watches.currentCycle(db,key));
        const repair=cycle && ["queued","running"].includes(cycle.cycle.state) && saved.job.desired==="running" &&
          ["watching_pr","implementing"].includes(saved.job.work) && !["paused","interrupted","stopping","stopped","recovery_required"].includes(saved.job.execution.kind) && !saved.pending.length;
        if (outcome.kind === "ready" || repair || (saved.job.desired === "running" && saved.pending.some(row => row.payload.kind === "create" || row.payload.kind === "message"))) {
          profile ??= await this.resolveProfile(key, saved.snapshot);
        }
        if(repair && await this.prepareRepairEpisode(key)==="waiting_watch")return {kind:"waiting",revision:(await this.read(key)).revision,delayMs:1000};
        if ((await this.store.transaction(db => this.episodes.prepare(db, key))).kind !== "open") return this.runEpisode(key, worker, context);
        if (outcome.kind !== "ready" && !repair) return outcome;
        profile ??= await this.resolveProfile(key, saved.snapshot);
      }
      const admission = await this.acquireExecution(key);
      if(admission.kind==="waiting_watch")return {kind:"waiting",revision:(await this.read(key)).revision,delayMs:1000};
      if (admission.kind === "parked") return this.result(key);
      if (admission.kind === "waiting_capacity") {
        await this.store.transaction(async db => {
          const job = await this.jobs.get(db, key.ownerId, key.jobId, true);
          if (job.execution.kind !== "waiting_capacity") await this.jobs.transition(db, key.ownerId, key.jobId, { desired: job.desired, work: job.work, execution: { kind: "waiting_capacity" } });
        });
        return { kind: "waiting", revision: saved.revision, delayMs: 1_000 };
      }
      const claim = admission.execution, scope = { ...key, generation: claim.generation, workerId: claim.workerId };
      if (admission.kind === "releasing") { await worker.release(scope, this.effects); return this.finish(key); }
      const model = await this.store.transaction(async db => {
        const { rows: [row] } = await db.query(`SELECT state->>'kind' IN ('reserved','started') AS unsettled,
          state->>'kind'='reserved' AS "notStarted" FROM birbcrew_ts.job_model_segments WHERE worker_id=$1`, [claim.workerId]);
        return row ? z.strictObject({ unsettled: z.boolean(), notStarted: z.boolean() }).parse(row) : null;
      });
      const urgent = saved.job.desired === "stopped" || saved.pending.some(row => row.payload.kind === "stop" || row.payload.kind === "interrupt");
      if (!urgent && (model?.unsettled || (!model && !saved.pending.length && saved.job.desired === "running"))) {
        try { profile ??= await this.resolveProfile(key, saved.snapshot); }
        catch (error) {
          // A missing credential/model cannot strand a known never-started
          // cycle. Started inference still requires its physical reconciliation.
          if (!model || model.notStarted) await worker.release(scope, this.effects);
          throw error;
        }
      }
      const adopted = await this.adoptExecution(claim, !urgent && !context.signal.aborted && await this.store.transaction(maintenanceAdmissionOpen));
      if (!effectsCoverageActive(adopted.coverage)) { await worker.release(scope, this.effects); return this.finish(key); }
      const pending = await this.inExecution(key, claim, context, async signal => {
        saved = await this.read(key);
        const advanceAllowed=await this.store.transaction(maintenanceAdmissionOpen) || Boolean(model?.unsettled && !model.notStarted);
        if (profile && !signal.aborted && advanceAllowed && (model?.unsettled || (!model && !saved.pending.length && saved.job.desired === "running"))) {
          try { await worker.advance({ ...scope, episodeId: saved.job.activeEpisode }, { profile, signal }); }
          catch (error) { if (!(error instanceof CodingCapacityError) && (!(error instanceof OperationRefused) || error.code !== "operation_busy")) throw error; }
        }
        for (let i = 0; i < 24; i++) {
          saved = await this.read(key);
          const proposal = saved.checkpoint?.pending?.proposal;
          const approvals = await this.store.transaction(db => repositoryApprovalWaits(db,key,saved.checkpoint));
          const call = proposal && codingCalls(proposal).find(call =>
            !approvals.some(card => card.nativeCallId === call.id) && saved.checkpoint?.pending?.slots.some(slot => slot.nativeCallId === call.id && slot.kind === "proposed" && slot.toolName !== "ask_owner"));
          if (!call) break;
          const request = parseCodingProposal({ name: call.name, arguments: call.arguments });
          if (request.kind === "ask_owner") throw new OperationRefused("operation_conflict");
          const value = { ...key, generation: claim.generation, episodeId: saved.job.activeEpisode, nativeCallId: call.id, request };
          const calls = codingCalls(proposal), yielded = calls.slice(0, calls.findIndex(proposal => proposal.id === call.id)).some(proposal => proposal.name === "ask_owner" || approvals.some(card => card.nativeCallId === proposal.id));
          const reason = yielded ? "owner_question" : saved.pending.some(row => ["pause", "resume", "interrupt", "stop"].includes(row.payload.kind)) || saved.job.desired !== "running" ? "owner_control" : saved.pending.length ? "owner_steering" : !await this.store.transaction(maintenanceAdmissionOpen) ? "installation_maintenance" : signal.aborted ? "execution_cancelled" : null;
          if(request.kind==="record_feedback_resolution"){
            await this.store.transaction(db=>new JobWatchResolutions().record(db,{...key,generation:claim.generation,
              episodeId:saved.job.activeEpisode,nativeCallId:call.id,action:reason?"cancel":"record"}));
            continue;
          }
          let operation: JobOperation;
          try {
            operation = reason ? await this.store.transaction(db => this.operations.cancelProposal(db, { ...key, generation: claim.generation,
              episodeId: saved.job.activeEpisode, nativeCallId: call.id, kind: request.kind, input: request, reason })) : await this.relay.advance(value);
          } catch (error) { if (error instanceof OperationRefused && error.code === "operation_busy") continue; throw error; }
          while (["reserved", "dispatched", "uncertain"].includes(operation.state.kind)) {
            if (operation.state.kind === "uncertain") {
              await this.store.transaction(async db => {
                const job = await this.jobs.get(db, key.ownerId, key.jobId, true);
                await this.jobs.transition(db, key.ownerId, key.jobId, { desired: job.desired, work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(operation.operationId) } });
              });
              await this.apply(key); return this.result(key);
            }
            await delay(250);
            saved = await this.read(key);
            const boundary = claim.origin.kind === "watch_repair"
              ? await this.store.transaction(db => this.watches.executionBoundary(db, { ...scope, kind: "inspect" })) : null;
            const cancellation = saved.pending.some(row => ["pause", "resume", "interrupt", "stop"].includes(row.payload.kind)) || saved.job.desired !== "running" ? "owner_control"
              : saved.pending.length ? "owner_steering" : boundary?.kind === "stopping" ? "repair_limit" : !await this.store.transaction(maintenanceAdmissionOpen) ? "installation_maintenance" : signal.aborted ? "execution_cancelled" : null;
            if (operation.state.kind === "reserved" && cancellation) {
              operation = await this.store.transaction(db => this.operations.cancelProposal(db, { ...key, generation: claim.generation,
                episodeId: value.episodeId, nativeCallId: value.nativeCallId, kind: request.kind, input: request, reason: cancellation }));
            } else operation = await this.relay.advance(value);
          }
          if (operation.state.kind === "cancelled" && operation.state.reason === "owner_approval") continue;
          await this.store.transaction(db => deliverCodingResult(db, { ...key, generation: claim.generation, operationId: operation.operationId, attemptId: operation.attemptId }));
        }
        // Delivery can commit before an acknowledgment reply is lost. Retry all
        // delivered results in this bounded cycle, including already-settled
        // native slots, before preparing the generation's release.
        const completed = await this.store.transaction(async db => (await db.query(`SELECT operation_id FROM birbcrew_ts.job_operations
          WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND state->>'kind'='completed' AND delivered_at IS NOT NULL
            AND NOT birbcrew_ts.job_result_settled(job_operations)
          ORDER BY operation_id LIMIT 25`, [key.ownerId, key.jobId, claim.generation])).rows);
        if (completed.length > 24) throw new OperationRefused("operation_conflict");
        for (const row of completed) await this.relay.releaseResult({ ...key, generation: claim.generation, operationId: row.operation_id });
        saved = await this.read(key);
        if (!saved.pending.some(row => row.payload.kind === "stop" || row.payload.kind === "interrupt")) {
          await this.store.transaction(db => this.questions.cancelUnfitBatch(db, key));
          saved = await this.read(key);
          const approvals = await this.store.transaction(db => repositoryApprovalWaits(db,key,saved.checkpoint));
          if (approvals.length && saved.checkpoint) {
            let checkpoint = saved.checkpoint;
            for (const slot of checkpoint.pending?.slots ?? []) if (slot.kind === "proposed" && slot.toolName === "ask_owner") checkpoint = settleCodingTool(checkpoint,
              { role:"toolResult",toolName:slot.toolName,toolCallId:slot.nativeCallId,timestamp:Date.now(),isError:true,content:[{type:"text",text:"Not opened: the batch yielded for repository approval."}] });
            await this.store.transaction(db => db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,checkpoint.episodeId,codingJson.stringify(checkpoint)]));
            saved = await this.read(key);
          }
          for (const slot of saved.checkpoint?.pending?.slots ?? []) if (slot.kind === "proposed" && slot.toolName === "ask_owner") {
            await this.store.transaction(db => this.questions.open(db, { ...key, episodeId: saved.job.activeEpisode, nativeCallId: slot.nativeCallId }));
          }
        }
      });
      if (pending) return pending;
      await worker.release(scope, this.effects);
      return this.finish(key);
    });
  }
}

export function codingJobActivities(controller: JobController): CodingJobActivities {
  return { runJobTick: key => controller.tick(key, { signal: Context.current().cancellationSignal, heartbeat: () => Context.current().heartbeat() }) };
}
