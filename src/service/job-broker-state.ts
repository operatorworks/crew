import { brokerWorkerEvidence } from "./job-broker-facts.ts";
import { constants, fstatSync, readFileSync } from "node:fs";
import { lstat, open, readdir, realpath, rename, statfs, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Writable } from "node:stream";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { physicalStartDecision } from "./job-physical-start-contract.ts";
import { brokerAdoption, brokerAttempt, brokerAttemptIds, brokerDeath, brokerExit, brokerHandle, brokerIntent, brokerOwnedPhysicalScopes, brokerRegistry, brokerRegistryIdentity, brokerScope, brokerTarget, brokerRefusalCode, type BrokerAttempt } from "./job-broker-contract.ts";
import { operationResult } from "./job-operation-contract.ts";
import { brokerReadSeal } from "./job-broker-read-contract.ts";
import { brokerReadRemovalPolicy, brokerReadRemovalPlan, brokerReadRemovalCertificate } from "./job-broker-read-removal-contract.ts";
import { brokerPushReadProbe, brokerPushReadLost, brokerPushReadUnproven, brokerPushReadTerminal, type BrokerPushReadProbe } from "./job-broker-read-state-contract.ts";
import { pushReadRetirementInspection } from "./job-push-read-retirement-contract.ts";
import { pushOriginalEvidence, pushReadbackPolicy, pushReadPermission, pushReadPermissionTarget, pushReadTarget,
  pushReadStartDecision, pushReadReceipt, pushReadJournalProbe, pushReadNeverLaunchedReceipt, pushReconciledCompletion, pushReconciledRetirement } from "./job-push-readback-contract.ts";

import { brokerPrivateRegistry, brokerPublicRegistry, brokerRegistryGrowthBytes, brokerHistoryPolicy } from "./job-broker-history-contract.ts";
import type { BrokerLaunchFence } from "./job-broker-launch-fence.ts";

const identity = brokerRegistryIdentity;
const pendingRegistry = ".broker-next";
const configuration = identity.extend({ directory: z.string().refine(value => isAbsolute(value) && value !== "/"),
  lockDescriptor: z.int().min(3).max(64) });
const completion = z.strictObject({ result: operationResult, exit: brokerExit, death: brokerDeath, outputDigest: z.string().regex(/^[a-f0-9]{64}$/), worker: brokerWorkerEvidence.optional() });
type Registry = z.infer<typeof brokerPrivateRegistry>;
export class BrokerStateRefused extends Error {
  readonly code: z.infer<typeof brokerRefusalCode>;
  constructor(code: BrokerStateRefused["code"]) { super(code); this.name = "BrokerStateRefused"; this.code = code; }
}
const refuse = (code: BrokerStateRefused["code"]): never => { throw new BrokerStateRefused(code); };
const hold = (): never => refuse("broker_recovery_required");
const unsettled = (attempt: BrokerAttempt) => brokerOwnedPhysicalScopes({ attempts: [attempt] }).some(record => record.unproven || record.cleanupPending);
function lost(attempt: BrokerAttempt, reason: Extract<BrokerAttempt["phase"], { kind: "uncertain" }>["reason"]) {
  if (attempt.reads) attempt = { ...attempt, reads: attempt.reads.map(probe => brokerPushReadLost(probe, reason === "termination_requested" ? "cancelled" : reason)) };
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
    const state = new BrokerState(config, brokerPrivateRegistry.parse({ ...identity.strip().parse(config), version: 2, revision: 0, jobs: [], attempts: [], retiring: [] }));
    await state.verify();
    if (create) {
      if ((await readdir(state.root)).length) return hold();
      await state.writeNew("broker-instance.json", JSON.stringify(identity.strip().parse(config)));
      await state.persist(state.value); state.initialized = true;
    } else {
      try {
        const marker = identity.parse(await state.read("broker-instance.json"));
        const saved = brokerPrivateRegistry.parse(await state.read("broker.json"));
        if (canonicalDigest(marker) !== canonicalDigest(identity.strip().parse(config)) || canonicalDigest(identity.strip().parse(saved)) !== canonicalDigest(marker)) return hold();
        state.value = saved; state.initialized = true;
        await state.discardPendingRegistry();
        // A new service cannot possess the old one's live pipe. Even a retained
        // gated handle is read/termination evidence, never permission to reopen.
        await state.persist({ ...saved, jobs: saved.jobs.map(job => {
          const phase = job.phase === "active" ? "quiescing" : job.phase;
          return { ...job, phase, ...(job.readAdmission ? { readAdmission: { ...job.readAdmission, pending: true } } : {}) };
        }),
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
  async snapshot() { return this.serial(async () => structuredClone(brokerPublicRegistry(this.value))); }
  async privateSnapshot() { return this.serial(async () => structuredClone(this.value)); }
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
      if (this.value.retiring.some(slot => slot.target.jobId === value.jobId) || brokerOwnedPhysicalScopes(this.value).some(record => record.owner.jobId === value.jobId && record.cleanupPending)) return hold();
      const prior = this.value.jobs.find(job => job.jobId === value.jobId);
      if (prior?.generation === value.previousGeneration + 1 && prior.adoptionId === value.adoptionId) return prior.generation;
      if ((prior?.generation ?? 0) !== value.previousGeneration) return refuse("stale_generation");
      if ((prior && prior.phase !== "quiesced") || this.value.attempts.some(attempt => attempt.jobId === value.jobId && (attempt.phase.kind !== "retired" || unsettled(attempt)))) return hold();
      const next = { jobId: value.jobId, generation: value.previousGeneration + 1, adoptionId: value.adoptionId, phase: "active" } satisfies z.infer<typeof brokerRegistry>["jobs"][number];
      await this.persist({ ...this.value, jobs: [...this.value.jobs.filter(job => job.jobId !== value.jobId), next] }); return next.generation;
    });
  }
  private priorIntent(value: z.infer<typeof brokerIntent>) {
    this.authority(value);
    const prior = this.value.attempts.find(attempt => attempt.operationId === value.operationId || attempt.attemptId === value.attemptId);
    if (prior) {
      if (canonicalDigest(brokerIntent.strip().parse(prior)) !== canonicalDigest(value)) return refuse("broker_conflict");
      return structuredClone(prior);
    }
    this.authority(value, true);
    if (this.value.retiring.some(slot => slot.target.jobId === value.jobId)) return hold();
    if (brokerAttemptIds(this.value).includes(value.attemptId)) return refuse("broker_conflict");
    return null;
  }
  lookupIntent(input: unknown) {
    const value = brokerIntent.parse(input);
    return this.serial(async () => this.priorIntent(value));
  }
  reserve(input: unknown, fence: BrokerLaunchFence) {
    const value = brokerIntent.parse(input);
    return this.serial(async () => {
      const prior = this.priorIntent(value);
      if (prior) return { fresh: false, attempt: prior };
      if (!fence.allows({ kind: "original", target: brokerTarget.strip().parse(value) })) return hold();
      if (brokerOwnedPhysicalScopes(this.value).filter(record => record.unproven).length >= 4) return refuse("broker_busy");
      const attempt = brokerAttempt.parse({ ...value, phase: { kind: "intent" } });
      const pending = [...this.value.attempts, attempt];
      const reservedBytes = brokerRegistryGrowthBytes({ ...this.value, attempts: pending });
      if (Buffer.byteLength(JSON.stringify({ ...this.value, attempts: pending })) + reservedBytes > brokerHistoryPolicy.activeBytes) return refuse("broker_capacity");
      await this.persist({ ...this.value, attempts: pending });
      return { fresh: true, attempt: structuredClone(attempt) };
    });
  }
  status(input: unknown) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => structuredClone(this.observation(target)));
  }
  assertHotLaunch(input: unknown, fence: BrokerLaunchFence) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      this.authority(target, true);
      const attempt = this.find(target);
      if (attempt.phase.kind !== "intent" || !fence.allows({ kind: "original", target })) return hold();
    });
  }
  private readProbe(target: z.infer<typeof pushReadTarget>) {
    const attempt = this.observation(target.original), probe = attempt.reads?.find(probe => probe.permission.probeId === target.probeId);
    if (!probe || canonicalDigest(pushReadPermissionTarget(probe.permission)) !== canonicalDigest(target)) return refuse("broker_conflict");
    return { attempt, probe };
  }
  private async replaceRead(target: z.infer<typeof pushReadTarget>, probe: BrokerPushReadProbe) {
    const { attempt } = this.readProbe(target), parsed = brokerPushReadProbe.parse(probe);
    await this.replace({ ...attempt, reads: attempt.reads?.map(prior => prior.permission.probeId === target.probeId ? parsed : prior) });
    return structuredClone(parsed);
  }
  private readAdmitted(permission: z.infer<typeof pushReadPermission>) {
    const authority = this.authority(permission.original);
    if (authority.phase !== "quiesced" || !authority.readAdmission || authority.readAdmission.pending ||
      authority.readAdmission.sealedThrough >= permission.readEpoch) return hold();
  }
  syncReadSeal(input: unknown) {
    const { seal, revision } = z.strictObject({ seal: brokerReadSeal, revision: z.int().min(0).max(Number.MAX_SAFE_INTEGER) }).parse(input);
    return this.serial(async () => {
      const authority = this.authority(seal.scope);
      if ((authority.readAdmission?.revision ?? 0) !== revision || canonicalDigest(seal.identity) !== canonicalDigest(identity.strip().parse(this.value))) return hold();
      await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === seal.scope.jobId ? { ...job,
        readAdmission: { sealedThrough: Math.max(authority.readAdmission?.sealedThrough ?? 0, seal.sealedThrough), revision, pending: false } } : job) });
    });
  }
  sealReads(input: unknown) {
    const scope = effectScope.parse(input);
    return this.serial(async () => {
      const authority = this.authority(scope);
      const revision = (authority.readAdmission?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) return hold();
      await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === scope.jobId ? { ...job,
        readAdmission: { sealedThrough: authority.readAdmission?.sealedThrough ?? 0, revision, pending: true } } : job),
        attempts: this.value.attempts.map(attempt => attempt.jobId === scope.jobId && attempt.reads ? { ...attempt,
          reads: attempt.reads.map(probe => brokerPushReadLost(probe, "cancelled")) } : attempt) });
    });
  }
  reserveRead(input: unknown, fence: BrokerLaunchFence) {
    const permission = pushReadPermission.parse(input), target = pushReadPermissionTarget(permission);
    return this.serial(async () => {
      const attempt = this.observation(permission.original), prior = attempt.reads?.find(probe => probe.permission.probeId === permission.probeId);
      if (prior) return { fresh: false, probe: structuredClone(this.readProbe(target).probe) };
      if (!fence.binds({ kind: "read", target })) return hold();
      // Accounting an immutable permission is not permission to fork. A
      // sealed request must still retain its identifier and no-start outcome.
      this.authority(permission.original);
      if (attempt.reads?.some(brokerPushReadUnproven)) return refuse("broker_busy");
      const phase = attempt.phase;
      if (attempt.prepared.version !== 3 || phase.kind !== "uncertain" || phase.launch.kind !== "spent" || !phase.death ||
        permission.installationId !== this.value.installationId || permission.instanceId !== this.value.instanceId) return hold();
      const original = pushOriginalEvidence.parse({ target: permission.original, handle: phase.launch.handle, start: phase.launch.start,
        exit: phase.closeObservation ?? { kind: "unobserved" }, death: phase.death });
      if (canonicalDigest(original) !== permission.originalEvidenceDigest || permission.ordinal !== (attempt.reads?.length ?? 0) + 1 ||
        brokerAttemptIds(this.value).includes(permission.probeId)) return refuse("broker_conflict");
      const owned = brokerOwnedPhysicalScopes(this.value);
      if (owned.filter(record => record.unproven).length >= 4) return refuse("broker_busy");
      if (owned.length >= 4096) return refuse("broker_capacity");
      const probe = brokerPushReadProbe.parse({ permission, phase: { kind: "intent" } });
      const next = brokerAttempt.parse({ ...attempt, reads: [...attempt.reads ?? [], probe] });
      const pending = { ...this.value, attempts: this.value.attempts.map(prior => prior.attemptId === attempt.attemptId ? next : prior) };
      if (Buffer.byteLength(JSON.stringify(pending)) + brokerRegistryGrowthBytes(pending) > brokerHistoryPolicy.activeBytes) return refuse("broker_capacity");
      await this.persist(pending); return { fresh: true, probe: structuredClone(probe) };
    });
  }
  readStatus(input: unknown) {
    const target = pushReadTarget.parse(input); return this.serial(async () => structuredClone(this.readProbe(target).probe));
  }
  /** Root's retirement owner supplies its independent committed SQL facts and
   * already pinned, dead scope. The public socket never accepts either value. */
  beginReadRemoval(input: unknown) {
    const { target, inspection, plan } = z.strictObject({ target: pushReadTarget,
      inspection: pushReadRetirementInspection, plan: brokerReadRemovalPlan }).parse(input);
    return this.serial(async () => {
      if (inspection.kind !== "nonselected" && inspection.kind !== "acknowledged") return hold();
      const { attempt, probe } = this.readProbe(target), terminal = brokerPushReadTerminal(probe);
      const authority = inspection.kind === "nonselected" ? { kind: "nonselected" } : { kind: "acknowledged",
        completionDigest: canonicalDigest(inspection.completion), acknowledgmentDigest: canonicalDigest(inspection.acknowledgment) };
      if (!terminal || canonicalDigest(inspection.target) !== canonicalDigest(target) || canonicalDigest(plan.target) !== canonicalDigest(target) ||
        canonicalDigest(terminal) !== canonicalDigest(inspection.terminal) || plan.terminalDigest !== canonicalDigest(terminal) ||
        canonicalDigest(plan.authority) !== canonicalDigest(authority)) return refuse("broker_conflict");
      if (inspection.kind === "acknowledged" && (attempt.phase.kind !== "retired" || !attempt.phase.reconciliation ||
        canonicalDigest(attempt.phase.reconciliation) !== canonicalDigest(inspection.acknowledgment))) return hold();
      if (probe.physical) {
        const saved = probe.physical.kind === "removing" ? probe.physical.plan : probe.physical.certificate.plan;
        if (canonicalDigest(saved) !== canonicalDigest(plan)) return refuse("broker_conflict");
        return structuredClone(probe);
      }
      return this.replaceRead(target, { ...probe, physical: { kind: "removing", plan } });
    });
  }
  finishReadRemoval(input: unknown) {
    const { target, certificate } = z.strictObject({ target: pushReadTarget, certificate: brokerReadRemovalCertificate }).parse(input);
    return this.serial(async () => {
      const { probe } = this.readProbe(target);
      if (probe.physical?.kind === "removed") {
        if (canonicalDigest(probe.physical.certificate) !== canonicalDigest(certificate)) return refuse("broker_conflict");
        return structuredClone(probe);
      }
      if (probe.physical?.kind !== "removing" || canonicalDigest(probe.physical.plan) !== canonicalDigest(certificate.plan)) return hold();
      return this.replaceRead(target, { ...probe, physical: { kind: "removed", certificate } });
    });
  }
  beginReadLaunch(input: unknown, fence: BrokerLaunchFence) {
    const target = pushReadTarget.parse(input);
    return this.serial(async () => {
      const { probe } = this.readProbe(target); this.readAdmitted(probe.permission);
      if (probe.phase.kind !== "intent" || !fence.allows({ kind: "read", target })) return hold();
      return this.replaceRead(target, { ...probe, phase: { kind: "launching" } });
    });
  }
  retainReadHandle(input: unknown, handleInput: unknown) {
    const target = pushReadTarget.parse(input), handle = brokerHandle.parse(handleInput);
    return this.serial(async () => {
      const { probe } = this.readProbe(target); this.readAdmitted(probe.permission);
      if (probe.phase.kind === "gated" && canonicalDigest(probe.phase.handle) === canonicalDigest(handle)) return structuredClone(probe);
      if (probe.phase.kind !== "launching" || probe.phase.closeObservation) return hold();
      return this.replaceRead(target, { ...probe, phase: { kind: "gated", handle } });
    });
  }
  spendReadGate(input: unknown, decisionInput: unknown) {
    const target = pushReadTarget.parse(input), decision = pushReadStartDecision.parse(decisionInput);
    return this.serial(async () => {
      const { probe } = this.readProbe(target); this.readAdmitted(probe.permission);
      if (decision.kind !== "claimed" || probe.phase.kind !== "gated" || probe.phase.closeObservation) return hold();
      return this.replaceRead(target, { ...probe, phase: { kind: "gate_spent", handle: probe.phase.handle, start: decision.receipt } });
    });
  }
  openReadGate(input: unknown, pipe: Writable) {
    const target = pushReadTarget.parse(input);
    return this.serial(async () => {
      const { probe } = this.readProbe(target); this.readAdmitted(probe.permission);
      if (probe.phase.kind !== "gate_spent" || probe.phase.closeObservation || pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      const running = await this.replaceRead(target, { ...probe, phase: { ...probe.phase, kind: "running" } });
      if (pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      pipe.write(Buffer.from(probe.phase.handle.nonce + "\n")); return running;
    });
  }
  recordReadExit(input: unknown, exitInput: unknown) {
    const target = pushReadTarget.parse(input), exit = brokerExit.parse(exitInput);
    return this.serial(async () => {
      const { probe } = this.readProbe(target), { phase } = probe;
      if (phase.kind === "intent" || phase.kind === "never_launched" || phase.kind === "uncertain" && phase.launch.kind === "not_started") return refuse("broker_conflict");
      const prior = phase.kind === "completed" ? phase.receipt.exit : phase.closeObservation;
      if (prior) { if (canonicalDigest(prior) !== canonicalDigest(exit)) return refuse("broker_conflict"); return structuredClone(probe); }
      if (phase.kind === "completed") return refuse("broker_conflict");
      return this.replaceRead(target, { ...probe, phase: { ...phase, closeObservation: exit } });
    });
  }
  completeRead(input: unknown, receiptInput: unknown) {
    const target = pushReadTarget.parse(input), receipt = pushReadReceipt.parse(receiptInput);
    return this.serial(async () => {
      const { probe } = this.readProbe(target), { phase } = probe;
      if (phase.kind === "completed" && canonicalDigest(phase.receipt) === canonicalDigest(receipt)) return structuredClone(probe);
      if (phase.kind !== "running" && phase.kind !== "gate_spent") return hold();
      if (canonicalDigest(phase.handle) !== canonicalDigest(receipt.handle) || canonicalDigest(phase.start) !== canonicalDigest(receipt.start) ||
        phase.closeObservation && canonicalDigest(phase.closeObservation) !== canonicalDigest(receipt.exit)) return refuse("broker_conflict");
      return this.replaceRead(target, { ...probe, phase: { kind: "completed", receipt } });
    });
  }
  completeReadUnlaunched(input: unknown, receiptInput: unknown, withdrawnInput: unknown) {
    const target = pushReadTarget.parse(input), receipt = pushReadNeverLaunchedReceipt.parse(receiptInput), withdrawn = pushReadJournalProbe.parse(withdrawnInput);
    return this.serial(async () => {
      const { probe } = this.readProbe(target), { phase } = probe;
      if (phase.kind === "never_launched" && canonicalDigest(phase.receipt) === canonicalDigest(receipt)) return structuredClone(probe);
      if (withdrawn.kind !== "revoked" || canonicalDigest(withdrawn.permission) !== canonicalDigest(probe.permission) ||
        !(phase.kind === "intent" || phase.kind === "uncertain" && phase.launch.kind === "not_started")) return hold();
      return this.replaceRead(target, { ...probe, phase: { kind: "never_launched", receipt } });
    });
  }
  markReadUncertain(input: unknown, reason: "launch_unproven" | "result_unproven") {
    const target = pushReadTarget.parse(input);
    return this.serial(async () => this.replaceRead(target, brokerPushReadLost(this.readProbe(target).probe, reason)));
  }
  retainReadDiscoveredScope(input: unknown, scopeInput: unknown) {
    const target = pushReadTarget.parse(input), scope = brokerScope.parse(scopeInput);
    return this.serial(async () => {
      const { probe } = this.readProbe(target), { phase } = probe;
      if (phase.kind === "uncertain" && phase.launch.kind === "scoped" && canonicalDigest(phase.launch.scope) === canonicalDigest(scope)) return structuredClone(probe);
      if (phase.kind !== "uncertain" || phase.launch.kind !== "intent" || phase.death) return hold();
      return this.replaceRead(target, { ...probe, phase: { ...phase, launch: { kind: "scoped", scope } } });
    });
  }
  recordReadDeath(input: unknown, deathInput: unknown) {
    const target = pushReadTarget.parse(input), death = brokerDeath.parse(deathInput);
    return this.serial(async () => {
      const probe = brokerPushReadLost(this.readProbe(target).probe, "cancelled"), { phase } = probe;
      if (phase.kind !== "uncertain") return refuse("broker_conflict");
      const observed = brokerPushReadProbe.parse({ ...probe, phase: { ...phase, death } });
      if (phase.death) return structuredClone(probe);
      return this.replaceRead(target, observed);
    });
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
      if (phase.kind === "retired" && !phase.reconciliation && phase.resultDigest === resultDigest) return structuredClone(attempt);
      if (phase.kind !== "completed" || canonicalDigest(phase.result) !== resultDigest) return refuse("broker_conflict");
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { kind: "retired", handle: phase.handle, start: phase.start,
        resultDigest, evidenceDigest: canonicalDigest(phase), death: phase.death } }));
    });
  }
  acknowledgeReconciled(input: unknown) {
    const completion = pushReconciledCompletion.parse(input);
    return this.serial(async () => {
      const attempt = this.observation(completion.target), phase = attempt.phase;
      if (phase.kind === "retired" && phase.reconciliation &&
          canonicalDigest(phase.reconciliation.retired.receipt.completion) === canonicalDigest(completion)) return structuredClone(attempt);
      if (phase.kind !== "uncertain" || phase.launch.kind !== "spent" || !phase.death || attempt.reads?.some(brokerPushReadUnproven)) return hold();
      const original = { target: completion.target, handle: phase.launch.handle, start: phase.launch.start,
        exit: phase.closeObservation ?? { kind: "unobserved" }, death: phase.death };
      const read = attempt.reads?.find(probe => probe.permission.probeId === completion.evidence.read.permission.probeId);
      if (canonicalDigest(original) !== canonicalDigest(completion.evidence.original) || read?.phase.kind !== "completed" ||
          canonicalDigest(read.phase.receipt) !== canonicalDigest(completion.evidence.read)) return refuse("broker_conflict");
      const reconciliation = pushReconciledRetirement.parse({ version: 3, target: completion.target, resultDigest: canonicalDigest(completion.result),
        completionDigest: canonicalDigest(completion), retired: { backend: "broker", receipt: { kind: "push_readback", completion } } });
      return this.replace(brokerAttempt.parse({ ...attempt, phase: { kind: "retired", handle: phase.launch.handle, start: phase.launch.start,
        death: phase.death, resultDigest: reconciliation.resultDigest, evidenceDigest: reconciliation.completionDigest, reconciliation } }));
    });
  }
  beginTermination(input: unknown) {
    const scope = effectScope.parse(input);
    return this.serial(async () => {
      const authority = this.authority(scope);
      const attempts = this.value.attempts.map(attempt => attempt.jobId === scope.jobId ? lost(attempt, "termination_requested") : attempt);
      const revision = (authority.readAdmission?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) return hold();
      if (authority.phase === "active" || authority.readAdmission ||
        canonicalDigest(attempts) !== canonicalDigest(this.value.attempts)) await this.persist({ ...this.value,
        jobs: this.value.jobs.map(job => {
          if (job.jobId !== scope.jobId) return job;
          const phase = job.phase === "active" ? "quiescing" : job.phase;
          return { ...job, phase, ...(job.readAdmission ? { readAdmission: { ...job.readAdmission, revision, pending: true } } : {}) };
        }), attempts });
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
      if (authority.phase === "active" || this.value.retiring.some(slot => slot.target.jobId === scope.jobId) || this.value.attempts.some(attempt => attempt.jobId === scope.jobId && unsettled(attempt))) return hold();
      await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === scope.jobId ? { ...job, phase: "quiesced" } : job) });
    });
  }
  private async read(name: string): Promise<unknown> {
    const file = await open(join(this.root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || (metadata.mode & 0o7777) !== 0o600 || metadata.size > brokerHistoryPolicy.activeBytes) return hold();
      return JSON.parse(await file.readFile("utf8"));
    } finally { await file.close(); }
  }
  private async writeNew(name: string, bytes: string) {
    const file = await open(join(this.root, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await this.syncDirectory();
  }
  /** Only broker.json is committed state. A surviving write is discarded under
   * the inherited writer lock, even when its bytes form a valid newer registry. */
  private async discardPendingRegistry() {
    await this.verify();
    const path = join(this.root, pendingRegistry);
    try { await lstat(path); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return; throw error; }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const pinned = await (async () => {
      try {
        const metadata = await file.stat({ bigint: true }), root = fstatSync(this.config.lockDescriptor, { bigint: true });
        const mount = (fd: number) => /^mnt_id:\s+(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
        if (!metadata.isFile() || metadata.uid !== root.uid || metadata.dev !== root.dev || metadata.nlink !== 1n ||
            (metadata.mode & 0o7777n) !== 0o600n || metadata.size > BigInt(brokerHistoryPolicy.activeBytes) ||
            !mount(file.fd) || mount(file.fd) !== mount(this.config.lockDescriptor)) return hold();
        return metadata;
      } finally { await file.close(); }
    })();
    const named = await lstat(path, { bigint: true });
    if (named.dev !== pinned.dev || named.ino !== pinned.ino) return hold();
    await unlink(path); await this.syncDirectory();
  }
  private async syncDirectory() {
    const parent = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
  }
  private async persist(input: Registry) {
    if (input.revision !== this.value.revision) return hold();
    const parsed = brokerPrivateRegistry.safeParse({ ...input, revision: this.value.revision + 1 });
    if (!parsed.success) return refuse("broker_capacity");
    const bytes = JSON.stringify(parsed.data), free = await statfs(this.root, { bigint: true });
    if (Buffer.byteLength(bytes) > brokerHistoryPolicy.activeBytes || free.bavail * free.bsize < 64n * 1024n ** 2n || free.ffree < 2n) return refuse("broker_capacity");
    try {
      await this.verify(); await this.writeNew(pendingRegistry, bytes);
      await rename(join(this.root, pendingRegistry), join(this.root, "broker.json")); await this.syncDirectory();
      this.value = parsed.data;
    } catch { this.broken = true; return hold(); }
  }
}
