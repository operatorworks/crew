import { constants } from "node:fs";
import { lstat, open, readFile, realpath, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { restoredAuthorityImport } from "./job-authority-import-contract.ts";
import { restoredHistorySelector } from "./job-restored-history-contract.ts";
import { recoveryManifest } from "./recovery.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/), integer = z.int().nonnegative();
const owner = z.int().min(0).max(4294967294);
const rootRecord = z.strictObject({ id: z.string(), path: z.string(), uid: owner, gid: owner, archive: z.string() });
const metadata = { path: z.string().min(1).max(4096), uid: owner, gid: owner, mode: z.int().min(0).max(0o7777),
  mtimeNs: z.string().regex(/^-?[0-9]{1,30}$/) };
const stateEntry = z.discriminatedUnion("kind", [
  z.strictObject({ ...metadata, kind: z.literal("file"), bytes: integer, sha256: digest }),
  z.strictObject({ ...metadata, kind: z.literal("directory") }),
  z.strictObject({ ...metadata, kind: z.literal("symlink"), target: z.string() }),
  z.strictObject({ ...metadata, kind: z.literal("hardlink"), target: z.string() }),
]);
const publication = z.record(z.string(), z.strictObject({ destination: z.string(), device: integer, inode: integer, uid: owner, gid: owner,
  baseline: z.record(z.string(), z.strictObject({ device: integer, inode: integer })).nullable() }));
const stateReceipt = z.strictObject({ version: z.literal(1), manifestSha256: digest, roots: z.array(rootRecord).max(1024),
  entries: z.array(stateEntry).max(1000000) });
const requestRecord = z.object({ version: z.literal(1), operationId: z.uuid(), manifestSha256: digest,
  historyRoots: z.array(z.string()).max(1024) });
const preparedRecord = z.object({ version: z.literal(1), operationId: z.uuid(), installationId: z.uuid(), generation: z.uuid(),
  manifestSha256: digest, rawDirectory: z.string(), state: publication });
const refuse = (): never => { throw new Error("restored_history_required"); };
const absent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const path = (parent: FileHandle, name: string) => `/proc/self/fd/${parent.fd}/${name}`;
const mount = async (file: FileHandle) => {
  const value = /^mnt_id:\s+(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${file.fd}`, "utf8"));
  return value?.[1] ?? refuse();
};
type Entry = z.infer<typeof stateEntry>;
type Root = { file: FileHandle; record: z.infer<typeof rootRecord> };

/** Coordinator-retained source state. Only read descriptors are opened. The
 * Root-private operation ancestry isolates original service-owned files. */
export class RestoredHistoryFiles {
  private readonly handles: FileHandle[] = [];
  private readonly entries = new Map<string, Entry>();
  private readonly roots = new Map<string, Root>();
  private constructor() {}
  static async open(input: { selector: z.infer<typeof restoredHistorySelector>; restoration: z.infer<typeof restoredAuthorityImport> }) {
    const reader = new RestoredHistoryFiles();
    try { await reader.initialize(input); return reader; }
    catch { await reader.close(); return refuse(); }
  }
  async close() { for (const file of this.handles.splice(0).reverse()) await file.close(); }
  private async directory(parent: FileHandle, name: string, uid: number, gid: number, mode: number, entry?: Entry) {
    const file = await open(path(parent, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NOATIME);
    this.handles.push(file);
    const info = await file.stat({ bigint: true }), prior = await parent.stat({ bigint: true });
    if (!info.isDirectory() || info.uid !== BigInt(uid) || info.gid !== BigInt(gid) || (info.mode & 0o7777n) !== BigInt(mode) ||
        info.dev !== prior.dev || await mount(file) !== await mount(parent) || entry && info.mtimeNs !== BigInt(entry.mtimeNs)) return refuse();
    return file;
  }
  private async bytes(parent: FileHandle, name: string, maximum: number, uid = 0, gid = 0, mode = 0o600, entry?: Extract<Entry, { kind: "file" }>) {
    const file = await open(path(parent, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOATIME);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(uid) || before.gid !== BigInt(gid) ||
          (before.mode & 0o7777n) !== BigInt(mode) || before.size > BigInt(maximum) ||
          before.dev !== (await parent.stat({ bigint: true })).dev || await mount(file) !== await mount(parent) ||
          entry && (before.size !== BigInt(entry.bytes) || before.mtimeNs !== BigInt(entry.mtimeNs))) return refuse();
      const buffer = Buffer.alloc(Number(before.size) + 1); let used = 0;
      while (used < buffer.length) { const read = await file.read(buffer, used, buffer.length - used, null); if (!read.bytesRead) break; used += read.bytesRead; }
      const after = await file.stat({ bigint: true }), named = await lstat(path(parent, name), { bigint: true });
      if (used !== Number(before.size) || after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs ||
          after.nlink !== 1n || named.dev !== before.dev || named.ino !== before.ino || named.ctimeNs !== before.ctimeNs) return refuse();
      const value = buffer.subarray(0, used);
      if (entry && hash(value) !== entry.sha256) return refuse();
      return value;
    } finally { await file.close(); }
  }
  private json(value: Uint8Array): unknown { return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value)); }
  private async initialize(input: { selector: z.infer<typeof restoredHistorySelector>; restoration: z.infer<typeof restoredAuthorityImport> }) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.getgid?.() !== 0 || process.getegid?.() !== 0) return refuse();
    const selector = restoredHistorySelector.parse(input.selector), restoration = restoredAuthorityImport.parse(input.restoration);
    const base = "/var/lib/crew/restore";
    if (await realpath(base) !== base) return refuse();
    for (const name of ["/", "/var", "/var/lib", "/var/lib/crew", base]) {
      const info = await lstat(name);
      if (!info.isDirectory() || info.uid !== 0 || info.gid !== 0 || info.mode & 0o022 || name === base && (info.mode & 0o7777) !== 0o700) return refuse();
    }
    const baseFile = await open(base, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NOATIME); this.handles.push(baseFile);
    const operation = await this.directory(baseFile, selector.restoreOperationId, 0, 0, 0o700);
    const request = requestRecord.parse(this.json(await this.bytes(operation, "request.json", 1024 ** 2)));
    const prepared = preparedRecord.parse(this.json(await this.bytes(operation, "prepared.json", 64 * 1024 ** 2)));
    const published = publication.parse(this.json(await this.bytes(operation, "state-publication.json", 64 * 1024 ** 2)));
    const raw = await this.directory(operation, "raw", 0, 0, 0o700), manifestBytes = await this.bytes(raw, "manifest.json", 4 * 1024 ** 2);
    const manifest = recoveryManifest.parse(this.json(manifestBytes));
    if (request.operationId !== selector.restoreOperationId || prepared.operationId !== selector.restoreOperationId ||
        request.manifestSha256 !== restoration.manifestSha256 || prepared.manifestSha256 !== restoration.manifestSha256 ||
        hash(manifestBytes) !== restoration.manifestSha256 || prepared.installationId !== restoration.installationId ||
        manifest.installation !== restoration.installationId || manifest.sourceInstance !== restoration.sourceBroker.instanceId ||
        manifest.generation !== restoration.generation || prepared.generation !== restoration.generation ||
        prepared.rawDirectory !== `${base}/${selector.restoreOperationId}/raw` || canonicalDigest(prepared.state) !== canonicalDigest(published)) return refuse();
    const state = await this.directory(operation, "state", 0, 0, 0o700);
    const receipt = stateReceipt.parse(this.json(await this.bytes(state, "state.json", 64 * 1024 ** 2)));
    if (receipt.manifestSha256 !== restoration.manifestSha256 || new Set(receipt.roots.map(root => root.id)).size !== receipt.roots.length ||
        new Set(request.historyRoots).size !== request.historyRoots.length) return refuse();
    const rootIds = new Set(receipt.roots.map(root => root.id));
    for (const entry of receipt.entries) {
      const parts = entry.path.split("/");
      if (parts.length < 2 || parts[0] !== "state" || parts.some(part => !part || part === "." || part === "..") ||
          !rootIds.has(parts[1]) || this.entries.has(entry.path)) return refuse();
      this.entries.set(entry.path, entry);
    }
    for (const entry of this.entries.values()) {
      const parts = entry.path.split("/");
      if (parts.length > 2 && this.entries.get(parts.slice(0, -1).join("/"))?.kind !== "directory") return refuse();
    }
    const history = await this.directory(operation, "history", 0, 0, 0o700);
    for (const [id, sourcePath] of [[selector.brokerRootId, "/var/lib/crew/broker"], [selector.runtimeRootId, "/var/lib/crew/runtime-state"]]) {
      const record = receipt.roots.find(root => root.id === id), publication = published[id];
      if (!record || !publication || !request.historyRoots.includes(id) || record.path !== sourcePath || record.archive !== `state/${id}` ||
          publication.destination !== `${base}/${selector.restoreOperationId}/history/${id}` || publication.uid !== record.uid || publication.gid !== record.gid ||
          sourcePath === "/var/lib/crew/broker" && (record.uid !== 0 || record.gid !== 0) || sourcePath === "/var/lib/crew/runtime-state" && record.uid < 1000) return refuse();
      const header = this.entries.get(record.archive);
      if (!header || header.kind !== "directory" || header.uid !== record.uid || header.gid !== record.gid || header.mode !== 0o700) return refuse();
      const file = await this.directory(history, id, record.uid, record.gid, 0o700, header), info = await file.stat({ bigint: true });
      if (info.dev !== BigInt(publication.device) || info.ino !== BigInt(publication.inode)) return refuse();
      this.roots.set(id, { file, record });
    }
  }
  async read(rootId: string, components: readonly string[], maximum: number, mode = 0o600): Promise<{ kind: "found"; value: unknown } | { kind: "absent" }> {
    const root = this.roots.get(rootId);
    if (!root || !components.length || components.some(name => !/^[a-zA-Z0-9_.-]+$/.test(name) || name === "." || name === "..")) return refuse();
    let parent = root.file, member = root.record.archive;
    const opened: FileHandle[] = [];
    try {
      for (let index = 0; index < components.length; index++) {
        const name = components[index]; member += "/" + name;
        const entry = this.entries.get(member);
        if (!entry) {
          try { await lstat(path(parent, name)); } catch (error) { if (absent(error)) return { kind: "absent" }; throw error; }
          return refuse();
        }
        if (index === components.length - 1) {
          if (entry.kind !== "file" || entry.uid !== root.record.uid || entry.gid !== root.record.gid || entry.mode !== mode) return refuse();
          return { kind: "found", value: this.json(await this.bytes(parent, name, maximum, entry.uid, entry.gid, entry.mode, entry)) };
        }
        if (entry.kind !== "directory" || entry.uid !== root.record.uid || entry.gid !== root.record.gid || entry.mode !== 0o700) return refuse();
        parent = await this.directory(parent, name, entry.uid, entry.gid, entry.mode, entry);
        // Scoped traversal descriptors do not accumulate over repeated reads.
        this.handles.splice(this.handles.indexOf(parent), 1); opened.push(parent);
      }
      return refuse();
    } finally { for (const file of opened.reverse()) await file.close(); }
  }
}
