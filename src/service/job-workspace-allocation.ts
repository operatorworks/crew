import { constants, fstatSync, readFileSync } from "node:fs";
import { open, mkdir, readdir, rename, lstat, realpath, unlink, stat, statfs } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { Pool } from "pg";
import { JobPhysicalStarts } from "./job-physical-start.ts";
import { runtimeStartServiceRequest,runtimeStartServiceReply,runtimeStartReplyMatches } from "./job-runtime-start-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { captureWorkspaceSnapshot } from "./job-workspace-snapshot.ts";
import { workspaceSnapshotRequest } from "./job-workspace-snapshot-contract.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { candidateStoragePolicy, candidateTarget } from "./job-candidate-contract.ts";
import { CandidateStorage } from "./job-candidate-storage.ts";
import { captureCandidate, captureInstalledCandidate } from "./job-candidates.ts";
import { candidateReceiptFromManifest } from "./job-candidate-contract.ts";
import { candidateRegistry, candidateServiceIdentity, candidateServiceCoverage, candidateControlServiceRequest, candidateCaptureServiceRequest, candidateProvisionRequest, candidateAttempt, observeCandidateActor, observeCandidateSettlement,
  adoptCandidateAuthority, sealCandidateAuthority, reserveCandidateCapture, reserveAuthorizedCandidateCapture, replaceCandidateAttempt,
  acknowledgeCandidate, type CandidateRegistry, type CandidateAttempt } from "./job-candidate-lifecycle.ts";
import { workspaceLease, brokerWorkspaceLease, type WorkspaceLease } from "./job-workspace-contract.ts";
import { checkoutDirectoryIdentity, checkoutStageName, checkoutStageReceipt } from "./job-checkout-contract.ts";
import { checkoutStageServiceRequest, checkoutStageInspection, checkoutStageRecord, checkoutStageOutcome } from "./job-checkout-stage-contract.ts";

const execute = promisify(execFile);
const absolute = z.string().refine(value => isAbsolute(value) && !value.includes("\0"));
const device = z.string().regex(/^[1-9][0-9]{0,19}$/);
const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const uuid = z.uuid().overwrite(value => value.toLowerCase());
const allocatorV1 = z.strictObject({
  version: z.literal(1), installationId: uuid,
  pool: z.strictObject({ path: absolute, device, uuid }),
  backing: z.strictObject({ path: absolute, loopDevice: absolute, bytes: z.int().min(256 * 1024 ** 2).max(1024 ** 4) }),
  stateDirectory: absolute, helper: absolute,
  serviceDataPath: absolute,
  execution: z.strictObject({ uid: z.int().min(1000).max(60000), gid: z.int().min(1000).max(60000), writableUid: z.int().min(65536).max(4294967294), writableGid: z.int().min(65536).max(4294967294) }),
  limits: z.strictObject({ bytes: z.int().min(1048576).max(5 * 1024 ** 3).refine(value => value % 4096 === 0), inodes: z.int().min(8).max(1000000),
    reserveBytes: z.int().min(64 * 1024 ** 2), reserveInodes: z.int().min(32), maxJobs: z.int().min(1).max(1024), serviceReserveBytes: z.int().min(64 * 1024 ** 2).default(2 * 1024 ** 3) }),
});
const allocatorV2 = allocatorV1.extend({ version: z.literal(2), broker: z.strictObject({ uid: z.int().min(1000).max(60000), gid: z.int().min(1000).max(60000) }) });
const brokerSeparated = (value: Pick<z.infer<typeof allocatorV2>, "broker" | "execution" | "limits">) =>
  value.broker.uid !== value.execution.uid && value.broker.gid !== value.execution.gid && value.limits.inodes >= 16;
export const workspaceAllocatorConfig = z.discriminatedUnion("version", [allocatorV1, allocatorV2.refine(brokerSeparated),
  allocatorV2.extend({ version: z.literal(3), databaseUrl: z.url().refine(value => {
    const url = new URL(value); return ["postgres:", "postgresql:"].includes(url.protocol) && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      !!url.username && !!url.password && url.pathname.length > 1 && !url.search;
  }) }).refine(brokerSeparated),
]);
type Configuration = z.infer<typeof workspaceAllocatorConfig>;
export function workspaceAllocatorPolicyDigest(config: Configuration) {
  const policy = { installationId: config.installationId, pool: config.pool, backing: config.backing, serviceDataPath: config.serviceDataPath, execution: config.execution, limits: config.limits };
  if (config.version === 1) return canonicalDigest(policy);
  if (config.version === 2) return canonicalDigest({ version: 2, ...policy, broker: config.broker });
  const url = new URL(config.databaseUrl);
  return canonicalDigest({ version: 3, ...policy, broker: config.broker, candidateAdmission: "sql_nonce_v1",
    database: { protocol: url.protocol, host: url.hostname, port: url.port || "5432", database: url.pathname, user: url.username } });
}
const registrySchema = z.strictObject({ version: z.literal(1), installationId: uuid, stateId: uuid, poolUuid: uuid, poolDevice: device,
  initialAvailableBytes: safeInteger, initialFreeInodes: safeInteger, nextProjectId: z.int().min(1000000).max(2147483647), policyDigest: z.string().regex(/^[a-f0-9]{64}$/), candidateRegistryId: uuid.optional() });
const reservationV1 = z.strictObject({ jobId: uuid, projectId: z.int().min(1000000).max(2147483647), phase: z.enum(["intent", "ready"]),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), bytes: safeInteger, inodes: safeInteger });
const brokerReservation = reservationV1.extend({ version: z.literal(2), broker: z.enum(["unallocated", "intent", "ready"]) });
const checkoutReservation = reservationV1.extend({ version: z.literal(3), broker: brokerReservation.shape.broker, checkouts: z.array(checkoutStageRecord).min(1).max(256) })
  .refine(value => value.checkouts.every(stage => stage.request.jobId === value.jobId) &&
    new Set(value.checkouts.map(stage => stage.request.operationId)).size === value.checkouts.length &&
    new Set(value.checkouts.map(stage => stage.request.attemptId)).size === value.checkouts.length);
const reservationSchema = z.union([reservationV1, brokerReservation, checkoutReservation]);
const candidateRegistryFile = z.strictObject({ version: z.literal(1), registryId: uuid, installationId: uuid,
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), jobs: z.array(candidateRegistry).max(1024) })
  .refine(value => {
    const attempts = value.jobs.flatMap(job => job.attempts);
    return value.jobs.every(job => job.authority !== null) && new Set(value.jobs.map(job => job.authority?.jobId)).size === value.jobs.length &&
      attempts.length <= 4096 && new Set(attempts.map(attempt => attempt.operationId)).size === attempts.length &&
      new Set(attempts.map(attempt => attempt.attemptId)).size === attempts.length && new Set(attempts.map(attempt => attempt.candidateId)).size === attempts.length;
  });
const poolObservation = z.strictObject({ device: safeInteger, rootInode: z.literal(2), projectQuotas: z.literal(true), availableBytes: safeInteger, freeInodes: safeInteger, totalInodes: safeInteger });
const usageObservation = z.strictObject({ projectId: z.int().positive(), exists: z.boolean(), spaceBytes: safeInteger, inodes: safeInteger, hardBytes: safeInteger, hardInodes: safeInteger });
const markerSchema = z.strictObject({ version: z.literal(1), phase: z.enum(["initializing", "active"]), initial: registrySchema });

export class WorkspaceAllocationRefused extends Error {
  readonly code: "host_unqualified" | "allocator_recovery_required" | "workspace_capacity" | "workspace_not_found";
  constructor(code: WorkspaceAllocationRefused["code"]) { super(code); this.name = "WorkspaceAllocationRefused"; this.code = code; }
}
const refused = () => new WorkspaceAllocationRefused("allocator_recovery_required");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
async function privateJson(path: string, maximum = 1024 * 1024): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.uid !== 0 || metadata.nlink !== 1 || (metadata.mode & 0o077) || metadata.size > maximum) throw refused();
    return JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
}
async function persist(directory: string, name: string, value: unknown, maximum = 1024 * 1024) {
  if (Buffer.byteLength(JSON.stringify(value)) > maximum) throw refused();
  const temporary = join(directory, `.allocator-${randomUUID()}`);
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    await rename(temporary, join(directory, name));
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error; }); }
}
async function discardUncommittedWrites(directory: string) {
  for (const name of await readdir(directory)) if (/^\.(?:allocator|workspace-snapshot)-[a-f0-9-]{36}$/.test(name)) {
    const path = join(directory, name), metadata = await lstat(path);
    const maximum = 16 * 1024 * 1024;
    if (!metadata.isFile() || metadata.uid !== 0 || metadata.nlink !== 1 || (metadata.mode & 0o077) || metadata.size > maximum) throw refused();
    await unlink(path);
  }
}

/** Privileged, narrow allocator. The service unit holds an exclusive kernel lock
 * in the pool for its lifetime. Callers can request only a job UUID; every path,
 * UID, limit, project ID, and executable comes from root-owned policy/state.
 * The pool is a dedicated, fully preallocated filesystem, not the service data
 * filesystem. Reservations use its initial capacity, so concurrent job writes
 * cannot race a sum of free space and changing quota usage. */
export class WorkspaceAllocator {
  readonly config: Configuration;
  private static tail = Promise.resolve();
  private startPool: Pool | null = null;
  private starts: Promise<JobPhysicalStarts> | null = null;
  private closing: Promise<void> | null = null;
  constructor(input: unknown) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw new WorkspaceAllocationRefused("host_unqualified");
    this.config = workspaceAllocatorConfig.parse(input);
    if (process.versions.node !== "24.22.3") throw new WorkspaceAllocationRefused("host_unqualified");
    const descriptor = Number(process.env.CREW_WORKSPACE_POOL_FD);
    if (!Number.isInteger(descriptor) || descriptor < 3 || descriptor > 64) throw new WorkspaceAllocationRefused("host_unqualified");
    const locked = fstatSync(descriptor), info = readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8");
    const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:2\s+0\s+EOF$/m.exec(info);
    if (!locked.isDirectory() || locked.uid !== 0 || locked.ino !== 2 || String(locked.dev) !== this.config.pool.device || !lock || Number(lock[1]) !== process.pid) throw new WorkspaceAllocationRefused("host_unqualified");
  }
  static async fromFile(path: string) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw new WorkspaceAllocationRefused("host_unqualified");
    return new WorkspaceAllocator(await privateJson(absolute.parse(path)));
  }
  preflight() { return this.serial(async () => { const { reservations } = await this.state(); return { reservedWorkspaces: reservations.length }; }); }
  private physicalStarts() {
    const config = this.config; if (config.version !== 3) throw refused();
    return this.starts ??= (async () => {
      const { Pool } = await import("pg");
      this.startPool = new Pool({ connectionString: config.databaseUrl, max: 2,
        connectionTimeoutMillis: 10000, idleTimeoutMillis: 1000, statement_timeout: 15000, lock_timeout: 10000, query_timeout: 20000,
        application_name: "crew-allocator-start" });
      this.startPool.on("error", () => process.stderr.write('{"event":"crew.allocator.database_unavailable"}\n'));
      return new JobPhysicalStarts(this.startPool);
    })();
  }
  close() { return this.closing ??= this.serial(async () => { await this.starts?.catch(() => {}); await this.startPool?.end(); }); }
  async claimRuntimeStart(input:unknown){
    const call=runtimeStartServiceRequest.parse(input);this.checkCandidatePool(call.expectedPool);
    if(this.config.version!==3 || call.input.installationId!==this.config.installationId)throw refused();
    await this.preflight();
    // SQL can wait for a job lock. Do not hold the allocator's shared pool queue
    // across that wait, and never retain or replay a successful claim response.
    const decision=await (await this.physicalStarts()).claim(call.input);
    const reply=runtimeStartServiceReply.parse({version:1,request:call.input,decision});
    if(!runtimeStartReplyMatches(call.input,reply))throw refused();
    return reply;
  }
  async capture(input: unknown) {
    const request = workspaceSnapshotRequest.parse(input);
    return this.serial(async () => {
      const { saved } = await this.candidateState(), authority = saved.jobs.find(job => job.authority?.jobId === request.jobId)?.authority;
      if (!authority || authority.generation !== request.generation || authority.phase !== "active") throw refused();
      const lease = await this.allocateNow(request.jobId);
      try {
        return await captureWorkspaceSnapshot({ request, lease, directory: this.config.stateDirectory, installationId: this.config.installationId });
      } catch (error) {
        throw new WorkspaceAllocationRefused(error instanceof RuntimeRefused && error.code === "runtime_capacity" ? "workspace_capacity" : "allocator_recovery_required");
      }
    });
  }
  private candidateStorage(lease: WorkspaceLease) {
    return CandidateStorage.open({ lease, installationId: this.config.installationId, policy: this.candidatePolicy });
  }
  private get candidatePolicy() {
    return candidateStoragePolicy.parse({ version: 1, maxBytes: this.config.limits.bytes, maxCandidates: 256, reserveBytes: this.config.limits.reserveBytes });
  }
  private candidateCoverage(saved: z.infer<typeof candidateRegistryFile>, registry: CandidateRegistry) {
    return candidateServiceCoverage.parse({ version: 1, identity: this.candidateIdentity(saved), registry });
  }
  private candidateIdentity(saved: z.infer<typeof candidateRegistryFile>) {
    return candidateServiceIdentity.parse({ installationId: this.config.installationId, registryId: saved.registryId,
      poolUuid: this.config.pool.uuid, device: this.config.pool.device, policyDigest: this.policyDigest,
      candidatePolicyDigest: canonicalDigest({ allocator: this.policyDigest, storage: this.candidatePolicy }),
      ...(this.config.version === 3 ? { version: 2, capture: "sql_nonce_v1" } : {}) });
  }
  /** Idempotent first provisioning. The retained pool marker prevents creating
   * another registry after loss; this grants no job authority or capacity. */
  provisionCandidates(input: unknown) {
    const request = candidateProvisionRequest.parse(input); this.checkCandidatePool(request.expectedPool);
    return this.serial(async () => this.candidateIdentity((await this.candidateState()).saved));
  }
  private checkCandidatePool(expected: z.infer<typeof candidateControlServiceRequest>["expectedPool"]) {
    if (expected.poolUuid !== this.config.pool.uuid || expected.device !== this.config.pool.device || expected.policyDigest !== this.policyDigest) throw refused();
  }
  private async candidateState() {
    const state = await this.state(), { registry } = state;
    let saved: z.infer<typeof candidateRegistryFile>;
    try { saved = candidateRegistryFile.parse(await privateJson(join(this.config.stateDirectory,"candidates.json"),16 * 1024 * 1024)); }
    catch (error) {
      if (!missing(error) || registry.candidateRegistryId) throw refused();
      saved = candidateRegistryFile.parse({ version: 1, registryId: randomUUID(), installationId: this.config.installationId, policyDigest: this.policyDigest, jobs: [] });
      await persist(this.config.stateDirectory,"candidates.json",saved,16 * 1024 * 1024);
    }
    if (saved.installationId !== this.config.installationId || saved.policyDigest !== this.policyDigest ||
        (registry.candidateRegistryId && registry.candidateRegistryId !== saved.registryId)) throw refused();
    if (!registry.candidateRegistryId) {
      if (saved.jobs.length) throw refused();
      await persist(this.config.stateDirectory,"registry.json",{ ...registry, candidateRegistryId: saved.registryId });
    }
    return { ...state, saved };
  }
  private async saveCaptures(saved: z.infer<typeof candidateRegistryFile>, captures: CandidateRegistry) {
    const authority = captures.authority; if (!authority) throw refused();
    const next = candidateRegistryFile.parse({ ...saved, jobs: [...saved.jobs.filter(job => job.authority?.jobId !== authority.jobId),captures] });
    await persist(this.config.stateDirectory,"candidates.json",next,16 * 1024 * 1024);
    saved.jobs = next.jobs;
  }
  private async settleCapture(attempt: CandidateAttempt, lease: WorkspaceLease): Promise<CandidateAttempt> {
    if (attempt.phase.kind !== "intent" && !(attempt.phase.kind === "uncertain" && !attempt.phase.settlement)) return attempt;
    if ("version" in attempt && !attempt.phase.start) {
      const decision = await (await this.physicalStarts()).inspect(physicalStartTarget.strip().parse(attempt.authority));
      if (decision.kind === "spent" && decision.receipt.nonce === attempt.nonce) {
        attempt = candidateAttempt.parse({ ...attempt, phase: { ...attempt.phase, start: decision.receipt } });
      }
    }
    const start = "version" in attempt ? { start: attempt.phase.start } : {};
    const settlement = await observeCandidateSettlement(attempt.actor);
    if (!settlement) return candidateAttempt.parse({ ...attempt, phase: { kind: "uncertain", reason: "capture_interrupted", settlement: null, ...start } });
    let receipt = null, reason: "capture_interrupted" | "artifact_unproven" = "capture_interrupted";
    try {
      const storage = await this.candidateStorage(lease);
      try {
        const manifest = await storage.inspect({ jobId: attempt.jobId, generation: attempt.generation, operationId: attempt.operationId,
          attemptId: attempt.attemptId, candidateId: attempt.candidateId, requestDigest: attempt.requestDigest });
        if (manifest) receipt = candidateReceiptFromManifest(manifest);
      } finally { await storage.close(); }
      const quota = z.strictObject({ projectId: z.int().positive(), projectQuota: z.literal(true), manifests: safeInteger, blobs: safeInteger })
        .parse(await this.helper("verify-candidates",[lease.jobId,String(lease.projectId)]));
      if (quota.projectId !== lease.projectId) throw refused();
    } catch { receipt = null; reason = "artifact_unproven"; }
    return candidateAttempt.parse({ ...attempt, phase: receipt && settlement && (!("version" in attempt) || attempt.phase.start) ?
      { kind: "completed", receipt, settlement, ...start } : { kind: "uncertain", reason, settlement, ...start } });
  }
  /** The pool queue covers copying and every storage close. A seal cannot return
   * while an earlier copy is still active, even if its HTTP peer disconnected. */
  async captureSelected(input: unknown) {
    const call = candidateCaptureServiceRequest.parse(input); this.checkCandidatePool(call.expectedPool);
    const request = call.version === 1 ? call.input : call.input.request;
    if (call.version === 2 && this.config.version !== 3) throw refused();
    return this.serial(async () => {
      const { saved, reservations } = await this.candidateState(), captures = saved.jobs.find(job => job.authority?.jobId === request.jobId);
      if (!captures) throw refused();
      const actor = await observeCandidateActor();
      const reserved = call.version === 1 ? reserveCandidateCapture(captures,request,actor) : reserveAuthorizedCandidateCapture(captures,call.input,actor);
      let copying = reserved.attempt;
      let lease: WorkspaceLease;
      if (!reserved.fresh) {
        if (reserved.attempt.phase.kind !== "intent") return reserved.attempt;
        const reservation = reservations.find(reservation => reservation.jobId === request.jobId);
        if (!reservation || reservation.phase !== "ready") throw refused();
        lease = this.lease(reservation);
      } else {
        // Persist admission under the pool queue before allocating anything.
        // A late request after sealing must have no filesystem side effects.
        await this.saveCaptures(saved,reserved.state);
        if (call.version === 2) {
          const reservation = reservations.find(reservation => reservation.jobId === request.jobId);
          if (!reservation || reservation.phase !== "ready") throw refused();
          lease = this.lease(reservation);
        } else lease = await this.allocateNow(request.jobId);
        try {
          if (call.version === 2) {
            if (this.config.version !== 3 || !("version" in copying) || copying.phase.kind !== "intent") throw refused();
            const decision = await (await this.physicalStarts()).claimCandidate({ ...call.input.authority, installationId: this.config.installationId,
              nonce: copying.nonce, capture: request });
            if (decision.kind !== "claimed") throw refused();
            copying = candidateAttempt.parse({ ...copying, phase: { kind: "intent", start: decision.receipt } });
            await this.saveCaptures(saved,replaceCandidateAttempt(reserved.state,copying));
          }
          const storage = await this.candidateStorage(lease);
          try {
            if (call.version === 2) await captureInstalledCandidate(storage,request,call.input.authority.workspace);
            else await captureCandidate(storage,request);
          } finally { await storage.close(); }
        } catch (error) {
          process.stderr.write(JSON.stringify({ event: "crew.allocator.capture_refused", jobId: request.jobId, attemptId: request.attemptId,
            code: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : error instanceof Error ? error.name : "capture_failed",
            errno: error instanceof Error && "errno" in error && typeof error.errno === "number" ? error.errno : undefined }) + "\n");
        }
      }
      const attempt = await this.settleCapture(copying,lease);
      await this.saveCaptures(saved,replaceCandidateAttempt(reserved.state,attempt));
      return attempt;
    });
  }
  async controlCandidates(input: unknown) {
    const call = candidateControlServiceRequest.parse(input); this.checkCandidatePool(call.expectedPool);
    const request = call.input;
    const scope = request.action === "adopt" ? request.adoption :
      request.action === "acknowledge" ? request.acknowledgment : request.action === "inspect" ? request.target : request.scope;
    return this.serial(async () => {
      const { saved, reservations } = await this.candidateState();
      let captures = saved.jobs.find(job => job.authority?.jobId === scope.jobId) ?? candidateRegistry.parse({ version: 1, authority: null, attempts: [] });
      if (request.action === "inspect" && !captures.attempts.some(attempt =>
        canonicalDigest(candidateTarget.strip().parse(attempt)) === canonicalDigest(request.target))) throw refused();
      // Reconcile retained captures without starting or retrying their IO.
      for (const attempt of captures.attempts) if (attempt.phase.kind === "intent" || (attempt.phase.kind === "uncertain" && !attempt.phase.settlement)) {
        const reservation = reservations.find(item => item.jobId === scope.jobId);
        if (!reservation || reservation.phase !== "ready") throw refused();
        const lease = this.lease(reservation);
        captures = replaceCandidateAttempt(captures,await this.settleCapture(attempt,lease));
        await this.saveCaptures(saved,captures);
      }
      switch (request.action) {
        case "inspect": return this.candidateCoverage(saved, captures);
        case "adopt": captures = adoptCandidateAuthority(captures,request.adoption); break;
        case "seal": captures = sealCandidateAuthority(captures,request.scope); break;
        case "acknowledge": captures = acknowledgeCandidate(captures,request.acknowledgment); break;
        case "status": {
          if (!captures.authority || captures.authority.jobId !== request.scope.jobId || captures.authority.generation !== request.scope.generation) throw refused();
          return this.candidateCoverage(saved, captures);
        }
        default: { const unreachable: never = request; throw new Error(String(unreachable)); }
      }
      await this.saveCaptures(saved,captures); return this.candidateCoverage(saved, captures);
    });
  }
  private lease(reservation: z.infer<typeof reservationSchema>) {
    return workspaceLease.parse({ jobId: reservation.jobId, projectId: reservation.projectId, phase: reservation.phase, policyDigest: reservation.policyDigest, bytes: reservation.bytes, inodes: reservation.inodes, poolUuid: this.config.pool.uuid, device: this.config.pool.device, root: join(this.config.pool.path,reservation.jobId) });
  }
  private serial<T>(run: () => Promise<T>) {
    const result = WorkspaceAllocator.tail.then(run);
    WorkspaceAllocator.tail = result.then(() => {}, () => {});
    return result;
  }
  private get policyDigest() { return workspaceAllocatorPolicyDigest(this.config); }
  private async helper(operation: string, args: string[] = []) {
    const metadata = await lstat(this.config.helper);
    if (!metadata.isFile() || metadata.uid !== 0 || metadata.nlink !== 1 || (metadata.mode & 0o022) || await realpath(this.config.helper) !== this.config.helper) throw new WorkspaceAllocationRefused("host_unqualified");
    try {
      const { stdout } = await execute(this.config.helper, [operation, this.config.pool.path, this.config.pool.device, ...args],
        { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 16384 });
      return JSON.parse(stdout);
    } catch { throw new WorkspaceAllocationRefused("host_unqualified"); }
  }
  private async inspect() {
    if (await realpath(this.config.pool.path) !== this.config.pool.path) throw new WorkspaceAllocationRefused("host_unqualified");
    const actual = poolObservation.parse(await this.helper("inspect"));
    if (String(actual.device) !== this.config.pool.device) throw new WorkspaceAllocationRefused("host_unqualified");
    const backing = z.strictObject({ backingFullyReserved: z.literal(true), discardDisabled: z.literal(true), bytes: safeInteger }).parse(await this.helper("backing", [this.config.backing.path, this.config.backing.loopDevice, String(this.config.backing.bytes)]));
    if (backing.bytes !== this.config.backing.bytes) throw new WorkspaceAllocationRefused("host_unqualified");
    // The helper binds this block device to the opened filesystem and owned
    // backing inode. Probe its UUID without relying on stacked mount listings.
    const { stdout } = await execute("/usr/sbin/blkid", ["-p", "-s", "UUID", "-o", "value", this.config.backing.loopDevice],
      { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }, timeout: 5000, maxBuffer: 16384 });
    if (uuid.parse(stdout.trim()) !== this.config.pool.uuid) throw new WorkspaceAllocationRefused("host_unqualified");
    return actual;
  }
  private async state() {
    for (const directory of [this.config.stateDirectory, join(this.config.stateDirectory, "jobs")]) {
      const metadata = await lstat(directory);
      if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o077) || await realpath(directory) !== directory || String(metadata.dev) === this.config.pool.device) throw refused();
    }
    const observation = await this.inspect();
    const service = await stat(this.config.serviceDataPath, { bigint: true }), free = await statfs(this.config.serviceDataPath, { bigint: true });
    if (!service.isDirectory() || service.dev === BigInt(this.config.pool.device) || await realpath(this.config.serviceDataPath) !== this.config.serviceDataPath) throw new WorkspaceAllocationRefused("host_unqualified");
    if (free.bavail * free.bsize < BigInt(this.config.limits.serviceReserveBytes)) throw new WorkspaceAllocationRefused("workspace_capacity");
    for (const directory of [this.config.stateDirectory, join(this.config.stateDirectory, "jobs"), this.config.pool.path]) await discardUncommittedWrites(directory);
    const readRegistry = async () => { try { return registrySchema.parse(await privateJson(join(this.config.stateDirectory, "registry.json"))); } catch (error) { if (missing(error)) return null; throw error; } };
    let registry = await readRegistry();
    let marker: z.infer<typeof markerSchema> | null;
    try { marker = markerSchema.parse(await privateJson(join(this.config.pool.path, ".crew-workspace-pool.json"))); } catch (error) { if (!missing(error)) throw error; marker = null; }
    const pristine = async () => (await readdir(this.config.pool.path)).every(name => ["lost+found", ".crew-workspace-pool.json"].includes(name)) && (await readdir(join(this.config.stateDirectory, "jobs"))).length === 0;
    const matchesPolicy = (value: z.infer<typeof registrySchema>) => value.installationId === this.config.installationId && value.poolUuid === this.config.pool.uuid && value.poolDevice === this.config.pool.device && value.policyDigest === this.policyDigest &&
      value.initialAvailableBytes <= this.config.backing.bytes && value.initialFreeInodes <= observation.totalInodes;
    if (!registry) {
      if (!await pristine() || marker?.phase === "active") throw refused();
      if (!marker) {
        const initial = registrySchema.parse({ version: 1, installationId: this.config.installationId, stateId: randomUUID(), poolUuid: this.config.pool.uuid, poolDevice: this.config.pool.device,
          initialAvailableBytes: Math.max(0, observation.availableBytes - 1024 * 1024), initialFreeInodes: Math.max(0, observation.freeInodes - 8), nextProjectId: 1000000, policyDigest: this.policyDigest });
        marker = { version: 1, phase: "initializing", initial };
        await persist(this.config.pool.path, ".crew-workspace-pool.json", marker);
      }
      if (!matchesPolicy(marker.initial) || marker.initial.nextProjectId !== 1000000) throw refused();
      registry = marker.initial;
      await persist(this.config.stateDirectory, "registry.json", registry);
    }
    if (!marker || !matchesPolicy(registry) || !matchesPolicy(marker.initial) || marker.initial.stateId !== registry.stateId ||
        marker.initial.initialAvailableBytes !== registry.initialAvailableBytes || marker.initial.initialFreeInodes !== registry.initialFreeInodes) throw refused();
    if (marker.phase === "initializing") {
      if (!await pristine() || registry.nextProjectId !== 1000000) throw refused();
      await persist(this.config.pool.path, ".crew-workspace-pool.json", { ...marker, phase: "active" });
    }
    const reservations: z.infer<typeof reservationSchema>[] = [];
    const files = await readdir(join(this.config.stateDirectory, "jobs"));
    if (files.length > this.config.limits.maxJobs) throw refused();
    for (const name of files) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw refused();
      const reservation = reservationSchema.parse(await privateJson(join(this.config.stateDirectory, "jobs", name)));
      if (name !== reservation.jobId + ".json" || reservation.policyDigest !== registry.policyDigest || reservation.bytes !== this.config.limits.bytes || reservation.inodes !== this.config.limits.inodes || reservation.projectId >= registry.nextProjectId) throw refused();
      if ((this.config.version !== 1) !== ("broker" in reservation)) throw refused();
      reservations.push(reservation);
    }
    if (new Set(reservations.map(item => item.projectId)).size !== reservations.length) throw refused();
    const checkouts = reservations.flatMap(item => "checkouts" in item ? item.checkouts : []);
    if (checkouts.length > 4096 || new Set(checkouts.map(stage => stage.request.operationId)).size !== checkouts.length ||
        new Set(checkouts.map(stage => stage.request.attemptId)).size !== checkouts.length) throw refused();
    for (const name of await readdir(this.config.pool.path)) {
      if (["lost+found", ".crew-workspace-pool.json"].includes(name)) continue;
      if (name === ".brokers" && this.config.version !== 1) {
        const directory = join(this.config.pool.path, name), metadata = await lstat(directory);
        if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o7777) !== 0o700 || await realpath(directory) !== directory) throw refused();
        for (const job of await readdir(directory)) if (!reservations.some(item => item.jobId === job && "broker" in item && item.broker !== "unallocated")) throw refused();
        continue;
      }
      if (!reservations.some(item => item.jobId === name)) throw refused();
    }
    return { registry, reservations, observation };
  }
  inspectWorkspace(input: unknown) {
    const jobId = uuid.parse(input);
    return this.serial(async () => {
      const { reservations } = await this.state(), reservation = reservations.find(value => value.jobId === jobId);
      if (!reservation) throw new WorkspaceAllocationRefused("workspace_not_found");
      if (reservation.phase !== "ready") throw refused();
      const { execution } = this.config;
      const observed = usageObservation.parse(await this.helper("verify", [jobId, String(reservation.projectId), String(reservation.bytes), String(reservation.inodes),
        String(execution.uid), String(execution.gid), String(execution.writableUid), String(execution.writableGid)]));
      if (observed.projectId !== reservation.projectId || observed.hardBytes !== reservation.bytes || observed.hardInodes !== reservation.inodes) throw refused();
      return this.lease(reservation);
    });
  }
  /** All new mutation and directory IO stays in this daemon under the pool
   * queue/lock. Sealing joins it even after an HTTP peer has disconnected. */
  prepareCheckoutStage(input: unknown) {
    const call = checkoutStageServiceRequest.parse(input); this.checkCandidatePool(call.expectedPool);
    if (this.config.version === 1) throw refused();
    let intentStarted = false;
    return this.serial(async () => {
      const { saved, reservations } = await this.candidateState(), request = call.input;
      const authority = saved.jobs.find(job => job.authority?.jobId === request.jobId)?.authority;
      if (!authority || authority.generation !== request.generation || authority.adoptionId !== request.adoptionId || authority.phase !== "active") throw refused();
      const reservation = reservations.find(item => item.jobId === request.jobId);
      if (!reservation || !("broker" in reservation) || reservation.phase !== "ready") throw refused();
      const lease = this.lease(reservation); if (canonicalDigest(lease) !== request.leaseDigest) throw refused();
      const stages = "checkouts" in reservation ? reservation.checkouts : [], prior = stages.find(stage => stage.request.attemptId === request.attemptId || stage.request.operationId === request.operationId);
      if (prior) {
        if (canonicalDigest(prior.request) !== canonicalDigest(request)) throw refused();
        return checkoutStageOutcome.parse(prior.phase.kind === "intent" ? { kind: "unproven", request } : { kind: "retained", request, receipt: prior.phase.receipt });
      }
      const all = reservations.flatMap(value => "checkouts" in value ? value.checkouts : []);
      if (stages.length >= 256 || all.length >= 4096 || all.some(stage => stage.request.operationId === request.operationId || stage.request.attemptId === request.attemptId)) throw refused();
      const record = checkoutStageRecord.parse({ request, phase: { kind: "intent" } });
      const next = checkoutReservation.parse({ ...reservation, version: 3, checkouts: [...stages, record] });
      intentStarted = true;
      await persist(join(this.config.stateDirectory, "jobs"), request.jobId + ".json", next);
      const execution = this.config.execution;
      // This read-only helper has closed before new filesystem mutation starts.
      // Kernel project inheritance on the verified job parent charges the new
      // sibling to the existing quota; no project or limit is caller-selected.
      const verified = usageObservation.parse(await this.helper("verify", [request.jobId, String(reservation.projectId), String(reservation.bytes), String(reservation.inodes),
        String(execution.uid), String(execution.gid), String(execution.writableUid), String(execution.writableGid)]));
      if (verified.projectId !== lease.projectId || verified.hardBytes !== lease.bytes || verified.hardInodes !== lease.inodes) throw refused();
      const root = await open(lease.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      let receipt;
      try {
        const rootInfo = await root.stat({ bigint: true });
        if (rootInfo.uid !== BigInt(execution.uid) || rootInfo.gid !== BigInt(execution.gid) || (rootInfo.mode & 0o7777n) !== 0o700n || rootInfo.dev.toString() !== lease.device) throw refused();
        const at = (name: string) => `/proc/self/fd/${root.fd}/${name}`;
        const identity = (info: typeof rootInfo) => checkoutDirectoryIdentity.parse({ inode: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() });
        const workspaceInfo = await lstat(at("workspace"), { bigint: true });
        if (!workspaceInfo.isDirectory() || workspaceInfo.uid !== BigInt(execution.writableUid) || workspaceInfo.gid !== BigInt(execution.writableGid) ||
            (workspaceInfo.mode & 0o7777n) !== 0o700n || workspaceInfo.dev !== rootInfo.dev) throw refused();
        const name = checkoutStageName(request.attemptId); await mkdir(at(name), { mode: 0o700 });
        const stage = await open(at(name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const fresh = await stage.stat({ bigint: true });
          if (fresh.uid !== 0n || fresh.gid !== 0n || (fresh.mode & 0o7777n) !== 0o700n || (await readdir(`/proc/self/fd/${stage.fd}`)).length) throw refused();
          await stage.chown(execution.writableUid, execution.writableGid); await stage.chmod(0o700); await stage.sync(); await root.sync();
          const stageInfo = await stage.stat({ bigint: true });
          if (stageInfo.dev !== rootInfo.dev || stageInfo.uid !== BigInt(execution.writableUid) || stageInfo.gid !== BigInt(execution.writableGid) || (stageInfo.mode & 0o7777n) !== 0o700n) throw refused();
          receipt = checkoutStageReceipt.parse({ version: 1, jobId: request.jobId, operationId: request.operationId, attemptId: request.attemptId, leaseDigest: request.leaseDigest,
            device: lease.device, root: identity(rootInfo), workspace: identity(workspaceInfo), staged: identity(stageInfo) });
        } finally { await stage.close(); }
      } finally { await root.close(); }
      const ready = checkoutStageRecord.parse({ request, phase: { kind: "ready", receipt } });
      await persist(join(this.config.stateDirectory, "jobs"), request.jobId + ".json", { ...next, checkouts: [...stages, ready] });
      process.stderr.write(JSON.stringify({ event: "crew.allocator.checkout_stage_prepared", jobId: request.jobId, generation: request.generation,
        operationId: request.operationId, attemptId: request.attemptId, receiptDigest: canonicalDigest(receipt) }) + "\n");
      return checkoutStageOutcome.parse({ kind: "created", request, receipt });
    }).catch(error => {
      if (intentStarted) process.stderr.write(JSON.stringify({ event: "crew.allocator.checkout_stage_uncertain", jobId: call.input.jobId, generation: call.input.generation,
        operationId: call.input.operationId, attemptId: call.input.attemptId, code: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "allocation_unproven" }) + "\n");
      throw error;
    });
  }
  inspectCheckoutStage(input: unknown) {
    const call = checkoutStageInspection.parse(input); this.checkCandidatePool(call.expectedPool);
    return this.serial(async () => {
      const { saved, reservations } = await this.candidateState(), request = call.input, observer = call.observer;
      const authority = saved.jobs.find(job => job.authority?.jobId === observer.jobId)?.authority;
      if (!authority || observer.jobId !== request.jobId || authority.generation !== observer.generation || authority.adoptionId !== observer.adoptionId || request.generation > observer.generation) throw refused();
      const reservation = reservations.find(item => item.jobId === request.jobId);
      const record = reservation && "checkouts" in reservation ? reservation.checkouts.find(stage => stage.request.attemptId === request.attemptId) : null;
      if (!record || canonicalDigest(record.request) !== canonicalDigest(request)) throw refused();
      return checkoutStageOutcome.parse(record.phase.kind === "intent" ? { kind: "unproven", request } : { kind: "retained", request, receipt: record.phase.receipt });
    });
  }
  allocate(input: unknown) { const jobId = uuid.parse(input); return this.serial(() => this.allocateNow(jobId)); }
  private async allocateNow(jobId: string) {
    const { registry, reservations, observation } = await this.state();
    let reservation = reservations.find(item => item.jobId === jobId);
    if (!reservation) {
      const bytes = reservations.reduce((sum, item) => sum + item.bytes + 1024 * 1024, this.config.limits.bytes + 1024 * 1024);
      const inodes = reservations.reduce((sum, item) => sum + item.inodes + 2, this.config.limits.inodes + 2);
      if (reservations.length >= this.config.limits.maxJobs || bytes + this.config.limits.reserveBytes > registry.initialAvailableBytes ||
          inodes + this.config.limits.reserveInodes > registry.initialFreeInodes || observation.availableBytes < this.config.limits.reserveBytes || observation.freeInodes < this.config.limits.reserveInodes) throw new WorkspaceAllocationRefused("workspace_capacity");
      const candidate = usageObservation.parse(await this.helper("usage", [String(registry.nextProjectId)]));
      if (candidate.spaceBytes || candidate.inodes || candidate.hardBytes || candidate.hardInodes) throw refused();
      const initial = { jobId, projectId: registry.nextProjectId, phase: "intent", policyDigest: this.policyDigest, bytes: this.config.limits.bytes, inodes: this.config.limits.inodes };
      reservation = reservationSchema.parse(this.config.version === 1 ? initial : { ...initial, version: 2, broker: "unallocated" });
      const next = registrySchema.parse({ ...registry, nextProjectId: registry.nextProjectId + 1 });
      await persist(this.config.stateDirectory, "registry.json", next);
      await persist(join(this.config.stateDirectory, "jobs"), jobId + ".json", reservation);
    }
    const { execution } = this.config;
    const observed = usageObservation.parse(await this.helper(reservation.phase === "ready" ? "verify" : "prepare", [jobId, String(reservation.projectId), String(reservation.bytes), String(reservation.inodes),
      String(execution.uid), String(execution.gid), String(execution.writableUid), String(execution.writableGid)]));
    if (observed.projectId !== reservation.projectId || observed.hardBytes !== reservation.bytes || observed.hardInodes !== reservation.inodes) throw refused();
    if (reservation.phase === "intent") {
      reservation = reservationSchema.parse({ ...reservation, phase: "ready" });
      await persist(join(this.config.stateDirectory, "jobs"), jobId + ".json", reservation);
    }
    return this.lease(reservation);
  }
  inspectBroker(input: unknown) {
    const jobId = uuid.parse(input), config = this.config;
    if (config.version === 1) throw new WorkspaceAllocationRefused("host_unqualified");
    return this.serial(async () => {
      const { reservations } = await this.state(), reservation = reservations.find(value => value.jobId === jobId);
      if (!reservation || !("broker" in reservation) || reservation.broker === "unallocated") throw new WorkspaceAllocationRefused("workspace_not_found");
      if (reservation.phase !== "ready" || reservation.broker !== "ready") throw refused();
      const observed = usageObservation.extend({ rootInode: z.string().regex(/^[1-9][0-9]{0,19}$/) }).parse(await this.helper("verify-broker",
        [jobId, String(reservation.projectId), String(config.broker.uid), String(config.broker.gid)]));
      if (observed.projectId !== reservation.projectId || observed.hardBytes !== reservation.bytes || observed.hardInodes !== reservation.inodes) throw refused();
      return brokerWorkspaceLease.parse({ ...this.lease(reservation), root: join(config.pool.path, ".brokers", jobId), rootInode: observed.rootInode,
        credentialUid: config.broker.uid, credentialGid: config.broker.gid });
    });
  }
  async allocateBroker(input: unknown) {
    const jobId = uuid.parse(input), config = this.config;
    if (config.version === 1) throw new WorkspaceAllocationRefused("host_unqualified");
    await this.allocate(jobId);
    return this.serial(async () => {
      const { reservations } = await this.state();
      const saved = reservations.find(value => value.jobId === jobId);
      if (!saved || !("broker" in saved) || saved.phase !== "ready") throw refused();
      let reservation = saved;
      if (reservation.broker === "unallocated") {
        reservation = { ...reservation, broker: "intent" };
        await persist(join(config.stateDirectory, "jobs"), jobId + ".json", reservation);
      }
      const observed = usageObservation.extend({ rootInode: z.string().regex(/^[1-9][0-9]{0,19}$/) }).parse(await this.helper(
        reservation.broker === "ready" ? "verify-broker" : "prepare-broker", [jobId, String(reservation.projectId), String(config.broker.uid), String(config.broker.gid)]));
      if (observed.projectId !== reservation.projectId || observed.hardBytes !== reservation.bytes || observed.hardInodes !== reservation.inodes) throw refused();
      if (reservation.broker === "intent") {
        reservation = { ...reservation, broker: "ready" };
        await persist(join(config.stateDirectory, "jobs"), jobId + ".json", reservation);
      }
      return brokerWorkspaceLease.parse({ ...this.lease(reservation), root: join(config.pool.path, ".brokers", jobId), rootInode: observed.rootInode,
        credentialUid: config.broker.uid, credentialGid: config.broker.gid });
    });
  }
}
