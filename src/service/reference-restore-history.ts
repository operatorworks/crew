import { constants, fstatSync } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { InstallationRecovery, RecoveryRefusedError } from "./recovery.ts";
import { jobBrokerConfiguration, jobBrokerPolicyDigest } from "./job-broker-configuration.ts";
import { jobRuntimeConfiguration, jobRuntimePolicyDigest } from "./job-runtime-service.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { brokerPrivateRegistry } from "./job-broker-history-contract.ts";
import { runtimeRegistry } from "./job-runtime-contract.ts";
import { acceptedRestoreHistory } from "./recovery-acceptance-contract.ts";
import { RestoredHistoryFiles } from "./job-restored-history-files.ts";
import { protectedRootPath, referenceCaptureDirectory } from "./reference-capture-host.ts";

const base = "/var/lib/crew/restore", brokerDirectory = "/var/lib/crew/broker", runtimeDirectory = "/var/lib/crew/runtime-state";
const brokerConfiguration = "/etc/crew/broker.json", runtimeConfiguration = "/etc/crew/runtime.json";
const refuse = (): never => { throw new RecoveryRefusedError("Keep the restore held; installed history verification failed."); };
const preparedRecord = z.object({ version: z.literal(1), operationId: z.uuid(), installationId: z.uuid(), generation: z.uuid(),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/), targetSystemIdentifier: z.string().regex(/^[1-9][0-9]{0,19}$/), rawDirectory: z.string() });
const inhibitRecord = preparedRecord.omit({ rawDirectory: true }).extend({ kind: z.literal("restore") });

async function json(path: string, maximum: number, uid: number, gid: number, mode: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOATIME);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(uid) || before.gid !== BigInt(gid) || before.nlink !== 1n ||
      (before.mode & 0o7777n) !== BigInt(mode) || before.size < 1n || before.size > BigInt(maximum)) return refuse();
    const bytes = Buffer.alloc(Number(before.size) + 1); let used = 0;
    while (used < bytes.length) { const read = await file.read(bytes, used, bytes.length - used, null); if (!read.bytesRead) break; used += read.bytesRead; }
    const after = await file.stat({ bigint: true }), named = await lstat(path, { bigint: true });
    if (used !== Number(before.size) || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs ||
      named.dev !== before.dev || named.ino !== before.ino || named.ctimeNs !== before.ctimeNs || named.nlink !== 1n) return refuse();
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used)));
    return value;
  } finally { await file.close(); }
}

/** restore-target.py takes these three locks, then execs the operator CLI.
 * The same PID and open file descriptions retain the locks through SQL commit. */
async function directoryLease(variable: string, directory: string, uid: number, gid: number) {
  const descriptor = Number(process.env[variable]);
  if (!Number.isInteger(descriptor) || descriptor < 3 || descriptor > 64 || await realpath(directory) !== directory) return refuse();
  const named = await lstat(directory, { bigint: true }), held = fstatSync(descriptor, { bigint: true });
  const info = await readFile(`/proc/self/fdinfo/${descriptor}`, "utf8");
  const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/m.exec(info);
  if (!named.isDirectory() || named.uid !== BigInt(uid) || named.gid !== BigInt(gid) || (named.mode & 0o7777n) !== 0o700n ||
    !held.isDirectory() || held.dev !== named.dev || held.ino !== named.ino || !lock ||
    Number(lock[1]) !== process.pid || BigInt(lock[2]) !== held.ino) return refuse();
  return descriptor;
}

/** Reads actual stopped journals and authenticated coordinator-retained source
 * files. This neither imports an authority plan nor transfers/activates a host. */
export async function bindReferenceRestoredHistory(recovery: InstallationRecovery, input: unknown) {
  const operationId = z.uuid().parse(input);
  if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.getgid?.() !== 0 || process.getegid?.() !== 0) return refuse();
  await protectedRootPath(`${base}/${operationId}`, true);
  await protectedRootPath(brokerConfiguration); await protectedRootPath(runtimeConfiguration);
  const prepared = preparedRecord.parse(await json(`${base}/${operationId}/prepared.json`, 64 * 1024 ** 2, 0, 0, 0o600));
  if (prepared.operationId !== operationId || prepared.rawDirectory !== `${base}/${operationId}/raw`) return refuse();
  const { rows: [database] } = await recovery.pool.query(`SELECT current_database() AS name,current_setting('port') AS port,
    system_identifier::text AS identity FROM pg_control_system()`);
  if (database.identity !== prepared.targetSystemIdentifier) return refuse();

  async function snapshot() {
    const broker = jobBrokerConfiguration.parse(await json(brokerConfiguration, 131072, 0, 0, 0o600));
    // The runtime configuration is Root-owned and readable by its execution group.
    const runtimeMetadata = await lstat(runtimeConfiguration);
    const runtime = jobRuntimeConfiguration.parse(await json(runtimeConfiguration, 65536, 0, runtimeMetadata.gid, 0o640));
    if (runtime.version !== 3 || runtimeMetadata.gid !== runtime.api.executionGid || broker.directory !== brokerDirectory || runtime.directory !== runtimeDirectory ||
      broker.installationId !== prepared.installationId || runtime.installationId !== prepared.installationId || !broker.history ||
      broker.history.restoreOperationId !== operationId) return refuse();
    const sql = new URL(broker.databaseUrl);
    if (!["127.0.0.1", "[::1]"].includes(sql.hostname) || decodeURIComponent(sql.pathname.slice(1)) !== database.name || (sql.port || "5432") !== database.port) return refuse();
    const global = await directoryLease("CREW_RESTORE_DIRECTORY_FD", referenceCaptureDirectory, 0, 0);
    const brokerFd = await directoryLease("CREW_RESTORE_BROKER_FD", brokerDirectory, 0, 0);
    const runtimeFd = await directoryLease("CREW_RESTORE_RUNTIME_FD", runtimeDirectory, runtime.api.executionUid, runtime.api.executionGid);
    if (new Set([global, brokerFd, runtimeFd]).size !== 3) return refuse();
    const inhibit = inhibitRecord.parse(await json(`/proc/self/fd/${global}/inhibit`, 1048576, 0, 0, 0o600));
    if (inhibit.operationId !== operationId || inhibit.installationId !== prepared.installationId || inhibit.generation !== prepared.generation ||
      inhibit.manifestSha256 !== prepared.manifestSha256 || inhibit.targetSystemIdentifier !== prepared.targetSystemIdentifier) return refuse();
    try { await lstat("/run/crew-backup-capture/hold.env"); return refuse(); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    const target = { installationId: broker.installationId, instanceId: broker.instanceId, policyDigest: jobBrokerPolicyDigest(broker) };
    const marker = brokerRegistryIdentity.parse(await json(`/proc/self/fd/${brokerFd}/broker-instance.json`, 65536, 0, 0, 0o600));
    const brokerState = brokerPrivateRegistry.parse(await json(`/proc/self/fd/${brokerFd}/broker.json`, 32 * 1024 ** 2, 0, 0, 0o600));
    const runtimeState = runtimeRegistry.parse(await json(`/proc/self/fd/${runtimeFd}/runtime.json`, 32 * 1024 ** 2,
      runtime.api.executionUid, runtime.api.executionGid, 0o600));
    const imported = brokerState.restoredFrom;
    if (!imported || canonicalDigest(marker) !== canonicalDigest(target) || canonicalDigest(brokerRegistryIdentity.strip().parse(brokerState)) !== canonicalDigest(target) ||
      canonicalDigest(imported.targetBroker) !== canonicalDigest(target) || runtimeState.policyDigest !== jobRuntimePolicyDigest(runtime) ||
      imported.targetRuntimePolicyDigest !== runtimeState.policyDigest) return refuse();
    const files = await RestoredHistoryFiles.open({ selector: broker.history, restoration: imported });
    try {
      const originalMarker = await files.read(broker.history.brokerRootId, ["broker-instance.json"], 65536);
      const originalBroker = await files.read(broker.history.brokerRootId, ["broker.json"], 32 * 1024 ** 2);
      const originalRuntime = await files.read(broker.history.runtimeRootId, ["runtime.json"], 32 * 1024 ** 2);
      if (originalMarker.kind !== "found" || originalBroker.kind !== "found" || originalRuntime.kind !== "found") return refuse();
      const sourceBroker = brokerPrivateRegistry.parse(originalBroker.value), sourceRuntime = runtimeRegistry.parse(originalRuntime.value);
      if (canonicalDigest(brokerRegistryIdentity.parse(originalMarker.value)) !== canonicalDigest(imported.sourceBroker) ||
        canonicalDigest(brokerRegistryIdentity.strip().parse(sourceBroker)) !== canonicalDigest(imported.sourceBroker) ||
        sourceRuntime.installationId !== imported.installationId || sourceRuntime.policyDigest !== imported.sourceRuntimePolicyDigest) return refuse();
    } finally { await files.close(); }
    const binding = acceptedRestoreHistory.parse({ selector: broker.history, imported, importDigest: canonicalDigest(imported) });
    return { binding, observations: { broker: brokerState, runtime: runtimeState, selector: broker.history } };
  }

  const accepted = await recovery.acceptedRestore();
  if (!accepted || accepted.record.transfer.generation !== prepared.generation || accepted.record.transfer.manifestSha256 !== prepared.manifestSha256 ||
    accepted.record.transfer.installationId !== prepared.installationId) return refuse();
  const observed = await snapshot();
  const bound = await recovery.bindRestoredHistory({ key: accepted.key, binding: observed.binding }, async () => {
    const current = await snapshot();
    if (canonicalDigest(current) !== canonicalDigest(observed)) return refuse();
    return current.observations;
  });
  if (bound.history.kind !== "bound") return refuse();
  return { status: "bound", historyBound: true, generation: bound.transfer.generation, acceptanceKey: accepted.key };
}
