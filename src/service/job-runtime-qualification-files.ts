import { constants } from "node:fs";
import { open, mkdir, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { workspaceLease } from "./job-workspace-contract.ts";
import { candidateManifest } from "./job-candidate-contract.ts";
import { candidateMaterializationReceipt, materializeCandidate, verifyMaterializedCandidate } from "./job-candidate-materialization.ts";
import { qualificationWorkerInput, qualificationWorkerPermit } from "./job-qualification-worker-contract.ts";
import { qualificationReport } from "./job-qualification-report.ts";
import type { RuntimeQualificationRunAttempt } from "./job-runtime-qualification-contract.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";

const hold = () => new RuntimeRefused("runtime_recovery_required");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const at = (directory: FileHandle, name: string) => `/proc/self/fd/${directory.fd}/${name}`;
const number = z.string().regex(/^[1-9][0-9]{0,19}$/);
const directoryIdentity = z.strictObject({ device: number, inode: number, birthtimeNs: number });
const identity = (info: { dev: bigint; ino: bigint; birthtimeNs: bigint }) => directoryIdentity.parse({ device: String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs) });
const targetSchema = physicalStartTarget.extend({ backend: z.literal("runtime") });
type Target = z.infer<typeof targetSchema>;
const layout = z.strictObject({ version: z.literal(1), target: targetSchema, lease: workspaceLease,
  job: directoryIdentity, attempt: directoryIdentity, source: directoryIdentity, outputs: directoryIdentity, input: directoryIdentity })
  .refine(value => value.lease.jobId === value.target.jobId && [value.job, value.attempt, value.source, value.outputs, value.input].every(part => part.device === value.lease.device));
const materialized = z.strictObject({ version: z.literal(1), target: targetSchema, receipt: candidateMaterializationReceipt });
const retainedManifest = z.strictObject({ version: z.literal(1), target: targetSchema, manifest: candidateManifest });
export const qualificationDirectoryName = (attemptId: string) => ".crew-qualification-" + z.uuid().parse(attemptId);

/** All source and output bytes inherit the allocated job's quota. Checkpoints
 * are exclusive, immutable files; an observer never repairs missing inputs. */
export class RuntimeQualificationFiles {
  private readonly uid: number;
  private readonly directory: string;
  private readonly poolPath: string;
  private readonly gid: number;
  constructor(directory: string, poolPath: string, gid: number) {
    this.directory = directory; this.poolPath = poolPath; this.gid = gid;
    const uid = process.getuid?.();
    if (uid === undefined || uid < 1000 || uid !== process.geteuid?.() || process.getgid?.() !== gid) throw hold(); this.uid = uid;
  }
  private async directoryAt(path: string, mode: number, expected?: z.infer<typeof directoryIdentity>) {
    if (await realpath(path) !== path) throw hold();
    const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = await directory.stat({ bigint: true });
      if (info.uid !== BigInt(this.uid) || info.gid !== BigInt(this.gid) || (info.mode & 0o7777n) !== BigInt(mode) ||
          expected && canonicalDigest(identity(info)) !== canonicalDigest(expected)) throw hold();
      return directory;
    } catch (error) { await directory.close(); throw error; }
  }
  private async record<T extends z.ZodType>(directory: FileHandle, name: string, target: Target, schema: T, maximum: number, value?: z.input<T>): Promise<z.output<T> | null> {
    let file;
    try { file = await open(at(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (!missing(error)) throw error; }
    let retained: z.output<T> | null = null;
    if (file) {
      try {
        const before = await file.stat({ bigint: true });
        if (!before.isFile() || before.uid !== BigInt(this.uid) || before.gid !== BigInt(this.gid) || before.nlink !== 1n ||
            (before.mode & 0o7777n) !== 0o400n || before.size < 1n || before.size > BigInt(maximum)) throw hold();
        const bytes = Buffer.alloc(Number(before.size) + 1); let count = 0;
        while (count < bytes.length) { const part = await file.read(bytes, count, bytes.length - count, null); if (!part.bytesRead) break; count += part.bytesRead; }
        retained = schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count))));
        const after = await file.stat({ bigint: true });
        if (count !== Number(before.size) || before.size !== after.size || after.nlink !== 1n || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs ||
            !bytes.subarray(0, count).equals(Buffer.from(canonical(retained))) ||
            canonicalDigest(z.object({ target: targetSchema }).parse(retained).target) !== canonicalDigest(target)) throw hold();
      } finally { await file.close(); }
    }
    if (value === undefined) return retained;
    const parsed = schema.parse(value), bytes = canonical(parsed);
    if (Buffer.byteLength(bytes) > maximum || canonicalDigest(z.object({ target: targetSchema }).parse(parsed).target) !== canonicalDigest(target)) throw hold();
    if (retained) { if (canonicalDigest(retained) !== canonicalDigest(parsed)) throw hold(); return retained; }
    const writer = await open(at(directory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await writer.writeFile(bytes); await writer.chmod(0o400); await writer.sync(); } finally { await writer.close(); }
    await directory.sync(); return parsed;
  }
  private async checkpoint<T extends z.ZodType>(target: Target, tag: string, schema: T, value?: z.input<T>) {
    const directory = await this.directoryAt(this.directory, 0o700);
    try { return await this.record(directory, `qualification-${target.attemptId}.${tag}.json`, target, schema, 65536, value); }
    finally { await directory.close(); }
  }
  start(target: Target, value?: z.input<typeof qualificationWorkerPermit>) { return this.checkpoint(target, "start", qualificationWorkerPermit, value); }
  report(target: Target, value?: z.input<typeof qualificationReport>) { return this.checkpoint(target, "report", qualificationReport, value); }
  async prepare(target: Target, input: unknown) {
    const lease = workspaceLease.parse(input);
    if (lease.jobId !== target.jobId || lease.root !== join(this.poolPath, target.jobId)) throw hold();
    const job = await this.directoryAt(lease.root, 0o700);
    try {
      if ((await job.stat({ bigint: true })).dev.toString() !== lease.device) throw hold();
      const name = qualificationDirectoryName(target.attemptId); await mkdir(at(job, name), { mode: 0o700 });
      const attempt = await this.directoryAt(join(lease.root, name), 0o700);
      try {
        const facts = { version: 1, target, lease, job: identity(await job.stat({ bigint: true })), attempt: identity(await attempt.stat({ bigint: true })) };
        const children = new Map<string, z.infer<typeof directoryIdentity>>();
        for (const [name, mode] of [["source", 0o700], ["outputs", 0o777], ["input", 0o700]] as const) {
          await mkdir(at(attempt, name), { mode });
          const child = await open(at(attempt, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try {
            await child.chmod(mode);
            if (name === "outputs") for (const output of ["home", "cache"]) {
              await mkdir(at(child, output), { mode: 0o777 });
              const directory = await open(at(child, output), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
              try { await directory.chmod(0o777); await directory.sync(); } finally { await directory.close(); }
            }
            await child.sync(); children.set(name, identity(await child.stat({ bigint: true })));
          } finally { await child.close(); }
        }
        await attempt.sync(); await job.sync();
        await this.checkpoint(target, "layout", layout, layout.parse({ ...facts, source: children.get("source"), outputs: children.get("outputs"), input: children.get("input") }));
      } finally { await attempt.close(); }
    } finally { await job.close(); }
  }
  async inspect(target: Target) {
    const saved = await this.checkpoint(target, "layout", layout);
    if (!saved || saved.lease.root !== join(this.poolPath, target.jobId)) throw hold();
    const job = await this.directoryAt(saved.lease.root, 0o700, saved.job);
    try {
      const path = join(saved.lease.root, qualificationDirectoryName(target.attemptId)), directory = await this.directoryAt(path, 0o700, saved.attempt);
      try { return { saved, path }; } finally { await directory.close(); }
    } finally { await job.close(); }
  }
  async receive(attempt: RuntimeQualificationRunAttempt, broker: Pick<JobBrokerClient, "withCandidate">, signal: AbortSignal) {
    const target = targetSchema.strip().parse(attempt), { saved, path } = await this.inspect(target);
    const received = await broker.withCandidate(attempt.prepared.source.read, signal, async source => ({ manifest: source.manifest,
      receipt: await materializeCandidate({ receipt: attempt.prepared.source.read.candidate, configuration: { directory: join(path, "source"), device: saved.lease.device }, signal, source }) }));
    signal.throwIfAborted();
    const directory = await this.directoryAt(path, 0o700, saved.attempt);
    try {
      await this.record(directory, "manifest.json", target, retainedManifest, 32 * 1024 ** 2, { version: 1, target, manifest: received.manifest });
      await this.record(directory, "materialized.json", target, materialized, 65536, { version: 1, target, receipt: received.receipt });
      const inputs = await this.directoryAt(join(path, "input"), 0o700, saved.input);
      try {
        const file = await open(at(inputs, "input.json"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { const { version: _version, toolKind: _toolKind, containerName: _name, phase: _phase, ...dispatch } = attempt;
          const bytes = canonical(qualificationWorkerInput.parse({ ...dispatch, version: 1, kind: "qualify_candidate" }));
          if (Buffer.byteLength(bytes) > 600000) throw hold(); await file.writeFile(bytes); await file.chmod(0o444); await file.sync(); } finally { await file.close(); }
        await inputs.sync();
      } finally { await inputs.close(); }
    } finally { await directory.close(); }
    return received.receipt;
  }
  async permit(target: Target, value: z.input<typeof qualificationWorkerPermit>) {
    const checked = qualificationWorkerPermit.parse(value);
    if (canonicalDigest(checked.target) !== canonicalDigest(target)) throw hold();
    await this.start(target, checked);
    const { saved, path } = await this.inspect(target), inputs = await this.directoryAt(join(path, "input"), 0o700, saved.input);
    try {
      const file = await open(at(inputs, "start.json"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(canonical(checked)); await file.chmod(0o444); await file.sync(); } finally { await file.close(); }
      await inputs.chmod(0o555); await inputs.sync();
    } finally { await inputs.close(); }
  }
  async originalSource(target: Target) {
    const { saved, path } = await this.inspect(target), directory = await this.directoryAt(path, 0o700, saved.attempt);
    try {
      const manifest = await this.record(directory, "manifest.json", target, retainedManifest, 32 * 1024 ** 2), receipt = await this.record(directory, "materialized.json", target, materialized, 65536);
      if (!manifest || !receipt || canonicalDigest(receipt.receipt.root) !== canonicalDigest({ ...saved.source, uid: this.uid })) throw hold();
      return { receipt: receipt.receipt, manifest: manifest.manifest, configuration: { directory: join(path, "source"), device: saved.lease.device } };
    } finally { await directory.close(); }
  }
  async source(target: Target, signal: AbortSignal) { return verifyMaterializedCandidate({ ...await this.originalSource(target), signal }); }
  async mounts(target: Target, permitted: boolean) {
    const { saved, path } = await this.inspect(target);
    for (const [name, mode] of [["source", 0o555], ["outputs", 0o777], ["input", permitted ? 0o555 : 0o700]] as const) {
      const child = await this.directoryAt(join(path, name), mode, saved[name]); await child.close();
    }
    return { source: join(path, "source"), outputs: join(path, "outputs"), input: join(path, "input"), evidenceDigest: canonicalDigest(saved) };
  }
}
