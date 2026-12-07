import { workerTermination } from "./job-operation-contract.ts";
import { codingJson } from "./coding-json.ts";
import { randomUUID, createHash } from "node:crypto";
import { constants, openSync, closeSync, readFileSync, writeFileSync, fstatSync, fsyncSync, renameSync, unlinkSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { utf8Text, operationIdSchema } from "@birbcrew/client/contract";
import type { MemberStore } from "./store.ts";
import type { PiProfile } from "./pi.ts";
import { runCodingPiSegment } from "./pi-coding.ts";
import { parseCodingCheckpoint } from "./pi-coding-state.ts";
import { JobModelSegments, type JobModelSegment } from "./job-model-segments.ts";
import { JobExecutions, jobExecutionAdoption, type JobExecution } from "./job-executions.ts";
import { JobStore } from "./job-store.ts";
import { OperationRefused } from "./job-operations.ts";
import type { JobEffects } from "./job-effects.ts";
import { withJobWorkerLock } from "./job-worker-lock.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { segmentUsage } from "./usage-capture.ts";
import { recoveryCleanupRequest } from "./job-recovery-cleanups.ts";
import { CodingContextRejected, codingContextRefusal } from "./pi-coding-context.ts";
import { JobWatch } from "./job-watch.ts";
import { WatchModelRefused,watchModelRefusal } from "./job-watch-limit.ts";
import { runCodingSummary } from "./pi-coding-summary.ts";
import type { PiHost } from "./pi-launch.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({ machine: digest, boot: z.uuid(), pid: z.int().positive(), ticks: z.string().regex(/^[0-9]+$/), uid: z.int().nonnegative() });
const success = z.strictObject({ kind: z.literal("result"), checkpoint: z.unknown().transform(parseCodingCheckpoint), text: utf8Text(65536), usage: segmentUsage });
const summarySuccess = z.strictObject({ kind: z.literal("summary_result"), accepted: z.boolean(), sourceId: z.uuid(), sourceDigest: digest, responseDigest: digest,
  text: z.string().max(65536).refine(text => text.isWellFormed() && Buffer.byteLength(text) <= 65536), usage: segmentUsage });
const outcome = z.discriminatedUnion("kind", [success, z.strictObject({ kind: z.literal("failed") }),
  z.strictObject({ kind: z.literal("input_rejected"), budget: codingContextRefusal }),
  watchModelRefusal.extend({kind:z.literal("watch_rejected")}),summarySuccess]);
const record = z.strictObject({ version: z.literal(1), installationId: z.uuid(), jobId: z.uuid(), generation: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  workerId: z.uuid(), segmentId: z.uuid(), inputDigest: digest,
  phase: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("launching") }),
    z.strictObject({ kind: z.literal("running"), process: identity }),
    z.strictObject({ kind: z.literal("settled"), process: identity.nullable(), termination: workerTermination, outcome }),
  ]),
});
type Record = z.infer<typeof record>;
const configuration = z.strictObject({ directory: z.string().startsWith("/"), helper: z.string().startsWith("/"), installationId: z.uuid(), jobId: z.uuid() });
const request = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid(), generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid(), episodeId: z.uuid() });
const summaryRequest = request.extend({ sourceId: z.uuid() });
const executionScope = request.omit({ episodeId: true });
type SegmentOptions = { profile: PiProfile; signal: AbortSignal; onText?: (text: string) => void | Promise<void> };
type ReleaseRuntime = Pick<JobEffects, "adopt" | "quiesce">;
type ScopedWorker = {
  advance(input: unknown, options: SegmentOptions): Promise<JobModelSegment>;
  summarize(input: unknown, options: SegmentOptions): Promise<JobModelSegment>;
  release(input: unknown, runtime: ReleaseRuntime): Promise<JobExecution>;
  releaseRecovery(input: unknown, runtime: ReleaseRuntime): Promise<JobExecution>;
};
const hold = () => new OperationRefused("recovery_required");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

function hostIdentity() {
  const machine = z.string().regex(/^[a-f0-9]{32}$/).parse(readFileSync("/etc/machine-id", "utf8").trim());
  return { machine: createHash("sha256").update(machine).digest("hex"),
    boot: z.uuid().parse(readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) };
}
function processStat(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { ticks: z.string().regex(/^[0-9]+$/).parse(fields[19]), uid: fstatProc(pid), state: fields[0] };
}
function fstatProc(pid: number) {
  const fd = openSync(`/proc/${pid}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { return fstatSync(fd).uid; } finally { closeSync(fd); }
}
function processGone(child: z.infer<typeof identity>) {
  let current: ReturnType<typeof processStat>;
  try { current = processStat(child.pid); } catch (error) { if (missing(error)) return true; throw error; }
  if (current.ticks !== child.ticks || current.uid !== child.uid) return true;
  if (current.state !== "Z" && current.state !== "X") return false;
  // A leader may be a zombie while other threads still execute. Every listed
  // thread must be dead, and no new thread may appear during that observation.
  try {
    const tasks = `/proc/${child.pid}/task`, before = readdirSync(tasks).sort();
    for (const task of before) {
      const stat = readFileSync(`${tasks}/${task}/stat`, "utf8"), state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      if (state !== "Z" && state !== "X") return false;
    }
    if (before.join(",") !== readdirSync(tasks).sort().join(",")) return false;
    current = processStat(child.pid);
    return current.ticks !== child.ticks || current.uid !== child.uid || current.state === "Z" || current.state === "X";
  } catch (error) { if (missing(error)) return false; throw error; }
}

/** Owns the kernel job lock across the caller's model/tool batch. The private
 * process receipt is persisted synchronously before Pi receives its first input.
 * SQL retries consume a saved result, or retain an honest recovery hold. */
export async function withJobModelWorker<T>(input: unknown, store: Pick<MemberStore, "transaction">,
  run: (worker: ScopedWorker) => Promise<T>) {
  const config = configuration.parse(input);
  return withJobWorkerLock({ directory: config.directory, helper: config.helper }, async () => {
    const host = hostIdentity(), models = new JobModelSegments(), jobs = new JobStore(), executions = new JobExecutions(),watches=new JobWatch();
    const fd = openSync(config.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const pinned = `/proc/self/fd/${fd}`, stopping = new AbortController();
    const pending = new Set<Promise<JobModelSegment>>();
    const owned = new Set<Promise<unknown>>();
    let releasing: Promise<JobExecution> | undefined;
    let phase: "open" | "sealed" | "closing" | "closed" = "open";
    const assertActive = () => { if (phase === "closed") throw hold(); };
    function track<R>(work: Promise<R>) {
      owned.add(work); void work.then(() => owned.delete(work), () => owned.delete(work)); return work;
    }
    const path = (segment: JobModelSegment) => join(pinned, `${segment.segmentId}.json`);
    function read(segment: JobModelSegment): Record | null {
      assertActive(); let file: number;
      try { file = openSync(path(segment), constants.O_RDONLY | constants.O_NOFOLLOW); }
      catch (error) { if (missing(error)) return null; throw error; }
      try {
        const stat = fstatSync(file);
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 3 * 1024 * 1024) throw hold();
        const saved = record.parse(JSON.parse(readFileSync(file, "utf8")));
        if (saved.installationId !== config.installationId || saved.jobId !== segment.jobId || saved.generation !== segment.generation ||
            saved.workerId !== segment.workerId || saved.segmentId !== segment.segmentId || saved.inputDigest !== segment.inputDigest ||
            (saved.phase.kind === "settled" && saved.phase.termination.workerId !== segment.workerId)) throw hold();
        return saved;
      } finally { closeSync(file); }
    }
    function persist(segment: JobModelSegment, saved: Record) {
      assertActive(); const bytes = JSON.stringify(record.parse(saved));
      if (Buffer.byteLength(bytes) > 3 * 1024 * 1024) throw hold();
      const temporary = join(pinned, `.${randomUUID()}.tmp`);
      const file = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        try { writeFileSync(file, bytes); fsyncSync(file); } finally { closeSync(file); }
        renameSync(temporary, path(segment)); fsyncSync(fd);
      }
      finally { try { unlinkSync(temporary); } catch (error) { if (!missing(error)) throw error; } }
    }
    function settle(segment: JobModelSegment, saved: Record, process: z.infer<typeof identity> | null, output: z.infer<typeof outcome>, observation: string) {
      const terminatedAt = new Date().toISOString();
      const termination = { workerId: segment.workerId, terminatedAt, evidenceDigest: canonicalDigest({ saved, process, observation, terminatedAt }) };
      const next: Record = { ...saved, phase: { kind: "settled", process, termination, outcome: output } };
      persist(segment, next); return next;
    }
    async function launch(segment: JobModelSegment, checkpoint: unknown, options: SegmentOptions) {
      if (read(segment)) throw hold();
      let saved: Record = { version: 1, installationId: config.installationId, jobId: segment.jobId, generation: segment.generation,
        workerId: segment.workerId, segmentId: segment.segmentId, inputDigest: segment.inputDigest, phase: { kind: "launching" } };
      persist(segment, saved);
      let child: z.infer<typeof identity> | null = null;
      let output: z.infer<typeof outcome>;
      const onCodingInput:NonNullable<PiHost["onCodingInput"]>=budget=>store.transaction(db=>watches.requireModelInput(db,{
        ownerId:segment.ownerId,jobId:segment.jobId,generation:segment.generation,workerId:segment.workerId,segmentId:segment.segmentId,budget}));
      let text = "", validText = "", persistedText = "", writtenAt = 0;
      const writeProgress = async () => {
        if (!validText || validText === persistedText) return;
        await store.transaction(db => models.recordText(db, { ownerId: segment.ownerId, jobId: segment.jobId,
          generation: segment.generation, workerId: segment.workerId, segmentId: segment.segmentId, text: validText }));
        persistedText = validText; writtenAt = performance.now();
      };
      const onWorkerStarted = (pid: number) => {
        const stat = processStat(pid);
        child = identity.parse({ ...host, pid, ticks: stat.ticks, uid: stat.uid });
        if (child.uid !== process.getuid?.()) throw hold();
        saved = { ...saved, phase: { kind: "running", process: child } }; persist(segment, saved);
        return undefined;
      };
      try {
        if (segment.purpose.kind === "episode_summary") {
          output = summarySuccess.parse(await runCodingSummary({ request: segment.purpose.request, signal: options.signal, onWorkerStarted,
            onCodingInput }, options.profile));
        } else {
          const result = await runCodingPiSegment({ checkpoint, segmentId: segment.segmentId, signal: options.signal,
            async onText(delta) {
              text += delta;
              const parsed = utf8Text(65536).min(1).safeParse(text);
              if (parsed.success) validText = parsed.data;
              if (!persistedText || performance.now() - writtenAt >= 250) await writeProgress();
              await options.onText?.(delta);
            },
            onWorkerStarted,
            onCodingInput,
          }, options.profile);
          output = success.parse({ kind: "result", checkpoint: result.checkpoint, text: result.text, usage: result.usage });
        }
      } catch (error) { output = error instanceof CodingContextRejected ? { kind: "input_rejected", budget: error.budget } :
        error instanceof WatchModelRefused?{kind:"watch_rejected",...error.refusal}:{ kind: "failed" }; }
      // runCodingPiSegment settles after native close, including launch refusal
      // and cancellation. Neither a timeout nor heartbeat manufactures this proof.
      const settled = settle(segment, saved, child, output, "native_child_closed");
      if (output.kind === "failed") await writeProgress();
      return settled;
    }
    function reconcile(segment: JobModelSegment) {
      const saved = read(segment); if (!saved) throw hold();
      if (saved.phase.kind === "settled") return saved;
      if (saved.phase.kind !== "running") throw hold();
      const child = saved.phase.process;
      if (child.machine !== host.machine || child.boot !== host.boot) throw hold();
      if (!processGone(child)) throw hold();
      return settle(segment, saved, child, { kind: "failed" }, "recorded_process_absent_or_replaced");
    }
    async function advance(input: unknown, options: SegmentOptions, kind: "coding" | "episode_summary"): Promise<JobModelSegment> {
      assertActive(); const value = (kind === "coding" ? request : summaryRequest).parse(input);
      if (options.profile.invocationGroup !== undefined) throw new OperationRefused("operation_conflict");
      if (value.jobId !== config.jobId) throw new OperationRefused("operation_conflict");
      const scope = { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId };
      const claim = await store.transaction(async db => {
        const segment = "sourceId" in value ? await models.reserveSummary(db, value) : await models.reserve(db, value);
        const claim = await models.claimStart(db, { ...scope, segmentId: segment.segmentId });
        const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND episode_id=$2`, [value.ownerId, segment.episodeId]);
        return { ...claim, checkpoint: parseCodingCheckpoint(codingJson.read(row?.checkpoint)) };
      });
      if (claim.kind === "settled") return claim.segment;
      const operationId = operationIdSchema.parse(claim.segment.segmentId);
      const markRecovery = async () => store.transaction(async db => {
          await executions.heartbeat(db, scope);
        const job = await jobs.get(db, value.ownerId, value.jobId, true);
        if (job.execution.kind !== "recovery_required") await jobs.transition(db, value.ownerId, value.jobId,
          { desired: job.desired, work: "blocked", execution: { kind: "recovery_required", operationId } });
      });
      let saved: Record;
      try { saved = claim.kind === "start" ? await launch(claim.segment, claim.checkpoint, { ...options, signal: AbortSignal.any([options.signal, stopping.signal]) }) : reconcile(claim.segment); }
      catch (error) { await markRecovery(); throw error; }
      if (saved.phase.kind !== "settled") throw hold();
      const target = { ...scope, segmentId: claim.segment.segmentId };
      if(saved.phase.outcome.kind==="watch_rejected"){
        const refusal=saved.phase.outcome,termination=saved.phase.termination;
        return store.transaction(db=>models.refuseWatchInput(db,{...target,cycleId:refusal.cycleId,reason:refusal.reason,termination}));
      }
      if (saved.phase.outcome.kind === "input_rejected") {
        const budget = saved.phase.outcome.budget, termination = saved.phase.termination;
        const committed = await store.transaction(db => models.refuseInput(db, { ...target, budget, termination }));
        console.error(JSON.stringify({ event: "coding_model_input_rejected", jobId: value.jobId, segmentId: committed.segmentId, stage: budget.stage, providerRequests: 0 }));
        return committed;
      }
      if (saved.phase.outcome.kind === "failed") {
        // Unknown usage and partial model text remain abandoned. Recovery and
        // controls decide whether this execution may be released or resumed.
        const termination = saved.phase.termination;
        return store.transaction(async db => {
          const job = await jobs.get(db, value.ownerId, value.jobId, true);
          const { rows: [urgent] } = await db.query(`SELECT payload->>'kind' AS kind FROM birbcrew_ts.job_commands
            WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted' AND payload->>'kind' IN ('interrupt','stop')
            ORDER BY (payload->>'kind'='stop') DESC,admission_sequence LIMIT 1`, [value.jobId]);
          const boundary=urgent?.kind==="stop" || urgent?.kind==="interrupt" || job.desired==="stopped"?null:
            await watches.executionBoundary(db,{...scope,kind:"inspect"});
          const reason = urgent?.kind === "stop" || job.desired === "stopped" ? "stopped" :
            urgent?.kind === "interrupt" || boundary?.kind==="stopping" ? "interrupted" : "worker_lost";
          const abandoned = await models.abandon(db, { ...target, reason, termination });
          await jobs.transition(db, value.ownerId, value.jobId,
            { desired: reason === "stopped" ? "stopped" : job.desired, work: reason === "worker_lost" ? "blocked" : job.work,
              execution: reason === "worker_lost" ? { kind: "recovery_required", operationId } : { kind: "stopping", operationId, generation: value.generation } });
          return abandoned;
        });
      }
      const output = saved.phase.outcome, termination = saved.phase.termination;
      if (output.kind === "summary_result") {
        const { kind: _, ...result } = output;
        const committed = await store.transaction(db => models.completeSummary(db, { ...target, ...result, termination }));
        console.error(JSON.stringify({ event: "coding_episode_summary_settled", jobId: value.jobId, segmentId: committed.segmentId,
          sourceId: result.sourceId, state: committed.state.kind, usageState: result.usage.state }));
        return committed;
      }
      const committed = await store.transaction(db => models.complete(db, { ...target, checkpoint: output.checkpoint, text: output.text, usage: output.usage, termination }));
      if (committed.state.kind === "rejected") console.error(JSON.stringify({ event: "coding_model_capacity_rejected", jobId: value.jobId, segmentId: committed.segmentId, reason: committed.state.reason }));
      return committed;
    }
    async function release(input: unknown, runtime: ReleaseRuntime, recovery?: z.infer<typeof recoveryCleanupRequest>["effects"]) {
      assertActive(); const value = executionScope.parse(input), owner = { ownerId: value.ownerId, jobId: value.jobId };
      if (value.jobId !== config.jobId) throw new OperationRefused("operation_conflict");
      const prior = await store.transaction(async db => {
        await jobs.get(db, value.ownerId, value.jobId, true);
        const claim = await executions.get(db, owner);
        if (!claim || claim.workerId !== value.workerId || claim.generation !== value.generation) throw new OperationRefused("stale_generation");
        if ("cleanup" in claim.state && claim.state.cleanup.installationId !== config.installationId) throw hold();
        if (recovery && claim.state.kind !== "active" && !("cleanup" in claim.state)) throw new OperationRefused("operation_conflict");
        if (claim.state.kind !== "released" && !(await db.query(`SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE`)).rowCount) throw hold();
        if (claim.state.kind === "active") await executions.heartbeat(db, value);
        return claim;
      });
      if (phase === "open") phase = "sealed";
      if (prior.state.kind === "released") return prior;
      stopping.abort(); await Promise.allSettled(pending);
      if (prior.state.kind === "active") {
        const adopted = await runtime.adopt(jobExecutionAdoption(prior));
        if (adopted.generation !== value.generation) throw new OperationRefused("operation_conflict");
      }
      const prepared = prior.state.kind === "releasing" ? prior : await store.transaction(async db => {
        await executions.heartbeat(db, value);
        const job = await jobs.get(db, value.ownerId, value.jobId, true);
        const { rows: [row] } = await db.query(`SELECT segment_id FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND worker_id=$2`, [value.ownerId, value.workerId]);
        const model = row ? await models.get(db, { ownerId: value.ownerId, segmentId: row.segment_id }) : null;
        const at = new Date().toISOString(), lock = fstatSync(fd, { bigint: true }), parent = processStat(process.pid);
        let proof = workerTermination.parse({ workerId: value.workerId, terminatedAt: at, evidenceDigest: canonicalDigest({
          installationId: config.installationId, ...value, ...host, parent: { pid: process.pid, ...parent },
          device: lock.dev.toString(), inode: lock.ino.toString(), noModelStartIntent: model === null || model.state.kind === "reserved", at,
        }) });
        if (model && (model.jobId !== value.jobId || model.generation !== value.generation)) throw new OperationRefused("operation_conflict");
        if (model && model.state.kind !== "reserved" && model.state.kind !== "started") proof = model.state.termination;
        else if (model) {
          const { rows: [urgent] } = await db.query(`SELECT payload->>'kind' AS kind FROM birbcrew_ts.job_commands WHERE job_id=$1
            AND receipt->'outcome'->>'kind'='admitted' AND payload->>'kind' IN ('stop','interrupt','message')
            ORDER BY CASE payload->>'kind' WHEN 'stop' THEN 0 WHEN 'interrupt' THEN 1 ELSE 2 END,admission_sequence LIMIT 1`, [value.jobId]);
          let reason: "stopped" | "interrupted" | "paused" | "owner_steering" | "worker_lost" | "failed" =
            job.desired === "stopped" || urgent?.kind === "stop" ? "stopped" : urgent?.kind === "interrupt" ? "interrupted" :
              job.desired === "paused" ? "paused" : urgent?.kind === "message" ? "owner_steering" : "failed";
          if (model.state.kind === "reserved") { if (read(model)) throw hold(); }
          else {
            const physical = reconcile(model);
            if (physical.phase.kind !== "settled") throw hold();
            const boundary=reason==="stopped" || reason==="interrupted"?null:await watches.executionBoundary(db,{...value,kind:"inspect"});
            if(boundary?.kind==="stopping")reason="interrupted";
            if (physical.phase.outcome.kind !== "failed" && reason !== "stopped" && reason !== "interrupted") throw new OperationRefused("operation_busy");
            proof = physical.phase.termination;
            if (reason !== "stopped" && reason !== "interrupted") reason = "worker_lost";
          }
          await models.abandon(db, { ...value, segmentId: model.segmentId, reason, termination: proof });
          if (reason === "worker_lost") await jobs.transition(db, value.ownerId, value.jobId, { desired: job.desired, work: "blocked",
            execution: { kind: "recovery_required", operationId: operationIdSchema.parse(model.segmentId) } });
        }
        return executions.prepareRelease(db, { ...value, termination: proof,
          ...(recovery ? { cleanup: { installationId: config.installationId, effects: recovery } } : {}) });
      });
      if (prepared.state.kind === "active") throw hold();
      // SQL is durably fenced before this cross-process call. A failed or lost
      // reply leaves a discoverable release intent, never a fresh model launch.
      const effects = await runtime.quiesce({ jobId: value.jobId, generation: value.generation });
      const termination = prepared.state.termination;
      return store.transaction(db => executions.release(db, { ...value, termination, installationId: config.installationId, effects }));
    }
    function beginRelease(input: unknown, runtime: ReleaseRuntime, recovery?: z.infer<typeof recoveryCleanupRequest>["effects"]) {
      if (phase === "closing" || phase === "closed") return Promise.reject(hold());
      if (releasing) return Promise.reject(new OperationRefused("operation_busy"));
      const work = release(input, runtime, recovery); releasing = work;
      void work.then(() => { releasing = undefined; }, () => { releasing = undefined; }); return track(work);
    }
    function beginAdvance(input: unknown, options: SegmentOptions, kind: "coding" | "episode_summary") {
        if (phase !== "open") return Promise.reject(hold());
        if (owned.size) return Promise.reject(new OperationRefused("operation_busy"));
        const work = advance(input, options, kind); pending.add(work);
        void work.then(() => pending.delete(work), () => pending.delete(work)); return track(work);
    }
    try {
      return await run({ advance(input, options) { return beginAdvance(input, options, "coding"); },
        summarize(input, options) { return beginAdvance(input, options, "episode_summary"); }, release(input, runtime) {
        return beginRelease(input, runtime);
      }, releaseRecovery(input, runtime) {
        const { effects, ...scope } = recoveryCleanupRequest.parse(input);
        return beginRelease(scope, runtime, effects);
      } });
    } finally {
      phase = "closing"; stopping.abort();
      try { await Promise.allSettled(owned); } finally { phase = "closed"; closeSync(fd); }
    }
  });
}
