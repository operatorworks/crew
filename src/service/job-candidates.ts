import { constants, type BigIntStats } from "node:fs";
import { open, lstat, readlink, type FileHandle } from "node:fs/promises";
import { candidateCaptureRequest, candidateManifest, candidateReceipt } from "./job-candidate-contract.ts";
import { CandidateStorage, CandidateStorageRefused } from "./job-candidate-storage.ts";
import { candidateEntry, prepareCandidateTree } from "./job-candidate-tree.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { z } from "zod";

const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid &&
  a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const absent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const conflict = () => new CandidateStorageRefused("candidate_conflict");
const capacity = () => new CandidateStorageRefused("candidate_capacity");
const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

export function candidateReceiptFromManifest(manifest: z.infer<typeof candidateManifest>) {
  const { jobId, generation, candidateId, operationId, attemptId, bindingRevision } = manifest.request;
  return candidateReceipt.parse({ jobId, generation, candidateId, operationId, attemptId, bindingRevision,
    version: 1, installationId: manifest.installationId, policyDigest: manifest.policyDigest, leaseDigest: manifest.leaseDigest,
    requestDigest: manifest.requestDigest, selectionDigest: manifest.selectionDigest, manifestDigest: canonicalDigest(manifest),
    treeDigest: manifest.treeDigest, gitTree: manifest.gitTree, entries: manifest.entries.length, bytes: manifest.bytes, capturedAt: manifest.capturedAt });
}

/** Called by the privileged allocator after runtime settlement, under its pool
 * lock/serial queue. This retains selected bytes; the old rollover snapshot does
 * not. No caller-supplied host path or container Git metadata is consulted. */
export async function captureCandidate(storage: CandidateStorage, input: unknown) {
  const request = candidateCaptureRequest.parse(input), saved = await storage.load(request);
  if (saved) return candidateReceiptFromManifest(saved);
  const deadline = performance.now() + 45000, check = () => { if (performance.now() >= deadline) throw capacity(); };
  const selected = [...new Set([...request.tracked,...request.newPaths])].sort((a,b) => Buffer.compare(Buffer.from(a),Buffer.from(b)));
  const tracked = new Set(request.tracked), selection = new Set(selected), observations = new Map<string,BigIntStats | null>();
  const sourcePath = `/proc/self/fd/${storage.root.fd}/workspace`, initial = await lstat(sourcePath,{ bigint: true });
  if (!initial.isDirectory() || initial.dev.toString() !== storage.config.lease.device) throw conflict();
  const root = await open(sourcePath,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW), entries: z.infer<typeof candidateEntry>[] = [];
  let bytes = 0;
  function remember(path: string, metadata: BigIntStats | null) {
    if (observations.has(path)) {
      const before = observations.get(path);
      if (before === null ? metadata !== null : !before || !metadata || !same(before,metadata)) throw conflict();
    } else observations.set(path,metadata);
  }
  async function withLeaf<T>(relative: string, run: (parent: FileHandle, path: string, before: BigIntStats | null) => Promise<T>) {
    const [leaf,...reversed] = relative.split("/").reverse(), handles: FileHandle[] = [];
    let parent = root, prefix = "";
    try {
      for (const name of reversed.reverse()) {
        check(); prefix = prefix ? `${prefix}/${name}` : name;
        const path = `/proc/self/fd/${parent.fd}/${name}`;
        let before: BigIntStats;
        try { before = await lstat(path,{ bigint: true }); }
        catch (error) { if (!absent(error)) throw error; remember(prefix,null); remember(relative,null); return await run(parent,path,null); }
        remember(prefix,before);
        if (!before.isDirectory()) {
          if (tracked.has(relative) && selection.has(prefix)) { remember(relative,null); return await run(parent,path,null); }
          throw conflict();
        }
        if (before.dev !== initial.dev) throw conflict();
        const child = await open(path,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(child);
        if (!same(before,await child.stat({ bigint: true }))) throw conflict(); parent = child;
      }
      const path = `/proc/self/fd/${parent.fd}/${leaf}`;
      let before: BigIntStats | null;
      try { before = await lstat(path,{ bigint: true }); } catch (error) { if (!absent(error)) throw error; before = null; }
      remember(relative,before); return await run(parent,path,before);
    } finally {
      const closed = await Promise.allSettled(handles.map(handle => handle.close()));
      for (const result of closed) if (result.status === "rejected") throw result.reason;
    }
  }
  try {
    if (!same(initial,await root.stat({ bigint: true }))) throw conflict();
    for (const relative of selected) await withLeaf(relative,async (_parent,path,before) => {
      check();
      if (!before) { if (!tracked.has(relative)) throw conflict(); return; }
      if (before.dev !== initial.dev) throw conflict();
      if (before.isDirectory() && tracked.has(relative)) return;
      if (before.isSymbolicLink()) {
        const target = decode(await readlink(path,{ encoding: "buffer" })), content = Buffer.from(target);
        const blob = await storage.putBlob((async function* () { yield content; })(),content.length,request.format);
        entries.push(candidateEntry.parse({ ...blob, kind: "symlink", mode: "120000", path: relative, target }));
        bytes += blob.bytes;
      } else if (before.isFile() && before.nlink === 1n) {
        const count = Number(before.size); if (!Number.isSafeInteger(count) || count > storage.config.policy.maxBytes) throw capacity();
        const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!same(before,await file.stat({ bigint: true }))) throw conflict();
          const source = async function* () {
            const buffer = Buffer.alloc(65536); let read = 0;
            for (;;) {
              check(); const chunk = await file.read(buffer,0,buffer.length,null); if (!chunk.bytesRead) break;
              read += chunk.bytesRead; if (read > count) throw conflict(); yield buffer.subarray(0,chunk.bytesRead);
            }
            if (read !== count) throw conflict();
          };
          const blob = await storage.putBlob(source(),count,request.format);
          if (!same(before,await file.stat({ bigint: true }))) throw conflict();
          entries.push(candidateEntry.parse({ ...blob, kind: "file", mode: before.mode & 0o100n ? "100755" : "100644", path: relative }));
          bytes += blob.bytes;
        } finally { await file.close(); }
      } else throw conflict();
      if (!same(before,await lstat(path,{ bigint: true }))) throw conflict();
      if (bytes > storage.config.lease.bytes) throw capacity();
    });
    for (const relative of selected) await withLeaf(relative,async () => { check(); });
    if (!same(initial,await root.stat({ bigint: true })) || !same(initial,await lstat(sourcePath,{ bigint: true }))) throw conflict();
  } finally { await root.close(); }
  const tree = prepareCandidateTree({ format: request.format, entries });
  const manifest = candidateManifest.parse({ ...storage.binding(request), version: 1, entries: tree.entries, treeDigest: tree.treeDigest, gitTree: tree.gitTree,
    bytes, capturedAt: new Date().toISOString() });
  return candidateReceiptFromManifest(await storage.save(manifest));
}
