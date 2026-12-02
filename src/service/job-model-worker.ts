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
import { JobExecutions } from "./job-executions.ts";
import { JobStore } from "./job-store.ts";
import { OperationRefused, workerTermination } from "./job-operations.ts";
import { withJobWorkerLock } from "./job-worker-lock.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { segmentUsage } from "./usage-capture.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({ machine: digest, boot: z.uuid(), pid: z.int().positive(), ticks: z.string().regex(/^[0-9]+$/), uid: z.int().nonnegative() });
const success = z.strictObject({ kind: z.literal("result"), checkpoint: z.unknown().transform(parseCodingCheckpoint), text: utf8Text(65536), usage: segmentUsage });
const outcome = z.discriminatedUnion("kind", [success, z.strictObject({ kind: z.literal("failed") })]);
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
  run: (worker: { advance: (input: unknown, options: { profile: PiProfile; signal: AbortSignal; onText?: (text: string) => void | Promise<void> }) => Promise<JobModelSegment> }) => Promise<T>) {
  const config = configuration.parse(input);
  return withJobWorkerLock({ directory: config.directory, helper: config.helper }, async () => {
    const host = hostIdentity(), models = new JobModelSegments(), jobs = new JobStore();
    const fd = openSync(config.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const pinned = `/proc/self/fd/${fd}`, stopping = new AbortController();
    const pending = new Set<Promise<JobModelSegment>>();
    let active = true, accepting = true;
    const assertActive = () => { if (!active) throw hold(); };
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
    async function launch(segment: JobModelSegment, checkpoint: unknown, options: { profile: PiProfile; signal: AbortSignal; onText?: (text: string) => void | Promise<void> }) {
      if (read(segment)) throw hold();
      let saved: Record = { version: 1, installationId: config.installationId, jobId: segment.jobId, generation: segment.generation,
        workerId: segment.workerId, segmentId: segment.segmentId, inputDigest: segment.inputDigest, phase: { kind: "launching" } };
      persist(segment, saved);
      let child: z.infer<typeof identity> | null = null;
      let output: z.infer<typeof outcome>;
      try {
        const result = await runCodingPiSegment({ checkpoint, segmentId: segment.segmentId, signal: options.signal, onText: options.onText,
          onWorkerStarted(pid) {
            const stat = processStat(pid);
            child = identity.parse({ ...host, pid, ticks: stat.ticks, uid: stat.uid });
            if (child.uid !== process.getuid?.()) throw hold();
            saved = { ...saved, phase: { kind: "running", process: child } }; persist(segment, saved);
          },
        }, options.profile);
        output = success.parse({ kind: "result", checkpoint: result.checkpoint, text: result.text, usage: result.usage });
      } catch { output = { kind: "failed" }; }
      // runCodingPiSegment settles after native close, including launch refusal
      // and cancellation. Neither a timeout nor heartbeat manufactures this proof.
      return settle(segment, saved, child, output, "native_child_closed");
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
    async function advance(input: unknown, options: { profile: PiProfile; signal: AbortSignal; onText?: (text: string) => void | Promise<void> }): Promise<JobModelSegment> {
      assertActive(); const value = request.parse(input);
      if (options.profile.invocationGroup !== undefined) throw new OperationRefused("operation_conflict");
      if (value.jobId !== config.jobId) throw new OperationRefused("operation_conflict");
      const scope = { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId };
      const claim = await store.transaction(async db => {
        const segment = await models.reserve(db, value);
        const claim = await models.claimStart(db, { ...scope, segmentId: segment.segmentId });
        const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND episode_id=$2`, [value.ownerId, segment.episodeId]);
        return { ...claim, checkpoint: parseCodingCheckpoint(row?.checkpoint) };
      });
      if (claim.kind === "settled") return claim.segment;
      const operationId = operationIdSchema.parse(claim.segment.segmentId);
      const markRecovery = async () => store.transaction(async db => {
        await new JobExecutions().heartbeat(db, scope);
        const job = await jobs.get(db, value.ownerId, value.jobId, true);
        if (job.execution.kind !== "recovery_required") await jobs.transition(db, value.ownerId, value.jobId,
          { desired: job.desired, work: "blocked", execution: { kind: "recovery_required", operationId } });
      });
      let saved: Record;
      try { saved = claim.kind === "start" ? await launch(claim.segment, claim.checkpoint, { ...options, signal: AbortSignal.any([options.signal, stopping.signal]) }) : reconcile(claim.segment); }
      catch (error) { await markRecovery(); throw error; }
      if (saved.phase.kind !== "settled") throw hold();
      const target = { ...scope, segmentId: claim.segment.segmentId };
      if (saved.phase.outcome.kind === "failed") {
        // Unknown usage and partial model text remain abandoned. Recovery and
        // controls decide whether this execution may be released or resumed.
        const termination = saved.phase.termination;
        return store.transaction(async db => {
          const job = await jobs.get(db, value.ownerId, value.jobId, true);
          const { rows: [urgent] } = await db.query(`SELECT payload->>'kind' AS kind FROM birbcrew_ts.job_commands
            WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted' AND payload->>'kind' IN ('interrupt','stop')
            ORDER BY (payload->>'kind'='stop') DESC,admission_sequence LIMIT 1`, [value.jobId]);
          const reason = urgent?.kind === "stop" || job.desired === "stopped" ? "stopped" : urgent?.kind === "interrupt" ? "interrupted" : "worker_lost";
          const abandoned = await models.abandon(db, { ...target, reason, termination });
          await jobs.transition(db, value.ownerId, value.jobId,
            { desired: reason === "stopped" ? "stopped" : job.desired, work: reason === "worker_lost" ? "blocked" : job.work,
              execution: reason === "worker_lost" ? { kind: "recovery_required", operationId } : { kind: "stopping", operationId, generation: value.generation } });
          return abandoned;
        });
      }
      const output = saved.phase.outcome, termination = saved.phase.termination;
      return store.transaction(db => models.complete(db, { ...target, checkpoint: output.checkpoint, text: output.text, usage: output.usage, termination }));
    }
    try {
      return await run({ advance(input, options) {
        if (!accepting) return Promise.reject(hold());
        if (pending.size) return Promise.reject(new OperationRefused("operation_busy"));
        const work = advance(input, options); pending.add(work);
        void work.then(() => pending.delete(work), () => pending.delete(work)); return work;
      } });
    } finally {
      accepting = false; stopping.abort();
      try { await Promise.allSettled(pending); } finally { active = false; closeSync(fd); }
    }
  });
}
