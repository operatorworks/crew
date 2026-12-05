import { brokerWorkerEvidence, brokerWorkerFactsBytes } from "./job-broker-facts.ts";
import { constants, fstatSync, readFileSync } from "node:fs";
import { lstat, open, readdir, realpath, rename, statfs, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { physicalStartDecision } from "./job-physical-start-contract.ts";
import { brokerAdoption, brokerAttempt, brokerDeath, brokerExit, brokerHandle, brokerIntent, brokerRegistry, brokerRegistryIdentity, brokerScope, brokerTarget, brokerRefusalCode, type BrokerAttempt } from "./job-broker-contract.ts";
import { operationResult } from "./job-operation-contract.ts";

const identity = brokerRegistryIdentity;
// Full facts, worst JSON escaping of the 32 KiB display, and process receipts.
const completionReserveBytes = brokerWorkerFactsBytes + 256 * 1024;
const configuration = identity.extend({ directory: z.string().refine(value => isAbsolute(value) && value !== "/"),
  lockDescriptor: z.int().min(3).max(64) });
const completion = z.strictObject({ result: operationResult, exit: brokerExit, death: brokerDeath, outputDigest: z.string().regex(/^[a-f0-9]{64}$/), worker: brokerWorkerEvidence.optional() });
type Registry = z.infer<typeof brokerRegistry>;
export class BrokerStateRefused extends Error {
  readonly code: z.infer<typeof brokerRefusalCode>;
  constructor(code: BrokerStateRefused["code"]) { super(code); this.name = "BrokerStateRefused"; this.code = code; }
}
const refuse = (code: BrokerStateRefused["code"]): never => { throw new BrokerStateRefused(code); };
const hold = (): never => refuse("broker_recovery_required");
const unproven = (attempt: BrokerAttempt) => !["completed", "retired"].includes(attempt.phase.kind) && !(attempt.phase.kind === "uncertain" && attempt.phase.death);
function lost(attempt: BrokerAttempt, reason: Extract<BrokerAttempt["phase"], { kind: "uncertain" }>["reason"]) {
  const phase = attempt.phase;
  if (phase.kind === "completed" || phase.kind === "retired" || phase.kind === "uncertain") return attempt;
  const launch = phase.kind === "intent" ? { kind: "intent" } : phase.kind === "gated" ? { kind: "gated", handle: phase.handle } :
    { kind: "spent", handle: phase.handle, start: phase.start };
  return brokerAttempt.parse({ ...attempt, phase: { kind: "uncertain", launch, reason, death: null,
    ...(phase.closeObservation ? { closeObservation: phase.closeObservation } : {}) } });
}

/** Physical receipts, never logical permission. The caller holds a real kernel
 * directory lock inherited across exec. Root service admission and SQL start
 * claims remain independent boundaries; opening state never grants a start. */
export class BrokerState {
  private tail = Promise.resolve();
  private broken = false;
  private initialized = false;
  private readonly config: z.infer<typeof configuration>;
  private readonly root: string;
  private value: Registry;
  private constructor(config: z.infer<typeof configuration>, value: Registry) {
    this.config = config; this.root = `/proc/self/fd/${config.lockDescriptor}`; this.value = value;
  }
  /** Explicit first provisioning only. A surviving marker or any file refuses
   * initialization; loss of an existing registry cannot silently start over. */
  static async create(input: unknown) { return this.acquire(input, true); }
  static async open(input: unknown) { return this.acquire(input, false); }
  private static async acquire(input: unknown, create: boolean) {
    const config = configuration.parse(input);
    const state = new BrokerState(config, brokerRegistry.parse({ ...identity.strip().parse(config), version: 1, jobs: [], attempts: [] }));
    await state.verify();
    if (create) {
      if ((await readdir(state.root)).length) return hold();
      await state.writeNew("broker-instance.json", JSON.stringify(identity.strip().parse(config)));
      await state.persist(state.value); state.initialized = true;
    } else {
      try {
        const marker = identity.parse(await state.read("broker-instance.json"));
        const saved = brokerRegistry.parse(await state.read("broker.json"));
        if (canonicalDigest(marker) !== canonicalDigest(identity.strip().parse(config)) || canonicalDigest(identity.strip().parse(saved)) !== canonicalDigest(marker)) return hold();
        state.value = saved; state.initialized = true;
        // A new service cannot possess the old one's live pipe. Even a retained
        // gated handle is read/termination evidence, never permission to reopen.
        await state.persist({ ...saved, jobs: saved.jobs.map(job => job.phase === "active" ? { ...job, phase: "quiescing" } : job),
          attempts: saved.attempts.map(attempt => lost(attempt, "service_restarted")) });
      } catch { return hold(); }
    }
    return state;
  }
  private async verify() {
    if (this.broken) return hold();
    try {
      const uid = process.getuid?.(), fd = this.config.lockDescriptor;
      if (uid === undefined || uid !== process.geteuid?.()) return hold();
      const metadata = await lstat(this.config.directory, { bigint: true }), pinned = fstatSync(fd, { bigint: true });
      const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
      const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/m.exec(info);
      if (!metadata.isDirectory() || metadata.uid !== BigInt(uid) || (metadata.mode & 0o7777n) !== 0o700n || !pinned.isDirectory() ||
        metadata.dev !== pinned.dev || metadata.ino !== pinned.ino || await realpath(this.config.directory) !== this.config.directory ||
        !lock || Number(lock[1]) !== process.pid || BigInt(lock[2]) !== pinned.ino) return hold();
      if (this.initialized && (canonicalDigest(await this.read("broker-instance.json")) !== canonicalDigest(identity.strip().parse(this.config)) ||
        canonicalDigest(await this.read("broker.json")) !== canonicalDigest(this.value))) return hold();
    } catch { this.broken = true; return hold(); }
  }
  private serial<T>(run: () => Promise<T>) {
    const next = this.tail.then(async () => { await this.verify(); return run(); });
    this.tail = next.then(() => {}, () => {}); return next;
  }
  async snapshot() { return this.serial(async () => structuredClone(this.value)); }
  private authority(scope: z.infer<typeof effectScope>, active = false) {
    const saved = this.value.jobs.find(job => job.jobId === scope.jobId);
    if (!saved || saved.generation !== scope.generation || (active && saved.phase !== "active")) return refuse("stale_generation");
    return saved;
  }
  private find(target: z.infer<typeof brokerTarget>) {
    this.authority(target);
    return this.retained(target);
  }
  private retained(target: z.infer<typeof brokerTarget>) {
    const saved = this.value.attempts.find(attempt => attempt.operationId === target.operationId || attempt.attemptId === target.attemptId);
    if (!saved || canonicalDigest(brokerTarget.strip().parse(saved)) !== canonicalDigest(target)) return refuse("broker_conflict");
    return saved;
  }
  private observation(target: z.infer<typeof brokerTarget>) {
    const saved = this.retained(target);
    if (saved.phase.kind !== "retired") this.authority(target);
    return saved;
  }
  private async replace(attempt: BrokerAttempt) {
    const parsed = brokerAttempt.parse(attempt);
    await this.persist({ ...this.value, attempts: this.value.attempts.map(prior => prior.attemptId === parsed.attemptId ? parsed : prior) });
    return structuredClone(parsed);
  }
  adopt(input: unknown) {
    const value = brokerAdoption.parse(input);
    return this.serial(async () => {
      const prior = this.value.jobs.find(job => job.jobId === value.jobId);
      if (prior?.generation === value.previousGeneration + 1 && prior.adoptionId === value.adoptionId) return prior.generation;
      if ((prior?.generation ?? 0) !== value.previousGeneration) return refuse("stale_generation");
      if ((prior && prior.phase !== "quiesced") || this.value.attempts.some(attempt => attempt.jobId === value.jobId && attempt.phase.kind !== "retired")) return hold();
      const next = { jobId: value.jobId, generation: value.previousGeneration + 1, adoptionId: value.adoptionId, phase: "active" } satisfies z.infer<typeof brokerRegistry>["jobs"][number];
      await this.persist({ ...this.value, jobs: [...this.value.jobs.filter(job => job.jobId !== value.jobId), next] }); return next.generation;
    });
  }
  reserve(input: unknown) {
    const value = brokerIntent.parse(input);
    return this.serial(async () => {
      this.authority(value);
      const prior = this.value.attempts.find(attempt => attempt.operationId === value.operationId || attempt.attemptId === value.attemptId);
      if (prior) {
        if (canonicalDigest(brokerIntent.strip().parse(prior)) !== canonicalDigest(value)) return refuse("broker_conflict");
        return { fresh: false, attempt: structuredClone(prior) };
      }
      this.authority(value, true);
      if (this.value.attempts.filter(unproven).length >= 4) return refuse("broker_busy");
      const attempt = brokerAttempt.parse({ ...value, phase: { kind: "intent" } });
      const pending = [...this.value.attempts, attempt];
      const reservedBytes = pending.filter(value => ["intent", "gated", "gate_spent", "running"].includes(value.phase.kind)).length * completionReserveBytes;
      if (Buffer.byteLength(JSON.stringify({ ...this.value, attempts: pending })) + reservedBytes > 32 * 1024 ** 2) return refuse("broker_capacity");
      await this.persist({ ...this.value, attempts: pending });
      return { fresh: true, attempt: structuredClone(attempt) };
    });
  }
  status(input: unknown) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => structuredClone(this.observation(target)));
  }
  retainHandle(input: unknown, handleInput: unknown) {
    const target = brokerTarget.parse(input), handle = brokerHandle.parse(handleInput);
    return this.serial(async () => {
      this.authority(target, true); const attempt = this.find(target);
      if (attempt.phase.kind === "gated" && canonicalDigest(attempt.phase.handle) === canonicalDigest(handle)) return structuredClone(attempt);
      if (attempt.phase.kind !== "intent" || attempt.phase.closeObservation) return refuse("broker_conflict");
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { kind: "gated", handle } }));
    });
  }
  /** Called with the independently COMMITTED SQL decision while the actual
   * one-shot pipe is still held. Persist before writing any gate/input bytes.
   * Every replay fails; status/inspection can never return this permission. */
  spendGate(input: unknown, decisionInput: unknown) {
    const target = brokerTarget.parse(input), decision = physicalStartDecision.parse(decisionInput);
    return this.serial(async () => {
      this.authority(target, true); const attempt = this.find(target);
      if (decision.kind !== "claimed" || attempt.phase.kind !== "gated" || attempt.phase.closeObservation) return hold();
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { kind: "gate_spent", handle: attempt.phase.handle, start: decision.receipt } }));
    });
  }
  /** Persist the single handoff and write its exact saved nonce while still
   * holding the authority queue. Stop cannot seal between these operations.
   * This is a pipe handoff, not evidence of worker completion or SQL authority. */
  openGate(input: unknown, pipe: Writable) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      this.authority(target, true); const attempt = this.find(target);
      if (attempt.phase.kind !== "gate_spent" || attempt.phase.closeObservation || pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      const running = await this.replace(brokerAttempt.parse({ ...attempt, phase: { ...attempt.phase, kind: "running" } }));
      if (pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      pipe.write(Buffer.from(attempt.phase.handle.nonce + "\n"));
      return running;
    });
  }
  /** An actual supervisor close is independent of output and whole-scope death.
   * Missing observation after manager loss never implies successful exit. */
  recordExit(input: unknown, exitInput: unknown) {
    const target = brokerTarget.parse(input), exit = brokerExit.parse(exitInput);
    return this.serial(async () => {
      const attempt = this.find(target), phase = attempt.phase;
      if (phase.kind === "retired") return refuse("broker_conflict");
      const prior = phase.kind === "completed" ? phase.exit : phase.closeObservation;
      if (prior) {
        if (canonicalDigest(prior) !== canonicalDigest(exit)) return refuse("broker_conflict");
        return structuredClone(attempt);
      }
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { ...phase, closeObservation: exit } }));
    });
  }
  complete(input: unknown, completionInput: unknown) {
    const target = brokerTarget.parse(input), value = completion.parse(completionInput);
    return this.serial(async () => {
      const attempt = this.find(target), phase = attempt.phase;
      if (phase.kind === "completed" && canonicalDigest(completion.strip().parse(phase)) === canonicalDigest(value)) return structuredClone(attempt);
      if (phase.kind !== "running" && phase.kind !== "gate_spent") return hold();
      if (phase.closeObservation && canonicalDigest(phase.closeObservation) !== canonicalDigest(value.exit)) return refuse("broker_conflict");
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { handle: phase.handle, start: phase.start, ...value, kind: "completed" } }));
    });
  }
  acknowledge(input: unknown, resultDigest: string) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      const attempt = this.observation(target), phase = attempt.phase;
      if (phase.kind === "retired" && phase.resultDigest === resultDigest) return structuredClone(attempt);
      if (phase.kind !== "completed" || canonicalDigest(phase.result) !== resultDigest) return refuse("broker_conflict");
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { kind: "retired", handle: phase.handle, start: phase.start,
        resultDigest, evidenceDigest: canonicalDigest(phase), death: phase.death } }));
    });
  }
  beginTermination(input: unknown) {
    const scope = effectScope.parse(input);
    return this.serial(async () => {
      const authority = this.authority(scope);
      const attempts = this.value.attempts.map(attempt => attempt.jobId === scope.jobId ? lost(attempt, "termination_requested") : attempt);
      if (authority.phase === "active" || canonicalDigest(attempts) !== canonicalDigest(this.value.attempts)) await this.persist({ ...this.value,
        jobs: this.value.jobs.map(job => job.jobId === scope.jobId && job.phase === "active" ? { ...job, phase: "quiescing" } : job), attempts });
      return this.value.attempts.filter(attempt => attempt.jobId === scope.jobId).map(attempt => structuredClone(attempt));
    });
  }
  markUncertain(input: unknown, reason: "launch_unproven" | "result_unproven") {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      const prior = this.find(target), attempt = lost(prior, reason);
      return canonicalDigest(prior) === canonicalDigest(attempt) ? structuredClone(prior) : this.replace(attempt);
    });
  }
  retainDiscoveredScope(input: unknown, scopeInput: unknown) {
    const target = brokerTarget.parse(input), scope = brokerScope.parse(scopeInput);
    return this.serial(async () => {
      const attempt = this.find(target), phase = attempt.phase;
      if (phase.kind === "uncertain" && phase.launch.kind === "scoped" && canonicalDigest(phase.launch.scope) === canonicalDigest(scope)) return structuredClone(attempt);
      if (phase.kind !== "uncertain" || phase.launch.kind !== "intent" || phase.death) return refuse("broker_conflict");
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { ...phase, launch: { kind: "scoped", scope } } }));
    });
  }
  recordDeath(input: unknown, deathInput: unknown) {
    const target = brokerTarget.parse(input), death = brokerDeath.parse(deathInput);
    return this.serial(async () => {
      const attempt = lost(this.find(target), "termination_requested");
      if (attempt.phase.kind !== "uncertain") return refuse("broker_conflict");
      const observed = brokerAttempt.parse({ ...attempt, phase: { ...attempt.phase, death } });
      if (attempt.phase.death) return structuredClone(attempt);
      return this.replace(observed);
    });
  }
  quiesce(input: unknown) {
    const scope = effectScope.parse(input);
    return this.serial(async () => {
      const authority = this.authority(scope);
      if (authority.phase === "active" || this.value.attempts.some(attempt => attempt.jobId === scope.jobId && unproven(attempt))) return hold();
      await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === scope.jobId ? { ...job, phase: "quiesced" } : job) });
    });
  }
  private async read(name: string): Promise<unknown> {
    const file = await open(join(this.root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || (metadata.mode & 0o7777) !== 0o600 || metadata.size > 32 * 1024 ** 2) return hold();
      return JSON.parse(await file.readFile("utf8"));
    } finally { await file.close(); }
  }
  private async writeNew(name: string, bytes: string) {
    const file = await open(join(this.root, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await this.syncDirectory();
  }
  private async syncDirectory() {
    const parent = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
  }
  private async persist(input: Registry) {
    const parsed = brokerRegistry.safeParse(input);
    if (!parsed.success) return refuse("broker_capacity");
    const bytes = JSON.stringify(parsed.data), free = await statfs(this.root, { bigint: true });
    if (Buffer.byteLength(bytes) > 32 * 1024 ** 2 || free.bavail * free.bsize < 64n * 1024n ** 2n) return refuse("broker_capacity");
    const name = `.broker-${randomUUID()}`;
    try {
      await this.verify(); await this.writeNew(name, bytes);
      await rename(join(this.root, name), join(this.root, "broker.json")); await this.syncDirectory();
      this.value = parsed.data;
    } catch { this.broken = true; return hold(); }
    finally { await unlink(join(this.root, name)).catch(error => { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) { this.broken = true; return hold(); } }); }
  }
}
