import { constants } from "node:fs";
import { open, realpath, mkdir, lstat, readdir, unlink, rmdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { checkoutDirectoryIdentity } from "./job-checkout-contract.ts";
import { checkoutStageJournal, checkoutStartJournal, checkoutImportJournal, checkoutOutcomeJournal, checkoutInputJournal, checkoutInputName } from "./job-runtime-checkout-contract.ts";
import type { RuntimeCheckoutAttempt } from "./job-runtime-contract.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import { brokerArtifactRead, brokerArtifactSelection } from "./job-broker-artifact-contract.ts";

const hold = () => new RuntimeRefused("runtime_recovery_required");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const at = (file: FileHandle, name: string) => `/proc/self/fd/${file.fd}/${name}`;
const identity = (info: { ino: bigint; birthtimeNs: bigint }) => checkoutDirectoryIdentity.parse({ inode: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() });
type Target = z.infer<typeof physicalStartTarget>;
type Tag = "stage" | "input" | "start" | "import" | "outcome";

/** Runtime-private immutable checkpoints. Large input bytes live under the
 * job's inherited project quota; they never consume the service journal disk. */
export class RuntimeCheckoutFiles {
  private readonly uid: number;
  private readonly directory: string;
  private readonly poolPath: string;
  private readonly gid: number;
  constructor(directory: string, poolPath: string, gid: number) {
    this.directory = directory; this.poolPath = poolPath; this.gid = gid;
    const uid = process.getuid?.(); if (uid === undefined || uid < 1000 || uid !== process.geteuid?.() || process.getgid?.() !== gid) throw hold(); this.uid = uid;
  }
  private async privateDirectory(path: string) {
    if (await realpath(path) !== path) throw hold();
    const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { const info = await file.stat(); if (info.uid !== this.uid || info.gid !== this.gid || (info.mode & 0o7777) !== 0o700) throw hold(); return file; }
    catch (error) { await file.close(); throw error; }
  }
  private async readRecord<T extends z.ZodType>(directory: FileHandle, target: Target, tag: Tag, schema: T): Promise<z.output<T> | null> {
    let file;
    try { file = await open(at(directory, `checkout-${target.attemptId}.${tag}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (missing(error)) return null; throw error; }
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.uid !== BigInt(this.uid) || before.gid !== BigInt(this.gid) || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o400n || before.size < 1n || before.size > 65536n) throw hold();
      const bytes = Buffer.alloc(Number(before.size) + 1); let count = 0;
      while (count < bytes.length) { const part = await file.read(bytes, count, bytes.length - count, null); if (!part.bytesRead) break; count += part.bytesRead; }
      const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count))), value = schema.parse(decoded);
      const storedTarget = z.object({ target: physicalStartTarget }).parse(value).target, after = await file.stat({ bigint: true });
      if (canonicalDigest(storedTarget) !== canonicalDigest(target) || count !== Number(before.size) || before.size !== after.size || after.nlink !== 1n ||
          before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || !bytes.subarray(0, count).equals(Buffer.from(canonical(value)))) throw hold();
      return value;
    } finally { await file.close(); }
  }
  private async record<T extends z.ZodType>(target: Target, tag: Tag, schema: T, value?: z.input<T>): Promise<z.output<T> | null> {
    const directory = await this.privateDirectory(this.directory);
    try {
      const retained = await this.readRecord(directory, target, tag, schema);
      if (value === undefined) return retained;
      const parsed = schema.parse(value);
      if (canonicalDigest(z.object({ target: physicalStartTarget }).parse(parsed).target) !== canonicalDigest(target)) throw hold();
      if (retained) { if (canonicalDigest(retained) !== canonicalDigest(parsed)) throw hold(); return retained; }
      const file = await open(at(directory, `checkout-${target.attemptId}.${tag}.json`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { const bytes = canonical(parsed); if (Buffer.byteLength(bytes) > 65536) throw hold(); await file.writeFile(bytes); await file.chmod(0o400); await file.sync(); }
      finally { await file.close(); }
      await directory.sync(); return parsed;
    } finally { await directory.close(); }
  }
  stage(target: Target, value?: z.input<typeof checkoutStageJournal>) { return this.record(target, "stage", checkoutStageJournal, value); }
  start(target: Target, value?: z.input<typeof checkoutStartJournal>) { return this.record(target, "start", checkoutStartJournal, value); }
  imported(target: Target, value?: z.input<typeof checkoutImportJournal>) { return this.record(target, "import", checkoutImportJournal, value); }
  outcome(target: Target, value?: z.input<typeof checkoutOutcomeJournal>) { return this.record(target, "outcome", checkoutOutcomeJournal, value); }
  inputs(target: Target) { return this.record(target, "input", checkoutInputJournal); }
  private async job(stage: z.infer<typeof checkoutStageJournal>) {
    if (stage.lease.root !== join(this.poolPath, stage.target.jobId)) throw hold();
    const root = await this.privateDirectory(stage.lease.root);
    try { const info = await root.stat({ bigint: true }); if (info.dev.toString() !== stage.stage.device || canonicalDigest(identity(info)) !== canonicalDigest(stage.stage.root)) throw hold(); return root; }
    catch (error) { await root.close(); throw error; }
  }
  async receive(attempt: RuntimeCheckoutAttempt, stage: z.infer<typeof checkoutStageJournal>, broker: Pick<JobBrokerClient, "readArtifact">, signal: AbortSignal) {
    const target = stage.target, name = checkoutInputName(attempt.attemptId);
    if (canonicalDigest(target) !== canonicalDigest(physicalStartTarget.strip().parse(attempt))) throw hold();
    const root = await this.job(stage);
    try {
      signal.throwIfAborted(); await mkdir(at(root, name), { mode: 0o700 });
      const directory = await open(at(root, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        for (const [artifact, fileName] of [["bundle", "repository.bundle"], ["source", "source.json"]] as const) {
          signal.throwIfAborted(); const read = brokerArtifactRead.parse({ ...attempt.prepared.source.read, artifact }), expected = brokerArtifactSelection(read);
          const file = await open(at(directory, fileName), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          let pending = Promise.resolve();
          const destination = new Writable({ highWaterMark: 65536, write(chunk: Buffer, _encoding, done) {
            pending = (async () => { for (let offset = 0; offset < chunk.length;) { signal.throwIfAborted(); const part = await file.write(chunk, offset, chunk.length - offset, null); if (!part.bytesWritten) throw hold(); offset += part.bytesWritten; } })();
            void pending.then(() => done(), error => done(error));
          } });
          try {
            const returned = await broker.readArtifact(read, destination, signal);
            if (canonicalDigest(returned) !== canonicalDigest(expected) || (await file.stat()).size !== expected.bytes) throw hold();
            signal.throwIfAborted(); await file.chmod(0o444); await file.sync();
          } finally { destination.destroy(); await pending.catch(() => {}); await file.close(); }
        }
        signal.throwIfAborted();
        const request = await open(at(directory, "request.json"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await request.writeFile(canonical(stage.request)); await request.chmod(0o444); await request.sync(); } finally { await request.close(); }
        await directory.chmod(0o555); await directory.sync(); await root.sync();
        const info = await directory.stat({ bigint: true });
        if (info.uid !== BigInt(this.uid) || info.gid !== BigInt(this.gid) || info.dev.toString() !== stage.stage.device) throw hold();
        signal.throwIfAborted(); await this.record(target, "input", checkoutInputJournal, { version: 1, target, directory: identity(info) });
      } finally { await directory.close(); }
    } finally { await root.close(); }
  }
  async removeInputs(target: Target, stage: z.infer<typeof checkoutStageJournal>) {
    const saved = await this.inputs(target); if (!saved) throw hold();
    const root = await this.job(stage), name = checkoutInputName(target.attemptId);
    try {
      let directory;
      try { directory = await open(at(root, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
      catch (error) { if (missing(error)) { await root.sync(); return; } throw error; }
      try {
        const info = await directory.stat({ bigint: true }); if (canonicalDigest(identity(info)) !== canonicalDigest(saved.directory) || info.uid !== BigInt(this.uid) || info.gid !== BigInt(this.gid) ||
            ![0o555n, 0o700n].includes(info.mode & 0o7777n)) throw hold();
        const entries = (await readdir(`/proc/self/fd/${directory.fd}`)).sort();
        if (entries.some(name => !["source.json", "repository.bundle", "request.json"].includes(name))) throw hold();
        for (const fileName of entries) { const info = await lstat(at(directory, fileName), { bigint: true }); if (!info.isFile() || info.uid !== BigInt(this.uid) || info.gid !== BigInt(this.gid) || info.nlink !== 1n || (info.mode & 0o7777n) !== 0o444n) throw hold(); }
        await directory.chmod(0o700); for (const fileName of entries) await unlink(at(directory, fileName)); await directory.sync();
      } finally { await directory.close(); }
      await rmdir(at(root, name)); await root.sync();
    } finally { await root.close(); }
  }
}
