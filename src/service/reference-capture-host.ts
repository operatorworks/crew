import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { backupPayload } from "./backup-contract.ts";

const absolute = z.string().startsWith("/").max(4096).refine(value => !value.includes("\0"));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const account = z.string().regex(/^[a-z_][a-z0-9_-]{0,63}$/);
const unit = z.string().regex(/^[A-Za-z0-9@_.-]{1,200}\.service$/);
const identifier = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const database = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const bytes = z.int().positive().max(1024 ** 4);

/** Private operator configuration. Credentials remain in their existing files;
 * this record names paths and nonsecret version/storage limits only. */
export const referenceCaptureConfiguration = z.strictObject({
  version: z.literal(1), installationId: z.uuid(), codingConfiguration: absolute,
  workspacePlan: absolute, uploadConfiguration: absolute, imageReference: z.string().min(1).max(256).regex(/^[\x20-\x7e]+$/),
  postgres: z.strictObject({ socketDirectory: absolute, port: z.int().min(1).max(65535), binaryDirectory: absolute,
    systemIdentifier: z.string().regex(/^[1-9][0-9]{0,19}$/), application: database, persistence: database, visibility: database }),
  temporal: z.strictObject({ address: z.string().regex(/^(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/)
    .refine(value => Number(value.slice(value.lastIndexOf(":") + 1)) <= 65535) }),
  stateRoots: z.array(z.strictObject({ id: identifier, path: absolute, account })).max(1024),
  additionalConsumers: z.array(z.strictObject({ unit, account })).max(128),
  publicRoots: z.array(absolute).max(1024), publicFiles: z.array(absolute).max(1024),
  limits: z.strictObject({ applicationBytes: bytes, temporalBytes: bytes, nativeBytes: bytes,
    configurationBytes: bytes, stateBytes: bytes, stateFiles: z.int().positive().max(1000000) }),
  reserveBytes: bytes,
  encryption: z.strictObject({ recipient: absolute, signingKey: absolute, verificationKey: absolute }),
}).refine(value => new Set([value.postgres.application, value.postgres.persistence, value.postgres.visibility]).size === 3 &&
  new Set(value.stateRoots.map(root => root.id)).size === value.stateRoots.length &&
  new Set(value.additionalConsumers.map(consumer => consumer.unit)).size === value.additionalConsumers.length);
export type ReferenceCaptureConfiguration = z.infer<typeof referenceCaptureConfiguration>;

const unitBaseline = z.strictObject({ unit, account, uid: z.int().nonnegative(), active: z.boolean(),
  mainPid: z.int().nonnegative(), controlGroup: z.string().max(4096),
  files: z.array(z.strictObject({ path: absolute, sha256: digest })).min(1).max(128),
  role: z.enum(["application", "backend", "temporal", "maintenance", "execution", "storage", "additional"]) });
export const referenceHostDescription = z.strictObject({ version: z.literal(1), installationId: z.uuid(),
  machineId: z.string().regex(/^[a-f0-9]{32}$/), bootId: z.uuid(), configurationSha256: digest,
  inventorySha256: digest, deploymentSha256: digest, workspacePlanSha256: digest,
  baseline: z.array(unitBaseline).min(1).max(1024), accounts: z.record(account, z.int().nonnegative()),
  workspace: z.strictObject({ path: absolute, uuid: z.uuid(), bytes,
    loopDevice: z.string().regex(/^\/dev\/loop(?:0|[1-9][0-9]{0,3})$/) }) });
export type ReferenceHostDescription = z.infer<typeof referenceHostDescription>;
const lockReceipt = z.strictObject({ pid: z.int().positive(), device: z.string().regex(/^[0-9]+$/), inode: z.string().regex(/^[0-9]+$/) });
const helper = fileURLToPath(new URL("../../deploy/vm/capture-host.py", import.meta.url));
export const referenceCaptureDirectory = "/var/lib/crew/backup-capture";

export async function protectedRootPath(path: string, directory = false) {
  if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || await realpath(path) !== path)
    throw new Error("Reference capture requires real Root-owned paths");
  for (let current = path; ; current = dirname(current)) {
    const metadata = await lstat(current);
    if (metadata.uid !== 0 || (metadata.mode & 0o022) || metadata.isSymbolicLink() ||
      (current === path && !directory ? !metadata.isFile() || metadata.nlink !== 1 : !metadata.isDirectory()))
      throw new Error("Reference capture path is unprotected");
    if (current === "/") break;
  }
}

export async function readReferencePrivateJson(path: string, maxBytes = 1024 * 1024): Promise<unknown> {
  await protectedRootPath(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.uid !== 0 || metadata.nlink !== 1 || (metadata.mode & 0o7777) !== 0o600 || metadata.size > maxBytes)
      throw new Error("Private reference record is invalid");
    const buffer = Buffer.alloc(maxBytes + 1), { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw new Error("Private reference record exceeds its limit");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead)));
  } finally { await file.close(); }
}

async function hostCommand(arguments_: string[], descriptors: number[] = [], timeoutMs: number | null = 30000) {
  await protectedRootPath(helper);
  return new Promise<{ code: number | null; pid: number | undefined; stdout: string }>((resolve, reject) => {
    const child = spawn("/usr/bin/python3", [helper, ...arguments_], {
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
      stdio: ["ignore", "pipe", "pipe", ...descriptors],
    });
    let size = 0, stdout = "";
    const output = child.stdout, errors = child.stderr;
    const timer = timeoutMs === null ? undefined : setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (size > 1024 * 1024 || !output || !errors) reject(new Error("Private host response is invalid"));
      else resolve({ code, pid: child.pid, stdout });
    });
    if (!output || !errors) { child.kill("SIGKILL"); return; }
    output.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) child.kill("SIGKILL"); else stdout += chunk.toString("utf8");
    });
    errors.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 1024 * 1024) child.kill("SIGKILL"); });
  });
}

/** The inherited FD shares one Linux open file description. The helper can
 * exit while this parent retains the kernel lock; there is no stale-file TTL. */
type HostAction = "inhibit" | "uninhibit" | "prepare-backends" | "stop" | "stop-applications" | "drain" | "closed" | "start";
const snapshotAssets = z.array(z.strictObject({ kind: z.enum(["application-postgres", "temporal-persistence", "native-volumes", "configuration"]),
  file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/) })).length(4);
export type ReferenceCaptureHost = {
  preflight(configurationFile: string): Promise<{ ready: true }>;
  action(action: HostAction, runFile: string): ReturnType<typeof referenceHostAction>;
  capture(runFile: string, directory: string): Promise<z.infer<typeof snapshotAssets>>;
  pack(runFile: string, directory: string, outbox: string): Promise<{ backupId: string }>;
  authenticate(runFile: string, directory: string): Promise<z.infer<typeof backupPayload>>;
  prune(runFile: string): Promise<{ retired: number; retained: number; busy: boolean }>;
};
export async function withReferenceCaptureLock<T>(run: (host: ReferenceCaptureHost) => Promise<T>) {
  await protectedRootPath(referenceCaptureDirectory, true);
  const file = await open(referenceCaptureDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat({ bigint: true });
    if ((metadata.mode & 0o7777n) !== 0o700n) throw new Error("Reference capture directory must be private");
    const result = await hostCommand(["lock", "--parent", String(process.pid)], [file.fd]);
    if (result.code === 73) throw new Error("Another reference capture owns the installation");
    if (result.code !== 0) throw new Error("Reference capture lock refused");
    const receipt = lockReceipt.parse(JSON.parse(result.stdout));
    const descriptor = await readFile(`/proc/self/fdinfo/${file.fd}`, "utf8");
    const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/m.exec(descriptor);
    if (receipt.pid !== result.pid || receipt.device !== metadata.dev.toString() || receipt.inode !== metadata.ino.toString() ||
      !lock || Number(lock[1]) !== receipt.pid || lock[2] !== metadata.ino.toString())
      throw new Error("Reference capture lock evidence differs");
    const invoke = async (arguments_: string[]) => {
      const response = await hostCommand(arguments_, [file.fd], null);
      if (response.code !== 0) throw new Error("Reference artifact operation failed");
      const value: unknown = JSON.parse(response.stdout); return value;
    };
    return await run({
      preflight: async configurationFile => z.strictObject({ ready: z.literal(true) })
        .parse(await invoke(["preflight", "--configuration", configurationFile])),
      action: (action, runFile) => referenceHostAction(action, runFile, file.fd),
      capture: async (runFile, directory) => snapshotAssets.parse(await invoke(["capture", "--run", runFile, "--directory", directory])),
      pack: async (runFile, directory, outbox) => z.strictObject({ backupId: z.uuid() }).parse(await invoke(["pack", "--run", runFile, "--directory", directory, "--outbox", outbox])),
      authenticate: async (runFile, directory) => backupPayload.parse(await invoke(["authenticate", "--run", runFile, "--directory", directory])),
      prune: async runFile => z.strictObject({ retired: z.int().nonnegative(), retained: z.int().min(0).max(2), busy: z.boolean() })
        .parse(await invoke(["prune", "--run", runFile])),
    });
  } finally { await file.close(); }
}

export async function describeReferenceHost(configurationFile: string) {
  const result = await hostCommand(["describe", "--configuration", configurationFile]);
  if (result.code !== 0) throw new Error("Reference host preflight refused");
  return referenceHostDescription.parse(JSON.parse(result.stdout));
}

/** Internal host operations. The coordinator separately verifies the exact SQL
 * hold, source/fence ownership and immutable run before every lifecycle action. */
async function referenceHostAction(action: HostAction, runFile: string, descriptor: number) {
  const result = await hostCommand([action, "--run", runFile], [descriptor], action === "drain" ? null : 15 * 60_000);
  if (result.code !== 0) throw new Error("Reference source lifecycle operation refused");
  const value: unknown = JSON.parse(result.stdout);
  switch (action) {
    case "inhibit": return z.strictObject({ inhibited: z.literal(true) }).parse(value);
    case "uninhibit": return z.strictObject({ inhibited: z.literal(false) }).parse(value);
    case "prepare-backends": return z.strictObject({ backendsStarted: z.literal(true) }).parse(value);
    case "stop": case "stop-applications": return z.strictObject({ servicesStopped: z.literal(true) }).parse(value);
    case "drain": return z.strictObject({ drainUnitExited: z.literal(true) }).parse(value);
    case "closed": return z.strictObject({ closed: z.literal(true), bootId: z.uuid() }).parse(value);
    case "start": return z.strictObject({ baselineStarted: z.literal(true) }).parse(value);
  }
}
