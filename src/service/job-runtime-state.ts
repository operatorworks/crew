import { effectScope } from "./job-operation-contract.ts";
import { constants, fstatSync, readFileSync } from "node:fs";
import { open, lstat, readdir, rename, unlink, statfs } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { z } from "zod";
import { restoredAuthorityImport } from "./job-authority-import-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { egressState } from "./job-egress-contract.ts";

import { runtimeTarget, runtimeDispatch, runtimeAdoption, runtimeLinkedOperation, runtimeAttempt, runtimeAuthority as authority, runtimeRegistry,
  runtimeWorkspaceAttempt, runtimeCheckoutAttempt, runtimeAttemptSettled, type RuntimeAttempt } from "./job-runtime-contract.ts";
import { runtimeCheckoutDispatch } from "./job-runtime-checkout-contract.ts";
import { runtimeQualificationDispatch } from "./job-qualification-contract.ts";
import { runtimeQualificationAttempt, maximumQualificationAttemptBytes } from "./job-runtime-qualification-contract.ts";
import { candidateActor } from "./job-candidate-lifecycle.ts";
import { qualificationStorageWitness } from "./job-qualification-report.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
export { runtimeTarget, runtimeDispatch, runtimeAdoption, runtimeAcknowledgment, runtimeLinkedOperation, runtimeLinkedScope, runtimeProgress,
  runtimeTermination, runtimeRetiredPhase, runtimeAttempt, runtimeRetirement, runtimeRegistry, runtimeWorkspaceAttempt, runtimeCheckoutAttempt,
  runtimeAttemptSettled, type RuntimeAttempt, type RuntimeWorkspaceAttempt, type RuntimeCheckoutAttempt } from "./job-runtime-contract.ts";
export { RuntimeRefused, runtimeRefusalCode } from "./job-runtime-refusal.ts";
type Registry = z.infer<typeof runtimeRegistry>;
type RuntimeStateLocation={directory:string;installationId:string;policyDigest:string;protocolVersion:2|3|4};
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

const hold = () => new RuntimeRefused("runtime_recovery_required");
const settled = (attempt: RuntimeAttempt) => ["completed", "retired", "cancelled"].includes(attempt.phase.kind);
export const occupiesRuntime = (attempt: RuntimeAttempt) => !runtimeAttemptSettled(attempt);

/** Physical-attempt receipts only; SQL remains the logical operation journal.
 * The native launcher holds this directory's kernel lock across exec. All short
 * transitions, including Docker create/start acknowledgments, use this queue.
 * Waiting for repository code must happen outside it. */
export class RuntimeState {
  private tail = Promise.resolve();
  private broken = false;
  readonly directory: string;
  private readonly descriptor: number;
  private value: Registry;
  private readonly protocolVersion: 2 | 3 | 4;
  private constructor(directory: string, value: Registry, descriptor: number, protocolVersion: 2 | 3 | 4) {
    this.directory = directory; this.value = value; this.descriptor = descriptor; this.protocolVersion = protocolVersion;
  }
  get lockDescriptor() { if (this.broken) throw hold(); return this.descriptor; }
  static open(input:RuntimeStateLocation) { return this.acquire(input,"runtime"); }
  static async importLocked(input:RuntimeStateLocation,restoration:unknown) {
    const value=restoredAuthorityImport.parse(restoration);
    if(value.installationId!==input.installationId || value.targetRuntimePolicyDigest!==input.policyDigest)throw hold();
    const state=await this.acquire(input,"import");
    return state.serial(()=>state.importQuiesced(value));
  }
  private static async acquire(input:RuntimeStateLocation,mode:"runtime"|"import") {
    const uid = process.getuid?.(), descriptor = Number(process.env.CREW_RUNTIME_STATE_FD);
    if (uid === undefined || uid < 1000 || uid !== process.geteuid?.() || !Number.isInteger(descriptor) || descriptor < 3 || descriptor > 64) throw new RuntimeRefused("host_unqualified");
    const metadata = await lstat(input.directory), locked = fstatSync(descriptor);
    const info = readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8");
    const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/m.exec(info);
    if (!metadata.isDirectory() || metadata.uid !== uid || (metadata.mode & 0o7777) !== 0o700 || metadata.dev !== locked.dev || metadata.ino !== locked.ino ||
        !lock || Number(lock[1]) !== process.pid || Number(lock[2]) !== locked.ino) throw new RuntimeRefused("host_unqualified");
    for (const name of mode==="runtime"?await readdir(input.directory):[]) {
      if (!/^\.runtime-[a-f0-9-]{36}$/.test(name)) continue;
      const path = join(input.directory, name), temporary = await lstat(path);
      if (!temporary.isFile() || temporary.uid !== uid || temporary.nlink !== 1 || (temporary.mode & 0o077)) throw hold();
      await unlink(path);
    }
    let saved: Registry;
    try {
      const file = await open(join(input.directory, "runtime.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const metadata = await file.stat();
        if (!metadata.isFile() || metadata.uid !== uid || metadata.nlink !== 1 || (metadata.mode & 0o077) || metadata.size > 32 * 1024 ** 2) throw hold();
        saved = runtimeRegistry.parse(JSON.parse(await file.readFile("utf8")));
      } finally { await file.close(); }
    } catch (error) {
      if (!missing(error) || (await readdir(input.directory)).length) throw hold();
      saved = runtimeRegistry.parse({ version: input.protocolVersion, installationId: input.installationId, policyDigest: input.policyDigest, jobs: [], attempts: [], network: null });
    }
    if (saved.version > input.protocolVersion || saved.installationId !== input.installationId || saved.policyDigest !== input.policyDigest ||
        new Set(saved.jobs.map(job => job.jobId)).size !== saved.jobs.length ||
        new Set(saved.attempts.map(attempt => attempt.attemptId)).size !== saved.attempts.length ||
        new Set(saved.attempts.map(attempt => attempt.operationId)).size !== saved.attempts.length ||
        saved.attempts.some(attempt => attempt.containerName !== `crew-attempt-${attempt.attemptId}` || !saved.jobs.some(job => job.jobId === attempt.jobId && job.generation >= attempt.generation))) throw hold();
    if (new Set(saved.linkedOperations.map(link => link.operationId)).size !== saved.linkedOperations.length ||
        new Set(saved.linkedOperations.map(link => link.commandId)).size !== saved.linkedOperations.length ||
        new Set(saved.linkedOperations.map(link => link.newOperationId)).size !== saved.linkedOperations.length ||
        new Set(saved.linkedOperations.map(link => link.newAttemptId)).size !== saved.linkedOperations.length) throw hold();
    for (const link of saved.linkedOperations) {
      const original = saved.attempts.find(attempt => attempt.operationId === link.operationId);
      const successor = saved.attempts.find(attempt => attempt.operationId === link.newOperationId || attempt.attemptId === link.newAttemptId);
      if (!original || original.jobId !== link.jobId || original.generation !== link.generation || original.attemptId !== link.attemptId ||
          original.inputDigest !== link.inputDigest || original.phase.kind !== "uncertain" || !original.phase.termination ||
          canonicalDigest(original.phase.termination) !== link.terminationDigest || link.operationId === link.newOperationId || link.attemptId === link.newAttemptId ||
          (successor && (successor.jobId !== link.jobId || successor.operationId !== link.newOperationId || successor.attemptId !== link.newAttemptId ||
            successor.inputDigest !== link.inputDigest || successor.generation <= link.generation))) throw hold();
    }
    const state = new RuntimeState(input.directory, saved, descriptor, input.protocolVersion);
    if(mode==="runtime")await state.persist(saved);
    return state;
  }
  serial<T>(run: () => Promise<T>) {
    const next = this.tail.then(() => { if (this.broken) throw hold(); return run(); }); this.tail = next.then(() => {}, () => {}); return next;
  }
  snapshot() { if (this.broken) throw hold(); return structuredClone(this.value); }
  networkState() { if (this.broken) throw hold(); return structuredClone(this.value.network); }
  async updateNetworkState(input: unknown) {
    const network = egressState.parse(input);
    if (network.leases.some(lease => !this.value.jobs.some(job => job.jobId === lease.jobId))) throw new RuntimeRefused("runtime_conflict");
    await this.persist({ ...this.value, network });
  }
  executing() {
    if (this.broken) throw hold();
    return this.value.attempts.filter(attempt => ["running", "starting", "finishing"].includes(attempt.phase.kind)).map(attempt => structuredClone(attempt));
  }
  current(input: z.infer<typeof effectScope>) {
    const authority = this.readScope(input);
    if (authority.phase !== "active") throw new RuntimeRefused("stale_generation");
    return authority;
  }
  private readScope(input: z.infer<typeof effectScope>) {
    if (this.broken) throw hold();
    const value = effectScope.parse({ jobId: input.jobId, generation: input.generation }), authority = this.value.jobs.find(job => job.jobId === value.jobId);
    if (!authority || authority.generation !== value.generation) throw new RuntimeRefused("stale_generation");
    return authority;
  }
  get(input: z.infer<typeof runtimeTarget>) {
    const value = runtimeTarget.parse(input); this.readScope(value);
    const saved = this.value.attempts.find(attempt => attempt.attemptId === value.attemptId);
    if (!saved) throw new RuntimeRefused("attempt_not_found");
    if (saved.jobId !== value.jobId || saved.operationId !== value.operationId) throw new RuntimeRefused("runtime_conflict");
    return structuredClone(saved);
  }
  /** The caller holds serial(), as for ordinary adoption. Only a fresh target
   * accepts imported floors; no current work can be replaced or downgraded. */
  async importQuiesced(input:unknown) {
    const value=restoredAuthorityImport.parse(input);
    if(value.installationId!==this.value.installationId || value.targetRuntimePolicyDigest!==this.value.policyDigest)throw hold();
    const jobs=value.floors.map(floor=>({...floor,phase:"quiesced" as const}));
    if(this.value.restoredFrom){
      if(canonicalDigest(this.value.restoredFrom)!==canonicalDigest(value) ||
        canonicalDigest(this.value.jobs)!==canonicalDigest(jobs) || this.value.attempts.length || this.value.linkedOperations.length || this.value.network!==null)throw hold();
      return canonicalDigest(value);
    }
    if(this.value.jobs.length || this.value.attempts.length || this.value.linkedOperations.length || this.value.network!==null)throw hold();
    await this.persist({...this.value,jobs,restoredFrom:value});
    return canonicalDigest(value);
  }
  async adopt(input: unknown) {
    const value = runtimeAdoption.parse(input);
    const previous = this.value.jobs.find(job => job.jobId === value.jobId);
    // Replay the immutable adoption receipt after termination too. This never
    // reactivates it: reserve still requires the current active generation.
    if (previous?.generation === value.previousGeneration + 1 && previous.adoptionId === value.adoptionId) return previous.generation;
    if ((previous?.generation ?? 0) !== value.previousGeneration) throw new RuntimeRefused("stale_generation");
    if ((previous && previous.phase !== "quiesced") || this.value.attempts.some(attempt => attempt.jobId === value.jobId && this.holds(attempt))) throw hold();
    const next = authority.parse({ jobId: value.jobId, generation: value.previousGeneration + 1, adoptionId: value.adoptionId, phase: "active" });
    await this.persist({ ...this.value, jobs: [...this.value.jobs.filter(job => job.jobId !== value.jobId), next] });
    return next.generation;
  }
  private holds(attempt: RuntimeAttempt) {
    if (settled(attempt)) return false;
    const phase = attempt.phase;
    if (phase.kind !== "uncertain" || !phase.termination) return true;
    const terminationDigest = canonicalDigest(phase.termination);
    return !this.value.linkedOperations.some(link =>
      link.operationId === attempt.operationId && link.attemptId === attempt.attemptId && link.jobId === attempt.jobId &&
      link.generation === attempt.generation && link.inputDigest === attempt.inputDigest &&
      link.terminationDigest === terminationDigest);
  }
  /** The trusted SQL broker calls this only after committing explicit owner
   * consent. This receipt permits one named, same-scope successor; it neither
   * changes the old unknown outcome nor dispatches a container. */
  async authorizeLinkedOperation(input: unknown) {
    const value = runtimeLinkedOperation.parse(input);
    const prior = this.value.linkedOperations.find(link => link.operationId === value.operationId || link.commandId === value.commandId ||
      link.newOperationId === value.newOperationId || link.newAttemptId === value.newAttemptId);
    if (prior) {
      if (canonicalDigest(prior) !== canonicalDigest(value)) throw new RuntimeRefused("runtime_conflict");
      return structuredClone(prior);
    }
    const authority = this.readScope(value), original = this.value.attempts.find(attempt => attempt.operationId === value.operationId);
    if (!original || original.toolKind === "checkout_repository" || original.toolKind === "qualify_candidate" || original.jobId !== value.jobId || original.generation !== value.generation || original.attemptId !== value.attemptId ||
        original.inputDigest !== value.inputDigest || value.operationId === value.newOperationId || value.attemptId === value.newAttemptId ||
        this.value.attempts.some(attempt => attempt.operationId === value.newOperationId || attempt.attemptId === value.newAttemptId)) throw new RuntimeRefused("runtime_conflict");
    if (authority.phase === "active" || original.phase.kind !== "uncertain" || !original.phase.termination ||
        this.value.attempts.some(attempt => attempt.jobId === value.jobId && attempt.operationId !== value.operationId && this.holds(attempt))) throw hold();
    if (canonicalDigest(original.phase.termination) !== value.terminationDigest) throw new RuntimeRefused("runtime_conflict");
    await this.persist({ ...this.value, linkedOperations: [...this.value.linkedOperations, value] });
    return structuredClone(value);
  }
  async reserve(input: unknown) {
    const value = runtimeDispatch.parse(input); this.current(value);
    const saved = this.value.attempts.find(attempt => attempt.attemptId === value.attemptId || attempt.operationId === value.operationId);
    const inputDigest = canonicalDigest(value.request);
    if (saved) {
      if (saved.toolKind === "checkout_repository" || saved.toolKind === "qualify_candidate" || saved.attemptId !== value.attemptId || saved.operationId !== value.operationId || saved.jobId !== value.jobId || saved.inputDigest !== inputDigest) throw new RuntimeRefused("runtime_conflict");
      return { fresh: false, attempt: structuredClone(saved) };
    }
    if (this.value.attempts.some(attempt => attempt.jobId === value.jobId && this.holds(attempt))) throw new RuntimeRefused("runtime_busy");
    const pending = this.value.linkedOperations.filter(link => link.jobId === value.jobId && !this.value.attempts.some(attempt => attempt.operationId === link.newOperationId));
    if (pending.length && (pending.length !== 1 || pending[0].newOperationId !== value.operationId || pending[0].newAttemptId !== value.attemptId ||
        pending[0].inputDigest !== inputDigest || value.generation <= pending[0].generation)) throw new RuntimeRefused("runtime_conflict");
    if (this.value.attempts.filter(occupiesRuntime).length >= 2) throw new RuntimeRefused("runtime_busy");
    const attempt = runtimeWorkspaceAttempt.parse({ jobId: value.jobId, generation: value.generation, operationId: value.operationId, attemptId: value.attemptId,
      inputDigest, toolKind: value.request.kind, containerName: `crew-attempt-${value.attemptId}`, phase: { kind: "intent" } });
    await this.persist({ ...this.value, attempts: [...this.value.attempts, attempt] });
    return { fresh: true, attempt };
  }
  async reserveCheckout(input: unknown) {
    const value = runtimeCheckoutDispatch.parse(input), authority = this.current(value);
    if (authority.adoptionId !== value.prepared.source.read.scope.adoptionId || this.value.installationId !== value.prepared.source.read.expectedIdentity.installationId) throw new RuntimeRefused("runtime_conflict");
    const saved = this.value.attempts.find(attempt => attempt.attemptId === value.attemptId || attempt.operationId === value.operationId);
    if (saved) {
      if (saved.toolKind !== "checkout_repository" || canonicalDigest(runtimeCheckoutDispatch.strip().parse(saved)) !== canonicalDigest(value)) throw new RuntimeRefused("runtime_conflict");
      return { fresh: false, attempt: structuredClone(saved) };
    }
    if (this.value.attempts.some(attempt => attempt.jobId === value.jobId && !["retired", "cancelled"].includes(attempt.phase.kind)) ||
        this.value.attempts.filter(occupiesRuntime).length >= 2 || this.value.linkedOperations.some(link => link.jobId === value.jobId && !this.value.attempts.some(attempt => attempt.operationId === link.newOperationId))) throw new RuntimeRefused("runtime_busy");
    const attempt = runtimeCheckoutAttempt.parse({ ...value, version: 3, toolKind: "checkout_repository", nonce: randomBytes(32).toString("hex"),
      containerName: `crew-attempt-${value.attemptId}`, phase: { kind: "intent" } });
    await this.persist({ ...this.value, version: Math.max(this.value.version, 3), attempts: [...this.value.attempts, attempt] });
    return { fresh: true, attempt };
  }
  async reserveQualification(input: unknown, storage: { kind: "run" } | { kind: "not_run"; actor: z.infer<typeof candidateActor>; witness: z.infer<typeof qualificationStorageWitness> }) {
    if (this.protocolVersion !== 4) throw new RuntimeRefused("host_unqualified");
    const value = runtimeQualificationDispatch.parse(input), authority = this.current(value);
    if (authority.adoptionId !== value.prepared.source.read.scope.adoptionId || this.value.installationId !== value.prepared.source.read.expectedIdentity.installationId ||
        value.request.check.kind !== storage.kind) throw new RuntimeRefused("runtime_conflict");
    const saved = this.value.attempts.find(attempt => attempt.attemptId === value.attemptId || attempt.operationId === value.operationId);
    if (saved) {
      if (saved.toolKind !== "qualify_candidate" || canonicalDigest(runtimeQualificationDispatch.strip().parse(saved)) !== canonicalDigest(value)) throw new RuntimeRefused("runtime_conflict");
      return { fresh: false, attempt: structuredClone(saved) };
    }
    if (this.value.attempts.some(attempt => attempt.jobId === value.jobId && !["retired", "cancelled"].includes(attempt.phase.kind)) ||
        this.value.attempts.filter(occupiesRuntime).length >= 2 || this.value.linkedOperations.some(link => link.jobId === value.jobId && !this.value.attempts.some(attempt => attempt.operationId === link.newOperationId))) throw new RuntimeRefused("runtime_busy");
    const common = { ...value, toolKind: "qualify_candidate", nonce: randomBytes(32).toString("hex"), containerName: `crew-attempt-${value.attemptId}` };
    const attempt = runtimeQualificationAttempt.parse(storage.kind === "run" ? { ...common, version: 4, phase: { kind: "intent" } } :
      { ...common, version: 5, actor: storage.actor, witness: storage.witness, phase: { kind: "intent", start: null } });
    await this.persist({ ...this.value, version: 4, attempts: [...this.value.attempts, attempt] });
    return { fresh: true, attempt };
  }
  async replace(input: RuntimeAttempt) {
    const value = runtimeAttempt.parse(input), previous = this.value.attempts.find(attempt => attempt.attemptId === value.attemptId);
    if (!previous || canonicalDigest({ ...previous, phase: null }) !== canonicalDigest({ ...value, phase: null })) throw new RuntimeRefused("runtime_conflict");
    await this.persist({ ...this.value, attempts: this.value.attempts.map(attempt => attempt.attemptId === value.attemptId ? value : attempt) });
    return structuredClone(value);
  }
  async quiesce(input: unknown) {
    const value = effectScope.parse(input), authority = this.value.jobs.find(job => job.jobId === value.jobId);
    if (!authority || authority.generation !== value.generation) throw new RuntimeRefused("stale_generation");
    if (authority.phase === "quiesced") return;
    if (this.value.attempts.some(attempt => attempt.jobId === value.jobId && this.holds(attempt) &&
        !(authority.phase === "quiescing" && attempt.phase.kind === "uncertain" && runtimeAttemptSettled(attempt)))) throw hold();
    await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === value.jobId ? { ...job, phase: "quiesced" } : job) });
  }
  async beginTermination(input: unknown) {
    const value = effectScope.parse(input), authority = this.readScope(value);
    if (authority.phase !== "active") return;
    await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === value.jobId ? { ...job, phase: "quiescing" } : job) });
  }
  private async persist(input: unknown) {
    const parsed = runtimeRegistry.safeParse(input);
    if (!parsed.success) throw new RuntimeRefused("runtime_capacity");
    const encoded = JSON.stringify(parsed.data), free = await statfs(this.directory, { bigint: true });
    const qualificationClosure = parsed.data.attempts.reduce((reserved, attempt) => reserved + (attempt.toolKind === "qualify_candidate" && !settled(attempt)
      ? Math.max(0, maximumQualificationAttemptBytes - Buffer.byteLength(JSON.stringify(attempt))) : 0), 0);
    if (Buffer.byteLength(encoded) + qualificationClosure > 32 * 1024 ** 2 || free.bavail * free.bsize < 2n * 1024n ** 3n) throw new RuntimeRefused("runtime_capacity");
    const temporary = join(this.directory, `.runtime-${randomUUID()}`);
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { await file.writeFile(encoded); await file.sync(); } finally { await file.close(); }
      await rename(temporary, join(this.directory, "runtime.json"));
      const parent = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
      this.value = parsed.data;
    } catch (error) { this.broken = true; throw error; }
    finally { await unlink(temporary).catch(error => { if (!missing(error)) { this.broken = true; throw error; } }); }
  }
}
