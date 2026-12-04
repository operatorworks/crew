import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, readlink, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { RuntimeRefused } from "./job-runtime-state.ts";
import { workspaceLease } from "./job-workspace-contract.ts";
import { workspaceSnapshotRequest, workspaceSnapshotReceipt } from "./job-workspace-snapshot-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const pathText = z.string().min(1).refine(value => Buffer.byteLength(value) <= 4096);
const mode = z.int().min(0).max(0o7777);
const entry = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("directory"), path: pathText, mode }),
  z.strictObject({ kind: z.literal("file"), path: pathText, mode, bytes: integer, digest }),
  z.strictObject({ kind: z.literal("symlink"), path: pathText, target: pathText }),
]);
const tree = z.strictObject({ version: z.literal(1), rootMode: mode, entries: z.array(entry).max(32768) });
const snapshot = z.strictObject({ receipt: workspaceSnapshotReceipt, tree });
const hold = () => new RuntimeRefused("runtime_recovery_required");
const capacity = () => new RuntimeRefused("runtime_capacity");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const maximumManifestBytes = 16 * 1024 * 1024;
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid &&
  a.gid === b.gid && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

/** Called only inside the runtime's serial queue after every attempt is retired
 * or cancelled. Walk pinned directory descriptors, never symlink targets. The
 * retained manifest contains actual file hashes; the lease hash is separate. */
export async function captureWorkspaceSnapshot(input: { request: unknown; lease: unknown; directory: string; installationId: string }) {
  const request = workspaceSnapshotRequest.parse(input.request), lease = workspaceLease.parse(input.lease);
  if (request.jobId !== lease.jobId) throw hold();
  const binding = { ...request, installationId: input.installationId, allocatorPolicyDigest: lease.policyDigest, leaseDigest: canonicalDigest(lease) };
  const path = join(input.directory, `workspace-snapshot-${request.captureId}.json`);
  try {
    const saved = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const metadata = await saved.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || (metadata.mode & 0o7777) !== 0o600 || metadata.size > maximumManifestBytes) throw hold();
      const value = snapshot.parse(JSON.parse(await saved.readFile("utf8")));
      const { jobId, generation, captureId, installationId, allocatorPolicyDigest, leaseDigest } = value.receipt;
      if (canonicalDigest({ jobId, generation, captureId, installationId, allocatorPolicyDigest, leaseDigest }) !== canonicalDigest(binding) ||
          value.receipt.treeDigest !== canonicalDigest(value.tree) || value.receipt.entries !== value.tree.entries.length ||
          value.receipt.bytes !== value.tree.entries.reduce((total, entry) => total + (entry.kind === "file" ? entry.bytes : 0), 0)) throw hold();
      return value.receipt;
    } finally { await saved.close(); }
  } catch (error) { if (!missing(error)) throw hold(); }

  const entries: z.infer<typeof entry>[] = [];
  let bytes = 0, manifestBytes = 1024;
  const deadline = performance.now() + 30_000;
  const check = () => { if (performance.now() >= deadline) throw capacity(); };
  const add = (value: z.infer<typeof entry>) => {
    check(); manifestBytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (entries.length >= 32768 || manifestBytes > maximumManifestBytes - 4096) throw capacity();
    entries.push(entry.parse(value));
  };
  const rootPath = join(lease.root, "workspace"), initial = await lstat(rootPath, { bigint: true });
  if (!initial.isDirectory() || initial.dev.toString() !== lease.device) throw hold();
  const root = await open(rootPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!same(initial, await root.stat({ bigint: true }))) throw hold();
    async function walk(fd: number, prefix: string, depth: number): Promise<void> {
      if (depth > 64) throw capacity();
      const directory = `/proc/self/fd/${fd}`, names: string[] = [];
      // latin1 preserves every directory-name byte. Decode explicitly so an
      // invalid UTF-8 name cannot alias a literal replacement character.
      const listing = await opendir(directory, { encoding: "latin1" });
      for await (const item of listing) {
        check(); if (names.length + entries.length >= 32768) throw capacity();
        const name = decode(Buffer.from(item.name, "latin1"));
        if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\u0000")) throw hold();
        names.push(name);
      }
      names.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      for (const name of names) {
        check(); const path = join(directory, name), relative = prefix ? `${prefix}/${name}` : name;
        pathText.parse(relative);
        const before = await lstat(path, { bigint: true });
        if (before.dev.toString() !== lease.device) throw hold();
        if (before.isSymbolicLink()) {
          add({ kind: "symlink", path: relative, target: decode(await readlink(path, { encoding: "buffer" })) });
        } else if (before.isDirectory()) {
          const child = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try {
            if (!same(before, await child.stat({ bigint: true }))) throw hold();
            add({ kind: "directory", path: relative, mode: Number(before.mode & 0o7777n) });
            await walk(child.fd, relative, depth + 1);
            if (!same(before, await child.stat({ bigint: true }))) throw hold();
          } finally { await child.close(); }
        } else if (before.isFile() && before.nlink === 1n) {
          bytes += Number(before.size); if (!Number.isSafeInteger(bytes) || bytes > lease.bytes) throw capacity();
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            if (!same(before, await file.stat({ bigint: true }))) throw hold();
            const hash = createHash("sha256"), chunk = Buffer.alloc(65536); let read = 0;
            for (;;) {
              check(); const result = await file.read(chunk, 0, chunk.length, null);
              if (!result.bytesRead) break;
              read += result.bytesRead; if (read > Number(before.size)) throw hold(); hash.update(chunk.subarray(0, result.bytesRead));
            }
            if (read !== Number(before.size) || !same(before, await file.stat({ bigint: true }))) throw hold();
            add({ kind: "file", path: relative, mode: Number(before.mode & 0o7777n), bytes: read, digest: hash.digest("hex") });
          } finally { await file.close(); }
        } else throw hold();
        if (!same(before, await lstat(path, { bigint: true }))) throw hold();
      }
    }
    await walk(root.fd, "", 0);
    if (!same(initial, await root.stat({ bigint: true })) || !same(initial, await lstat(rootPath, { bigint: true }))) throw hold();
  } finally { await root.close(); }
  const captured = tree.parse({ version: 1, rootMode: Number(initial.mode & 0o7777n), entries });
  const receipt = workspaceSnapshotReceipt.parse({ ...binding, version: 1, treeDigest: canonicalDigest(captured), entries: entries.length, bytes, capturedAt: new Date().toISOString() });
  const encoded = JSON.stringify(snapshot.parse({ receipt, tree: captured }));
  if (Buffer.byteLength(encoded) > maximumManifestBytes) throw capacity();
  const temporary = join(input.directory, `.workspace-snapshot-${randomUUID()}`);
  try {
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(encoded); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
    const directory = await open(input.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error; }); }
  return receipt;
}
