import { constants, fstatSync, readFileSync } from "node:fs";
import { lstat, mkdir, open, readlink, realpath, rename, statfs, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerIntent, brokerRegistryIdentity, brokerTarget } from "./job-broker-contract.ts";
import { brokerArchiveAlias, brokerArchiveAliasMatchesReceipt, brokerColdReceipt, brokerHistoryPolicy, brokerPrivateRegistry } from "./job-broker-history-contract.ts";
import { pushReadPermissionTarget, pushReadbackPolicy } from "./job-publication-readback-contract.ts";

const configuration = brokerRegistryIdentity.extend({ directory: z.string().refine(value => isAbsolute(value) && value !== "/"),
  lockDescriptor: z.int().min(3).max(64) });
const uuid = z.uuid().overwrite(value => value.toLowerCase());
type Namespace = "receipts" | "operations" | "physical";
type Receipt = z.infer<typeof brokerColdReceipt>;
type JsonRead = { kind: "registry" } |
  { kind: "immutable"; parent: number; name: string; maximum: number; mode: 0o400 | 0o600 };
const absent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const exists = (error: unknown) => error instanceof Error && "code" in error && error.code === "EEXIST";
const path = (fd: number, name: string) => `/proc/self/fd/${fd}/${name}`;
const mount = (fd: number) => /^mnt_id:\s+(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
const same = (left: unknown, right: unknown) => canonicalDigest(left) === canonicalDigest(right);
const aliasesPerReceipt = 2 + pushReadbackPolicy.maximumProbes;
// Four full publications including temporary copies, new bucket directories,
// and a hot registry rewrite. No history or shared source is ever deleted.
export const brokerArchiveReserve = Object.freeze({ bytes: brokerHistoryPolicy.gcSlots * 2 *
  (brokerHistoryPolicy.coldReceiptBytes + aliasesPerReceipt * brokerHistoryPolicy.aliasBytes) + 3 * brokerHistoryPolicy.activeBytes,
  inodes: brokerHistoryPolicy.gcSlots * (3 * (1 + aliasesPerReceipt)) + 8 });
export class BrokerArchiveRefused extends Error {
  readonly code: "broker_recovery_required" | "broker_capacity";
  constructor(code: BrokerArchiveRefused["code"]) { super(code); this.name = "BrokerArchiveRefused"; this.code = code; }
}
const hold = (): never => { throw new BrokerArchiveRefused("broker_recovery_required"); };

/** Immutable physical facts under the actual Root singleton flock. Publication
 * derives its payload only from a durable private publishing slot. This class
 * does not grant SQL authority, remove resources, evict hot records or scan history. */
export class BrokerArchive {
  private static readonly writers = new Set<string>();
  private tail = Promise.resolve();
  private broken = false;
  private readonly config: z.infer<typeof configuration>;
  private constructor(config: z.infer<typeof configuration>) { this.config = config; }
  static async open(input: unknown) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
    const config = configuration.parse(input);
    const pin = fstatSync(config.lockDescriptor, { bigint: true }), writer = `${pin.dev}:${pin.ino}`;
    if (this.writers.has(writer)) return hold();
    this.writers.add(writer);
    try { const archive = new BrokerArchive(config); await archive.verify(); return archive; }
    catch { this.writers.delete(writer); return hold(); }
  }
  private async verify() {
    if (this.broken || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
    const fd = this.config.lockDescriptor, pinned = fstatSync(fd, { bigint: true });
    const named = await lstat(this.config.directory, { bigint: true });
    const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"));
    if (!pinned.isDirectory() || pinned.uid !== 0n || pinned.gid !== 0n || (pinned.mode & 0o7777n) !== 0o700n ||
        !named.isDirectory() || named.dev !== pinned.dev || named.ino !== pinned.ino || !mount(fd) ||
        await realpath(this.config.directory) !== this.config.directory || await readlink(`/proc/self/fd/${fd}`) !== this.config.directory ||
        !lock || Number(lock[1]) !== process.pid || BigInt(lock[2]) !== pinned.ino) return hold();
    const marker = brokerRegistryIdentity.parse(await this.readJson({ kind: "immutable", parent: fd,
      name: "broker-instance.json", maximum: brokerHistoryPolicy.aliasBytes, mode: 0o600 }));
    if (!same(marker, brokerRegistryIdentity.strip().parse(this.config))) return hold();
  }
  private serial<T>(run: () => Promise<T>) {
    const next = this.tail.then(async () => {
      try { await this.verify(); return await run(); }
      catch (error) {
        if (error instanceof BrokerArchiveRefused && error.code === "broker_capacity") throw error;
        this.broken = true; return hold();
      }
    });
    this.tail = next.then(() => {}, () => {}); return next;
  }
  private async readJson(input: JsonRead): Promise<unknown> {
    const atomicRegistry = input.kind === "registry", parent = input.kind === "registry" ? this.config.lockDescriptor : input.parent;
    const { name, maximum, mode } = input.kind === "registry" ?
      { name: "broker.json", maximum: brokerHistoryPolicy.activeBytes, mode: 0o600 } : input;
    const file = await open(path(parent, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.uid !== 0n || before.gid !== 0n ||
          !(before.nlink === 1n || atomicRegistry && before.nlink === 0n) || before.dev !== fstatSync(parent, { bigint: true }).dev ||
          (before.mode & 0o7777n) !== BigInt(mode) || before.size < 1n || before.size > BigInt(maximum) || !mount(file.fd) || mount(file.fd) !== mount(parent)) return hold();
      const chunks: Buffer[] = []; let total = 0;
      for (;;) {
        const buffer = Buffer.alloc(65536), result = await file.read(buffer, 0, buffer.length, null); if (!result.bytesRead) break;
        total += result.bytesRead; if (total > maximum) return hold(); chunks.push(buffer.subarray(0, result.bytesRead));
      }
      const after = await file.stat({ bigint: true }), named = atomicRegistry ? null : await lstat(path(parent, name), { bigint: true });
      // BrokerState only replaces broker.json by rename. Its old pinned inode
      // remains a committed snapshot after unlink; its bytes cannot change.
      // Marker/receipt/alias files retain strict name, link and ctime checks.
      const unlinked = atomicRegistry && before.nlink === 1n && after.nlink === 0n;
      if (total !== Number(before.size) || named && (named.dev !== before.dev || named.ino !== before.ino) ||
          before.dev !== after.dev || before.ino !== after.ino || before.uid !== after.uid || before.gid !== after.gid || before.mode !== after.mode ||
          before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
          !unlinked && (before.nlink !== after.nlink || before.ctimeNs !== after.ctimeNs)) return hold();
      return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    } finally { await file.close(); }
  }
  private async directory(parent: number, name: string, create: boolean) {
    if (create) {
      try { await mkdir(path(parent, name), { mode: 0o700 }); } catch (error) { if (!exists(error)) throw error; }
    }
    const file = await open(path(parent, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const pinned = await file.stat({ bigint: true }), named = await lstat(path(parent, name), { bigint: true });
      if (!pinned.isDirectory() || pinned.uid !== 0n || pinned.gid !== 0n || (pinned.mode & 0o7777n) !== 0o700n ||
          pinned.dev !== fstatSync(parent, { bigint: true }).dev || named.dev !== pinned.dev || named.ino !== pinned.ino ||
          !mount(file.fd) || mount(file.fd) !== mount(parent)) return hold();
      if (create) {
        await file.sync();
        const ancestor = await open(`/proc/self/fd/${parent}`, constants.O_RDONLY | constants.O_DIRECTORY);
        try { await ancestor.sync(); } finally { await ancestor.close(); }
      }
      return file;
    } catch (error) { await file.close(); throw error; }
  }
  private async bucket<T>(namespace: Namespace, id: string, create: boolean, run: (directory: FileHandle) => Promise<T>) {
    const handles: FileHandle[] = [];
    try {
      let parent = this.config.lockDescriptor;
      for (const name of ["history", namespace, id.slice(0, 2)]) {
        const directory = await this.directory(parent, name, create); handles.push(directory); parent = directory.fd;
      }
      const last = handles.at(-1); if (!last) return hold(); return await run(last);
    } finally {
      const results = await Promise.allSettled(handles.reverse().map(file => file.close()));
      if (results.some(result => result.status === "rejected")) return hold();
    }
  }
  private async read(namespace: Namespace, id: string, maximum: number): Promise<{ kind: "found"; value: unknown } | { kind: "absent" }> {
    try { return { kind: "found", value: await this.bucket(namespace, id, false,
      directory => this.readJson({ kind: "immutable", parent: directory.fd, name: `${id}.json`, maximum, mode: 0o400 })) }; }
    catch (error) { if (absent(error)) return { kind: "absent" }; throw error; }
  }
  private async lookup(namespace: "operations" | "physical", id: string) {
    const found = await this.read(namespace, id, brokerHistoryPolicy.aliasBytes); if (found.kind === "absent") return null;
    const alias = brokerArchiveAlias.parse(found.value), key = alias.member.kind === "original" ?
      (namespace === "operations" ? alias.original.operationId : alias.original.attemptId) : alias.member.target.probeId;
    if (uuid.parse(key) !== id || namespace === "operations" && alias.member.kind !== "original" ||
        !same(alias.identity, brokerRegistryIdentity.strip().parse(this.config))) return hold();
    const value = await this.read("receipts", uuid.parse(alias.original.operationId), brokerHistoryPolicy.coldReceiptBytes);
    if (value.kind === "absent") return hold();
    const receipt = brokerColdReceipt.parse(value.value); if (!brokerArchiveAliasMatchesReceipt(alias, receipt)) return hold();
    return { alias, receipt };
  }
  lookupOperation(input: unknown) { const id = uuid.parse(input); return this.serial(() => this.lookup("operations", id)); }
  lookupPhysical(input: unknown) { const id = uuid.parse(input); return this.serial(() => this.lookup("physical", id)); }
  private async publishing(target: z.infer<typeof brokerTarget>) {
    const saved = brokerPrivateRegistry.parse(await this.readJson({ kind: "registry" }));
    if (!same(brokerRegistryIdentity.strip().parse(saved), brokerRegistryIdentity.strip().parse(this.config))) return hold();
    const slot = saved.retiring.find(value => same(value.target, target)), attempt = saved.attempts.find(value => same(brokerTarget.strip().parse(value), target));
    if (!slot || slot.phase.kind !== "publishing" || !attempt) return hold();
    const body = { version: attempt.phase.kind==="uncertain" ? 2 : 1, identity: brokerRegistryIdentity.strip().parse(saved), attempt,
      certificate: slot.phase.certificate, neverLaunched: slot.phase.neverLaunched };
    const receipt = brokerColdReceipt.parse({ ...body, evidenceDigest: canonicalDigest(body) });
    if (canonicalDigest(receipt) !== slot.phase.archiveDigest) return hold(); return receipt;
  }
  private async discardTemporary(directory: FileHandle, name: string, maximum: number) {
    try { await lstat(path(directory.fd, name)); } catch (error) { if (absent(error)) return; throw error; }
    const file = await open(path(directory.fd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let inode: bigint, device: bigint;
    try {
      const info = await file.stat({ bigint: true }); inode = info.ino; device = info.dev;
      if (!info.isFile() || info.uid !== 0n || info.gid !== 0n || info.nlink !== 1n || info.size > BigInt(maximum) ||
          ![0o400n, 0o600n].includes(info.mode & 0o7777n) || info.dev !== fstatSync(directory.fd, { bigint: true }).dev ||
          !mount(file.fd) || mount(file.fd) !== mount(directory.fd)) return hold();
    } finally { await file.close(); }
    const named = await lstat(path(directory.fd, name), { bigint: true }); if (named.ino !== inode || named.dev !== device) return hold();
    await unlink(path(directory.fd, name)); await directory.sync();
  }
  private async install(namespace: Namespace, id: string, value: Receipt | z.infer<typeof brokerArchiveAlias>, maximum: number) {
    const bytes = JSON.stringify(value); if (Buffer.byteLength(bytes) > maximum) return hold();
    await this.bucket(namespace, id, true, async directory => {
      const final = `${id}.json`, temporary = `.${id}.next`;
      let prior: unknown;
      try { prior = await this.readJson({ kind: "immutable", parent: directory.fd, name: final, maximum, mode: 0o400 }); }
      catch (error) { if (!absent(error)) throw error; }
      if (prior !== undefined && !same(prior, value)) return hold();
      // Only called for a target still protected by its exact durable publishing
      // intent. A conflicting final is never replaced, even if a temp survives.
      await this.discardTemporary(directory, temporary, maximum);
      if (prior !== undefined) { await directory.sync(); return; }
      const file = await open(path(directory.fd, temporary), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(bytes); await file.chmod(0o400); await file.sync(); } finally { await file.close(); }
      // One serialized writer, actual singleton flock and protected ancestors:
      // no other publisher can create the final between the check and rename.
      await rename(path(directory.fd, temporary), path(directory.fd, final)); await directory.sync();
    });
  }
  publish(input: unknown) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      const receipt = await this.publishing(target), free = await statfs(`/proc/self/fd/${this.config.lockDescriptor}`, { bigint: true });
      if (free.bavail * free.bsize < BigInt(brokerArchiveReserve.bytes) || free.ffree < BigInt(brokerArchiveReserve.inodes)) throw new BrokerArchiveRefused("broker_capacity");
      const original = brokerTarget.strip().parse(receipt.attempt), base = { version: 1, identity: receipt.identity, original, archiveDigest: canonicalDigest(receipt) };
      const alias = brokerArchiveAlias.parse({ ...base, member: { kind: "original", intentDigest: canonicalDigest(brokerIntent.strip().parse(receipt.attempt)) } });
      await this.install("receipts", uuid.parse(original.operationId), receipt, brokerHistoryPolicy.coldReceiptBytes);
      await this.install("operations", uuid.parse(original.operationId), alias, brokerHistoryPolicy.aliasBytes);
      await this.install("physical", uuid.parse(original.attemptId), alias, brokerHistoryPolicy.aliasBytes);
      for (const probe of receipt.attempt.reads ?? []) {
        const member = { kind: "read", target: pushReadPermissionTarget(probe.permission) };
        await this.install("physical", uuid.parse(probe.permission.probeId), brokerArchiveAlias.parse({ ...base, member }), brokerHistoryPolicy.aliasBytes);
      }
      // Detect any unexpected hot-state change before the owner may evict it.
      if (!same(await this.publishing(target), receipt)) return hold(); return receipt;
    });
  }
}
