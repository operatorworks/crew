import { randomUUID, createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, writeFile, lstat, statfs, chmod, chown } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { Connection } from "@temporalio/client";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { InstallationRecovery, RecoveryRefusedError, readRecoveryManifest, recoveryManifest,
  type RecoveryHooks, type RecoveryManifest, type RecoveryPins } from "./recovery.ts";
import type { SourceRecoveryFence } from "./recovery-fence.ts";
import { InstallationMaintenance } from "./installation-maintenance.ts";
import { maintenanceDrainStatus } from "./installation-maintenance-drain.ts";
import { MemberStore } from "./store.ts";
import { readCodingServiceConfiguration } from "./coding-worker.ts";
import { openCodingBackends } from "./coding-backends.ts";
import { effectsCoverageSettled } from "./job-effects-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { backupPayload, backupUploadConfiguration } from "./backup-contract.ts";
import { describeReferenceHost, protectedRootPath, readReferencePrivateJson, referenceCaptureConfiguration,
  referenceCaptureDirectory, referenceHostDescription, withReferenceCaptureLock, type ReferenceCaptureHost } from "./reference-capture-host.ts";
import type { RecoveryOperator } from "./recovery-cli.ts";

const uuid = z.uuid(), digest = z.string().regex(/^[a-f0-9]{64}$/);
const partialRequest = /^\.request-[a-f0-9-]{36}$/, partialPack = /^\.packing-[a-f0-9-]{36}$/;
const pinsSchema = recoveryManifest.pick({ applicationCommit: true, lockfileSha256: true, temporal: true, logicalNativeRoot: true });
const sourceRun = z.strictObject({ version: z.literal(1), id: uuid, holdId: uuid, generation: uuid,
  installationId: uuid, sourceInstance: uuid, createdAt: z.iso.datetime(), configurationFile: z.string().startsWith("/"),
  host: referenceHostDescription, pins: pinsSchema, codingSha256: digest,
  initial: z.strictObject({ maintenanceHoldId: uuid.nullable(), authorityGeneration: uuid.nullable(),
    latest: z.strictObject({ generation: uuid, sha256: digest }).nullable() }) });
type SourceRun = z.infer<typeof sourceRun>;
const rawObservation = z.strictObject({ version: z.literal(1), runId: uuid, generation: uuid,
  directory: z.string().startsWith("/"), manifestSha256: digest });
const packObservation = z.strictObject({ version: z.literal(1), runId: uuid, generation: uuid,
  manifestSha256: digest, backup: backupPayload });
type Raw = { directory: string; sha256: string; manifest: RecoveryManifest };
/** Verify live sessions after PID1 has stopped the registered writers. */
export async function assertReferenceDatabaseClientsClosed(input: { pool: Pool; application: string;
  databases: string[]; applicationName: string; controller: boolean }) {
  // Core uses a separate connection for its controller lock. During its
  // hooks, admit only the real granted bigint advisory lock holder, rather
  // than allowing every session with Core's application name.
  const clients = await input.pool.query(`SELECT 1 FROM pg_stat_activity a WHERE datname=ANY($1::text[])
    AND backend_type='client backend' AND NOT (datname=$2 AND usename='root' AND client_addr IS NULL AND
      (application_name=$3 OR $4 AND application_name='birbcrew-recovery-controller' AND EXISTS (
        SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='advisory' AND l.granted AND l.objsubid=1
        AND l.classid=((hashtextextended('birbcrew.recovery.controller',0)>>32)&4294967295)::oid
        AND l.objid=(hashtextextended('birbcrew.recovery.controller',0)&4294967295)::oid))) LIMIT 1`,
  [input.databases, input.application, input.applicationName, input.controller]);
  if (clients.rowCount) throw new RecoveryRefusedError("An unregistered database client remains; retain the source hold.");
}
type Prepared =
  | { kind: "capture"; run: SourceRun; directory: string; pins: RecoveryPins; hooks: RecoveryHooks }
  | { kind: "resume"; run: SourceRun; manifest: RecoveryManifest; hooks: RecoveryHooks };
const refuse = () => new RecoveryRefusedError("Source capture cannot safely advance; retain its hold and inspect private diagnostics.");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const existing = (error: unknown) => error instanceof Error && "code" in error && error.code === "EEXIST";

/** One actual Core instance. A hook-only guard would run after Core freezes SQL. */
class ReferenceRecovery extends InstallationRecovery {
  private prepared: Prepared | null = null;
  async during<T>(operation: Prepared, work: () => Promise<T>) {
    if (this.prepared) throw refuse();
    this.prepared = operation;
    try { return await work(); } finally { this.prepared = null; }
  }
  private captureContext() {
    const operation = this.prepared;
    if (!operation || operation.kind !== "capture") throw refuse();
    return operation;
  }
  override async freeze(generation?: string) {
    const operation = this.captureContext();
    if (generation !== operation.run.generation) throw refuse();
    return super.freeze(generation);
  }
  override async capture(directory: string, pins: RecoveryPins, hooks: RecoveryHooks) {
    const operation = this.captureContext();
    if (directory !== operation.directory || hooks !== operation.hooks || canonicalDigest(pins) !== canonicalDigest(operation.pins)) throw refuse();
    const { control } = await this.status();
    if (control.phase !== "frozen" || control.installation !== operation.run.installationId ||
        control.instance !== operation.run.sourceInstance || control.generation !== operation.run.generation) throw refuse();
    return super.capture(directory, pins, hooks);
  }
  override async resume(hooks: Pick<RecoveryHooks, "reconcile">, manifest: RecoveryManifest | null = null) {
    const operation = this.prepared;
    if (!operation || operation.kind !== "resume" || hooks !== operation.hooks || manifest !== operation.manifest) throw refuse();
    const { control } = await this.status();
    if (control.phase !== "frozen" || control.installation !== operation.run.installationId ||
        control.instance !== operation.run.sourceInstance || control.generation !== operation.run.generation) throw refuse();
    return super.resume(hooks, manifest);
  }
  override async holdForRestore(..._args: Parameters<InstallationRecovery["holdForRestore"]>): Promise<never> {
    throw new RecoveryRefusedError("Use the independently fenced restore operator for a restore hold.");
  }
  override async acceptRestore(..._args: Parameters<InstallationRecovery["acceptRestore"]>): Promise<never> {
    throw new RecoveryRefusedError("Use the independently fenced restore operator to accept a restored installation.");
  }
  override async bindRestoredHistory(..._args: Parameters<InstallationRecovery["bindRestoredHistory"]>): Promise<never> {
    throw new RecoveryRefusedError("Use the independently fenced restore operator to bind installed history.");
  }
}

async function syncDirectory(path: string) {
  const directory = await open(path, "r"); try { await directory.sync(); } finally { await directory.close(); }
}
async function privateDirectory(path: string) {
  await protectedRootPath(dirname(path), true);
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (!existing(error)) throw error; }
  await protectedRootPath(path, true);
  if (((await lstat(path)).mode & 0o7777) !== 0o700) throw refuse();
}
async function readOptional(path: string): Promise<unknown | null> {
  try { return await readReferencePrivateJson(path); } catch (error) { if (missing(error)) return null; throw error; }
}
/** Called only under the inherited installation lock. Rename exposes complete
 * records; an existing observation is compared, never overwritten. */
async function observeOnce(path: string, value: unknown) {
  const previous = await readOptional(path);
  if (previous !== null) {
    if (canonicalDigest(previous) !== canonicalDigest(value)) throw refuse();
    return;
  }
  await protectedRootPath(dirname(path), true);
  const temporary = join(dirname(path), ".record-" + randomUUID());
  try {
    await writeFile(temporary, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx", flush: true });
    await rename(temporary, path); await syncDirectory(dirname(path));
  } finally { await rm(temporary, { force: true }); }
}
async function publicRecord(path: string): Promise<unknown> {
  await protectedRootPath(path);
  if ((await lstat(path)).size > 1024 * 1024) throw refuse();
  return JSON.parse(await readFile(path, "utf8"));
}
function runDirectory(run: SourceRun) { return join(referenceCaptureDirectory, "runs", run.id); }
function runFile(run: SourceRun) { return join(runDirectory(run), "request.json"); }
function unstartedHostBinding(host: z.infer<typeof referenceHostDescription>) {
  return { ...host, baseline: host.baseline.map(({ mainPid: _pid, controlGroup: _group, ...service }) => service) };
}

async function recordedRaw(pool: Pool, run: SourceRun): Promise<Raw | null> {
  const row = (await pool.query(`SELECT completed_at,manifest_sha256 FROM birbcrew_ts.recovery_runs WHERE generation=$1`, [run.generation])).rows[0];
  if (!row?.completed_at) return null;
  const expected = digest.parse(row.manifest_sha256), root = join(runDirectory(run), "raw");
  let names: string[];
  try { names = await readdir(root); } catch (error) { if (missing(error)) throw refuse(); throw error; }
  if (names.length > 1024) throw refuse();
  for (const name of names.sort()) {
    if (!uuid.safeParse(name).success) throw refuse();
    const directory = join(root, name, "generation");
    try {
      await protectedRootPath(directory, true);
      const bytes = await readFile(join(directory, "manifest.json"));
      if (createHash("sha256").update(bytes).digest("hex") !== expected) continue;
      const manifest = await readRecoveryManifest(directory);
      const actualPins: RecoveryPins = { applicationCommit: manifest.applicationCommit, lockfileSha256: manifest.lockfileSha256,
        temporal: manifest.temporal, logicalNativeRoot: manifest.logicalNativeRoot };
      if (manifest.generation !== run.generation || manifest.installation !== run.installationId || manifest.sourceInstance !== run.sourceInstance ||
          canonicalDigest(actualPins) !== canonicalDigest(run.pins)) throw refuse();
      return { directory, sha256: expected, manifest };
    } catch (error) { if (!missing(error)) throw error; }
  }
  throw refuse();
}

/** SQL owns generations. Actual Root services must recognize exactly those
 * scopes and remove every native/watch/auxiliary reader before stopping. */
async function quiesceEffects(pool: Pool, run: SourceRun, coding: Awaited<ReturnType<typeof readCodingServiceConfiguration>>) {
  const backends = await openCodingBackends(coding);
  const scopes = (await pool.query(`SELECT DISTINCT ON (job_id) job_id AS "jobId",generation::text AS generation
    FROM birbcrew_ts.job_executions ORDER BY job_id,generation DESC`)).rows.map(row =>
      z.strictObject({ jobId: uuid, generation: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).parse(row));
  const [runtime, broker] = await Promise.all([backends.runtime.inventory(), backends.broker.inventory()]);
  const jobs = new Set([...runtime.registry.jobs, ...broker.registry.jobs].map(job => job.jobId));
  const proofs = [];
  for (const jobId of [...jobs].sort()) {
    const scope = scopes.find(value => value.jobId === jobId);
    if (!scope || runtime.registry.jobs.find(job => job.jobId === jobId)?.generation !== scope.generation ||
        broker.registry.jobs.find(job => job.jobId === jobId)?.generation !== scope.generation) throw refuse();
    const proof = await backends.effects.quiesce(scope);
    if (!effectsCoverageSettled(proof.coverage, true)) throw refuse();
    proofs.push(proof.evidenceDigest);
  }
  const [afterRuntime, afterBroker] = await Promise.all([backends.runtime.inventory(), backends.broker.inventory()]);
  if (afterRuntime.containers.length || afterRuntime.orphanedContainerIds.length || afterRuntime.changedContainerIds.length ||
      afterRuntime.network.unverifiedResources.length || afterRuntime.network.proxies.length || afterRuntime.registry.network?.leases.length ||
      afterRuntime.network.networks.some(network => network.jobId !== null) || afterBroker.orphanedScopes.length || afterBroker.changedScopes.length ||
      afterBroker.scopes.some(scope => scope.populated || scope.pids.length) || afterBroker.inflight.length || afterBroker.preparations.length ||
      afterBroker.artifactReads.length || afterBroker.remoteReads?.length || afterBroker.readRetirements?.length ||
      afterBroker.watchReads?.some(read => !read.removed || read.cleanupFailed)) throw refuse();
  return { version: 1, runId: run.id, generation: run.generation, holdId: run.holdId, sourceInstance: run.sourceInstance,
    machineId: run.host.machineId, configurationSha256: run.host.configurationSha256, evidenceDigests: proofs };
}

/** Root private module supplies its authorized backup Pool and independently
 * provisioned authority. Every physical hook is constructed here. */
export async function openReferenceCapture(input: { pool: Pool; fence: SourceRecoveryFence; pins: RecoveryPins; configurationFile: string }) {
  const configuration = referenceCaptureConfiguration.parse(await readReferencePrivateJson(input.configurationFile));
  const pins = pinsSchema.parse(input.pins);
  if (pins.temporal.mode !== "persistent") throw refuse();
  const databaseSession = z.strictObject({ application: z.string(), user: z.string(), sessionUser: z.string(), local: z.boolean() })
    .parse((await input.pool.query(`SELECT current_setting('application_name') AS application, current_user AS "user",
      session_user AS "sessionUser", inet_client_addr() IS NULL AS local`)).rows[0]);
  const applicationName = `crew-reference-capture:${process.pid}`;
  if (databaseSession.application !== applicationName || databaseSession.user !== "root" ||
      databaseSession.sessionUser !== "root" || !databaseSession.local) throw refuse();
  const recovery = new ReferenceRecovery(input.pool, input.fence), maintenance = new InstallationMaintenance(input.pool);
  const store = new MemberStore(input.pool);
  let prepared: { run: SourceRun; host: ReferenceCaptureHost; directory: string } | null = null;
  const hooks: RecoveryHooks = {
    async quiesce() {
      if (!prepared) throw refuse();
      await heldSource(prepared.run, true);
      await prepared.host.action("closed", runFile(prepared.run));
      await databaseClientsClosed();
    },
    async snapshot(directory) {
      if (!prepared || directory !== prepared.directory) throw refuse();
      const artifacts = await prepared.host.capture(runFile(prepared.run), directory);
      const file = "consumers.json";
      await writeFile(join(directory, file), JSON.stringify({ version: 1, runId: prepared.run.id, generation: prepared.run.generation,
        sourceInstance: prepared.run.sourceInstance, host: prepared.run.host, configuration, pins }) + "\n",
      { flag: "wx", mode: 0o600, flush: true });
      return [...artifacts, { kind: "consumer-state", file }];
    },
    async reconcile(manifest) {
      if (!prepared || !manifest || manifest.generation !== prepared.run.generation) throw refuse();
      await heldSource(prepared.run, true);
      const raw = await recordedRaw(input.pool, prepared.run);
      if (!raw || canonicalDigest(raw.manifest) !== canonicalDigest(manifest)) throw refuse();
      await prepared.host.action("closed", runFile(prepared.run));
      await databaseClientsClosed();
    },
  };
  const operator: RecoveryOperator = { recovery, pins, hooks, close: () => input.pool.end() };

  async function control() {
    const status = await recovery.status();
    if (status.control.installation !== configuration.installationId) throw refuse();
    return status;
  }
  async function databaseClientsClosed() {
    const databases = [configuration.postgres.application, configuration.postgres.persistence, configuration.postgres.visibility];
    await assertReferenceDatabaseClientsClosed({ pool: input.pool, application: configuration.postgres.application,
      databases, applicationName, controller: prepared !== null });
  }
  async function sourceHealthy(coding: Awaited<ReturnType<typeof readCodingServiceConfiguration>>) {
    // Type=simple startup returns before these APIs listen. This is a bounded
    // service-readiness wait; existing Native/tool deadlines are unchanged.
    const deadline = Date.now() + 120000;
    while (true) {
      try {
        await openCodingBackends(coding);
        const connection = await Connection.connect({ address: configuration.temporal.address, connectTimeout: 5000 });
        try {
          const information = await connection.withDeadline(Date.now() + 5000, () => connection.workflowService.getSystemInfo({}));
          if (information.serverVersion !== pins.temporal.serverVersion) throw refuse();
        } finally { await connection.close(); }
        return;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await delay(250);
      }
    }
  }
  async function heldSource(run: SourceRun, frozen = false) {
    const [{ control: current }, held, authority] = await Promise.all([control(), maintenance.status(),
      input.fence.verifyOwner(run.installationId, run.sourceInstance)]);
    if (current.installation !== run.installationId || current.instance !== run.sourceInstance ||
        held.phase !== "held" || held.holdId !== run.holdId || held.purpose !== "backup" || current.phase === "restored" ||
        (current.phase === "frozen" && current.generation !== run.generation) || (frozen && current.phase !== "frozen")) throw refuse();
    const allowedGeneration = current.phase === "active" && authority.phase === "active"
      ? authority.generation === run.initial.authorityGeneration || authority.generation === run.generation
      : authority.generation === run.generation || authority.phase === "active" && authority.generation === run.initial.authorityGeneration;
    if (!allowedGeneration || authority.phase === "restored") throw refuse();
    const coding = await readCodingServiceConfiguration(configuration.codingConfiguration);
    if (canonicalDigest(coding) !== run.codingSha256 || coding.installationId !== run.installationId ||
        coding.broker.identity.instanceId !== run.sourceInstance) throw refuse();
    return { current, held, authority, coding };
  }
  async function drained(run: SourceRun) {
    const { current } = await heldSource(run);
    const status = await maintenanceDrainStatus({ store, holdId: run.holdId, timeline: current.phase === "frozen"
      ? { phase: "frozen", generation: run.generation } : { phase: "active" } });
    if (!status.nativeBarrierAvailable || Object.values(status.pending).some(count => count !== 0)) throw refuse();
    return status;
  }
  async function runs() {
    const directory = join(referenceCaptureDirectory, "runs"); await privateDirectory(directory);
    const names = await readdir(directory); if (names.length > 10000) throw refuse();
    const result: SourceRun[] = [];
    for (const name of names.sort()) {
      if (partialRequest.test(name) && uuid.safeParse(name.slice(9)).success) continue;
      if (!uuid.safeParse(name).success) throw refuse();
      const value = sourceRun.parse(await readReferencePrivateJson(join(directory, name, "request.json")));
      if (value.id !== name || value.installationId !== configuration.installationId || value.configurationFile !== input.configurationFile) throw refuse();
      result.push(value);
    }
    return result;
  }
  async function createRun(hostControl: ReferenceCaptureHost) {
    const [{ control: current, latest }, openState, host] = await Promise.all([control(), maintenance.status(), describeReferenceHost(input.configurationFile)]);
    const authority = await input.fence.verifyOwner(current.installation, current.instance);
    if (current.phase !== "active" || openState.phase !== "open" || authority.phase !== "active") throw refuse();
    if (host.baseline.some(service => ["backend", "temporal", "execution", "storage"].includes(service.role) && !service.active))
      throw new RecoveryRefusedError("Start and verify the registered storage, execution, backend and Temporal services before capture.");
    const deployment = z.object({ applicationCommit: z.string(), lockfileSha256: z.string(), managedFiles: z.record(z.string(), digest) })
      .parse(await publicRecord("/var/lib/crew/deployment.json"));
    if (deployment.applicationCommit !== pins.applicationCommit || deployment.lockfileSha256 !== pins.lockfileSha256) throw refuse();
    const database = z.strictObject({ name: z.string(), systemIdentifier: z.string() }).parse((await input.pool.query(`SELECT current_database() AS name,
      (SELECT system_identifier::text FROM pg_control_system()) AS "systemIdentifier"`)).rows[0]);
    if (database.name !== configuration.postgres.application || database.systemIdentifier !== configuration.postgres.systemIdentifier) throw refuse();
    for (const service of host.baseline) for (const file of service.files) {
      const expected = deployment.managedFiles[file.path.slice(1)];
      if (expected !== undefined && expected !== file.sha256) throw refuse();
    }
    // RAW plus the packer's additional plaintext tar and ciphertext. Existing
    // failed/retained data is already deducted from actual available blocks.
    const maximum = Object.entries(configuration.limits).filter(([key]) => ["applicationBytes", "temporalBytes", "nativeBytes", "configurationBytes"].includes(key))
      .reduce((sum, [, value]) => sum + BigInt(value), 0n);
    const overhead = BigInt(configuration.limits.stateFiles) * 2048n + 32n * 1024n ** 2n;
    if (BigInt(configuration.limits.nativeBytes) < BigInt(host.workspace.bytes) + BigInt(configuration.limits.stateBytes) + overhead) throw refuse();
    const space = await statfs(referenceCaptureDirectory, { bigint: true });
    if (space.bavail * space.bsize < 3n * (maximum + 8n * 1024n ** 2n) + BigInt(configuration.reserveBytes)) throw refuse();
    const coding = await readCodingServiceConfiguration(configuration.codingConfiguration);
    if (coding.installationId !== current.installation || coding.broker.identity.instanceId !== current.instance) throw refuse();
    const requiredRoots = [
      { path: "/var/lib/crew/broker", account: "root" }, { path: "/var/lib/crew/runtime-state", account: "crew-execution" },
      { path: "/var/lib/crew/workspace-state", account: "root" }, { path: coding.directory, account: "crew-worker" },
    ];
    if (pins.logicalNativeRoot !== coding.directory || requiredRoots.some(required =>
      !configuration.stateRoots.some(root => root.path === required.path && root.account === required.account))) throw refuse();
    await sourceHealthy(coding);
    if (canonicalDigest(await readReferencePrivateJson(input.configurationFile)) !== canonicalDigest(configuration)) throw refuse();
    const upload = backupUploadConfiguration.parse(await readReferencePrivateJson(configuration.uploadConfiguration));
    if (upload.installationId !== configuration.installationId || upload.outbox !== "/var/lib/crew/backup-outbox" ||
        upload.verificationKeyFile !== configuration.encryption.verificationKey) throw refuse();
    await hostControl.preflight(input.configurationFile);
    const run = sourceRun.parse({ version: 1, id: randomUUID(), holdId: randomUUID(), generation: randomUUID(),
      installationId: current.installation, sourceInstance: current.instance, createdAt: new Date().toISOString(),
      configurationFile: input.configurationFile, host, pins, codingSha256: canonicalDigest(coding),
      initial: { maintenanceHoldId: openState.holdId, authorityGeneration: authority.generation,
        latest: latest ? { generation: latest.generation, sha256: latest.sha256 } : null } });
    const root = join(referenceCaptureDirectory, "runs"), staging = join(root, ".request-" + run.id);
    await privateDirectory(staging);
    await observeOnce(join(staging, "request.json"), run);
    await rename(staging, runDirectory(run)); await syncDirectory(root);
    return run;
  }
  async function captureSource(run: SourceRun, host: ReferenceCaptureHost) {
    await heldSource(run);
    const before = await readOptional(join(runDirectory(run), "quiescence.json"));
    const state = (await control()).control;
    if (before === null) {
      if (state.phase !== "active") throw refuse();
      await host.action("inhibit", runFile(run));
      await host.action("prepare-backends", runFile(run));
      await sourceHealthy((await heldSource(run)).coding);
      await heldSource(run);
      await host.action("drain", runFile(run)); await drained(run);
      await host.action("stop-applications", runFile(run));
      await host.action("drain", runFile(run)); await drained(run);
      const { coding } = await heldSource(run);
      const observation = await quiesceEffects(input.pool, run, coding);
      await drained(run);
      await observeOnce(join(runDirectory(run), "quiescence.json"), observation);
    } else {
      const proof = z.object({ version: z.literal(1), runId: uuid, generation: uuid, holdId: uuid, sourceInstance: uuid,
        machineId: z.string(), configurationSha256: digest }).parse(before);
      if (proof.runId !== run.id || proof.generation !== run.generation || proof.holdId !== run.holdId ||
          proof.sourceInstance !== run.sourceInstance || proof.machineId !== run.host.machineId || proof.configurationSha256 !== run.host.configurationSha256) throw refuse();
      await drained(run);
    }
    await host.action("stop", runFile(run)); await host.action("closed", runFile(run));
    await databaseClientsClosed();
    await drained(run);
    const root = join(runDirectory(run), "raw"); await privateDirectory(root);
    const attempt = join(root, randomUUID()); await privateDirectory(attempt);
    const directory = join(attempt, "generation"); await privateDirectory(directory);
    prepared = { run, host, directory };
    let failure: unknown;
    try {
      await recovery.during({ kind: "capture", run, directory, pins: run.pins, hooks }, async () => {
        await recovery.freeze(run.generation); await recovery.capture(directory, run.pins, hooks);
      });
    } catch (error) { failure = error; } finally { prepared = null; }
    const raw = await recordedRaw(input.pool, run); if (!raw) throw failure ?? refuse();
    return raw;
  }
  async function resumeSource(run: SourceRun, raw: Raw, host: ReferenceCaptureHost) {
    const { current, authority } = await heldSource(run);
    if (current.phase === "frozen") {
      if (authority.generation !== run.generation || !["held", "active"].includes(authority.phase)) throw refuse();
      prepared = { run, host, directory: raw.directory };
      try { await recovery.during({ kind: "resume", run, manifest: raw.manifest, hooks }, () => recovery.resume(hooks, raw.manifest)); }
      finally { prepared = null; }
    }
    const ready = await heldSource(run);
    if (ready.current.phase !== "active" || ready.authority.phase !== "active" || ready.authority.generation !== run.generation) throw refuse();
    await host.action("uninhibit", runFile(run)); await host.action("start", runFile(run));
    await sourceHealthy(ready.coding);
    await heldSource(run);
    await maintenance.release(run.holdId);
    await observeOnce(join(runDirectory(run), "source-released.json"), { version: 1, runId: run.id, holdId: run.holdId, generation: run.generation });
  }
  async function packSource(run: SourceRun, raw: Raw, host: ReferenceCaptureHost) {
    const upload = backupUploadConfiguration.parse(await readReferencePrivateJson(configuration.uploadConfiguration));
    if (upload.installationId !== run.installationId || upload.outbox !== "/var/lib/crew/backup-outbox" ||
        upload.verificationKeyFile !== configuration.encryption.verificationKey) throw refuse();
    await observeOnce(join(runDirectory(run), "raw.json"), rawObservation.parse({ version: 1, runId: run.id, generation: run.generation,
      directory: raw.directory, manifestSha256: raw.sha256 }));
    const root = join(runDirectory(run), "packing"); await privateDirectory(root);
    const previous = await readOptional(join(runDirectory(run), "pack.json"));
    let binding = previous === null ? null : packObservation.parse(previous);
    if (binding && (binding.runId !== run.id || binding.generation !== run.generation || binding.manifestSha256 !== raw.sha256)) throw refuse();
    let source: string | null = null;
    if (binding === null) {
      const names = await readdir(root); if (names.length > 1024) throw refuse();
      for (const name of names.sort()) {
        if (partialPack.test(name) && uuid.safeParse(name.slice(9)).success) continue;
        if (!uuid.safeParse(name).success) throw refuse();
        const attempt = join(root, name), expected = await readReferencePrivateJson(join(attempt, "input.json"));
        if (canonicalDigest(expected) !== canonicalDigest({ version: 1, runId: run.id, manifestSha256: raw.sha256 })) throw refuse();
        const outbox = join(attempt, "outbox");
        const candidates = (await readdir(outbox)).filter(name => uuid.safeParse(name).success);
        if (candidates.length > 1) throw refuse();
        if (candidates.length) { source = join(outbox, candidates[0]); break; }
      }
      if (source === null) {
        const id = randomUUID(), staging = join(root, ".packing-" + id), attempt = join(root, id);
        await privateDirectory(staging);
        await observeOnce(join(staging, "input.json"), { version: 1, runId: run.id, manifestSha256: raw.sha256 });
        await privateDirectory(join(staging, "outbox")); await syncDirectory(staging);
        await rename(staging, attempt); await syncDirectory(root);
        const outbox = join(attempt, "outbox");
        const packed = await host.pack(runFile(run), raw.directory, outbox); source = join(outbox, packed.backupId);
      }
      const payload = await host.authenticate(runFile(run), source);
      if (payload.createdAt !== raw.manifest.createdAt || payload.backupId !== source.split("/").at(-1)) throw refuse();
      binding = packObservation.parse({ version: 1, runId: run.id, generation: run.generation, manifestSha256: raw.sha256, backup: payload });
      await observeOnce(join(runDirectory(run), "pack.json"), binding);
    }
    const destination = join(upload.outbox, binding.backup.backupId);
    let published = false;
    try {
      await protectedRootPath(destination, true);
      if (canonicalDigest(await host.authenticate(runFile(run), destination)) !== canonicalDigest(binding.backup)) throw refuse();
      published = true;
    } catch (error) { if (!missing(error)) throw error; }
    if (!published) {
      if (source === null) {
        for (const name of await readdir(root)) {
          if (partialPack.test(name) && uuid.safeParse(name.slice(9)).success) continue;
          if (!uuid.safeParse(name).success) throw refuse();
          const candidate = join(root, name, "outbox", binding.backup.backupId);
          try { await protectedRootPath(candidate, true); source = candidate; break; }
          catch (error) { if (!missing(error)) throw error; }
        }
      }
      if (source === null || canonicalDigest(await host.authenticate(runFile(run), source)) !== canonicalDigest(binding.backup)) throw refuse();
      await protectedRootPath(upload.outbox, true);
      const backupUid = run.host.accounts["crew-backup"];
      if (backupUid === undefined) throw refuse();
      for (const name of ["archive.age", "envelope.json"]) {
        await protectedRootPath(join(source, name)); await chown(join(source, name), 0, backupUid); await chmod(join(source, name), 0o640);
      }
      await chown(source, 0, backupUid); await chmod(source, 0o750);
      const parent = dirname(source); await rename(source, destination);
      await syncDirectory(upload.outbox); await syncDirectory(parent);
    }
    await observeOnce(join(runDirectory(run), "sealed.json"), binding);
    return binding.backup;
  }
  async function status() {
    const [{ control: current }, held, all] = await Promise.all([control(), maintenance.status(), runs()]);
    let latest: string | null = null, pendingEncryption = 0, unfinished = 0;
    for (const run of all) {
      const sealed = await readOptional(join(runDirectory(run), "sealed.json"));
      if (sealed !== null) {
        const receipt = packObservation.parse(sealed);
        if (receipt.runId !== run.id || receipt.generation !== run.generation) throw refuse();
        if (latest === null || receipt.backup.createdAt > latest) latest = receipt.backup.createdAt;
      } else if (await readOptional(join(runDirectory(run), "raw.json")) !== null) pendingEncryption++;
      if (await readOptional(join(runDirectory(run), "source-released.json")) === null &&
          (held.phase === "held" && held.holdId === run.holdId ||
           (await input.pool.query("SELECT 1 FROM birbcrew_ts.recovery_runs WHERE generation=$1", [run.generation])).rowCount)) unfinished++;
    }
    return { phase: current.phase, maintenance: held.phase, lastSealedAt: latest, pendingEncryption, unfinished,
      missed: latest === null || Date.now() - Date.parse(latest) > 26 * 3600_000 };
  }
  async function run(trigger: "scheduled" | "recover") {
    return withReferenceCaptureLock(async host => {
      const all = await runs(), [{ control: current, latest }, held] = await Promise.all([control(), maintenance.status()]);
      const last = all.at(-1);
      if (last) {
        try { await host.prune(runFile(last)); }
        catch { process.stderr.write(JSON.stringify({ event: "reference_capture_local_retention_pending" }) + "\n"); }
      }
      let selected = held.phase === "held" ? all.find(run => run.holdId === held.holdId && run.sourceInstance === current.instance) : undefined;
      if (held.phase === "held" && !selected) throw refuse();
      if (!selected && current.phase !== "active") throw refuse();
      if (!selected && held.phase === "open") {
        const authority = await input.fence.verifyOwner(current.installation, current.instance);
        const released = all.find(run => run.holdId === held.holdId && run.sourceInstance === current.instance &&
          run.generation === authority.generation && authority.phase === "active");
        if (released && await readOptional(join(runDirectory(released), "sealed.json")) === null) {
          const raw = await recordedRaw(input.pool, released);
          if (raw) {
            // An exact open tombstone proves release, including a lost reply.
            // It never grants permission to restart an old service baseline.
            await observeOnce(join(runDirectory(released), "source-released.json"),
              { version: 1, runId: released.id, holdId: released.holdId, generation: released.generation });
            try { await packSource(released, raw, host); }
            catch { process.stderr.write(JSON.stringify({ event: "reference_capture_encryption_pending", generation: released.generation }) + "\n"); }
          }
        }
        const fresh = await describeReferenceHost(input.configurationFile);
        const codingSha256 = canonicalDigest(await readCodingServiceConfiguration(configuration.codingConfiguration));
        selected = all.find(run => run.sourceInstance === current.instance && run.initial.maintenanceHoldId === held.holdId &&
          run.initial.authorityGeneration === authority.generation && authority.phase === "active" &&
          run.codingSha256 === codingSha256 && canonicalDigest(run.pins) === canonicalDigest(pins) &&
          canonicalDigest(unstartedHostBinding(run.host)) === canonicalDigest(unstartedHostBinding(fresh)) &&
          canonicalDigest(run.initial.latest) === canonicalDigest(latest ? { generation: latest.generation, sha256: latest.sha256 } : null));
      }
      if (!selected && trigger === "scheduled") selected = await createRun(host);
      if (selected) {
        const run = selected;
        if (held.phase === "open") {
          await host.preflight(input.configurationFile);
          const fresh = await describeReferenceHost(input.configurationFile);
          if (canonicalDigest(unstartedHostBinding(fresh)) !== canonicalDigest(unstartedHostBinding(run.host)) ||
              canonicalDigest(await readCodingServiceConfiguration(configuration.codingConfiguration)) !== run.codingSha256) throw refuse();
          await maintenance.begin({ holdId: run.holdId, purpose: "backup" });
        }
        let raw = await recordedRaw(input.pool, run);
        if (!raw) raw = await captureSource(run, host);
        try {
          await observeOnce(join(runDirectory(run), "raw.json"), rawObservation.parse({ version: 1, runId: run.id, generation: run.generation,
            directory: raw.directory, manifestSha256: raw.sha256 }));
        } catch {
          process.stderr.write(JSON.stringify({ event: "reference_capture_catalog_pending", generation: run.generation }) + "\n");
        }
        await resumeSource(run, raw, host);
        try {
          const backup = await packSource(run, raw, host);
          return { kind: "sealed", generation: run.generation, backupId: backup.backupId, availability: "active" };
        } catch {
          process.stderr.write(JSON.stringify({ event: "reference_capture_encryption_pending", generation: run.generation }) + "\n");
          return { kind: "raw", generation: run.generation, encryption: "pending", availability: "active" };
        }
      }
      for (const candidate of all) {
        if (await readOptional(join(runDirectory(candidate), "sealed.json")) !== null) continue;
        const raw = await recordedRaw(input.pool, candidate); if (!raw) continue;
        try { await packSource(candidate, raw, host); }
        catch { process.stderr.write(JSON.stringify({ event: "reference_capture_encryption_pending", generation: candidate.generation }) + "\n"); }
      }
      return { kind: "idle", availability: held.phase === "held" ? "held" : "active" };
    });
  }
  return { operator, run, status };
}
