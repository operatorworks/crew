import { constants, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, readlink, symlink, type FileHandle } from "node:fs/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { candidateManifest, candidateReceipt, candidateReceiptFromManifest } from "./job-candidate-contract.ts";
import { prepareCandidateTree } from "./job-candidate-tree.ts";
import { readCandidateBlob } from "./job-candidate-storage.ts";
import { gitObjectId } from "./job-git-objects.ts";

const number = z.string().regex(/^[1-9][0-9]{0,19}$/);
const identity = z.strictObject({ device: number, inode: number, birthtimeNs: number, uid: z.int().nonnegative() });
const policyDigest = canonicalDigest({ version: 1, ordinaryMode: 0o444, executableMode: 0o555, directoryMode: 0o555 });
const binding = z.strictObject({ version: z.literal(1), candidate: candidateReceipt, root: identity, policyDigest: z.literal(policyDigest) });
export const candidateMaterializationReceipt = binding.extend({ metadataDigest: z.string().regex(/^[a-f0-9]{64}$/) });
const configuration = z.strictObject({ directory: z.string().startsWith("/").refine(value => !value.includes("\0")), device: number });
type Manifest = z.infer<typeof candidateManifest>;
type Entry = Manifest["entries"][number];
const at = (directory: FileHandle, name = "") => `/proc/self/fd/${directory.fd}${name ? "/" + name : ""}`;
export class CandidateMaterializationRefused extends Error {
  constructor() { super("candidate_materialization_unproven"); this.name = "CandidateMaterializationRefused"; }
}
const hold = () => new CandidateMaterializationRefused();
const stamp = (value: BigIntStats) => canonicalDigest([value.dev, value.ino, value.birthtimeNs, value.uid, value.gid, value.mode,
  value.nlink, value.size, value.mtimeNs, value.ctimeNs].map(value => value.toString()));

function sourceManifest(input: unknown, receipt: z.infer<typeof candidateReceipt>) {
  const manifest = candidateManifest.parse(input), tree = prepareCandidateTree({ format: manifest.request.format, entries: manifest.entries });
  if (canonicalDigest(candidateReceiptFromManifest(manifest)) !== canonicalDigest(receipt) || manifest.requestDigest !== canonicalDigest(manifest.request) ||
      tree.treeDigest !== manifest.treeDigest || canonicalDigest(tree.gitTree) !== canonicalDigest(manifest.gitTree) ||
      canonicalDigest(tree.entries) !== canonicalDigest(manifest.entries) || tree.entries.reduce((sum, entry) => sum + entry.bytes, 0) !== manifest.bytes) throw hold();
  return manifest;
}
async function directoryIdentity(directory: FileHandle) {
  const metadata = await directory.stat({ bigint: true });
  if (!metadata.isDirectory()) throw hold();
  return identity.parse({ device: metadata.dev.toString(), inode: metadata.ino.toString(), birthtimeNs: metadata.birthtimeNs.toString(), uid: Number(metadata.uid) });
}
async function parent(root: FileHandle, path: string, create: boolean, expected: z.infer<typeof identity>) {
  const parts = path.split("/"), name = parts.pop(); if (!name) throw hold();
  let directory = root;
  try {
    for (const part of parts) {
      if (create) { try { await mkdir(at(directory, part), { mode: 0o700 }); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; } }
      const child = await open(at(directory, part), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW), previous = directory;
      directory = child; if (previous !== root) await previous.close();
      const metadata = await directory.stat({ bigint: true });
      if (metadata.uid !== BigInt(expected.uid) || metadata.dev.toString() !== expected.device || (metadata.mode & 0o7777n) !== BigInt(create ? 0o700 : 0o555)) throw hold();
    }
    return { directory, name, close: async () => { if (directory !== root) await directory.close(); } };
  } catch (error) { if (directory !== root) await directory.close(); throw error; }
}
function directories(manifest: Manifest) {
  const children = new Map<string, Set<string>>([["", new Set()]]);
  for (const entry of manifest.entries) {
    const parts = entry.path.split("/");
    for (let index = 0; index < parts.length; index++) {
      const prefix = parts.slice(0, index).join("/");
      let names = children.get(prefix); if (!names) { names = new Set(); children.set(prefix, names); }
      names.add(parts[index]);
    }
  }
  return children;
}

/** The caller owns the allocated directory and source lifetime. Failure leaves
 * an unqualified partial tree; this function never replaces or resumes it. */
export async function materializeCandidate(input: { receipt: unknown; configuration: unknown; signal: AbortSignal;
  source: { readonly manifest: Manifest; blobs(): AsyncIterable<Uint8Array> } }) {
  input.signal.throwIfAborted();
  const config = configuration.parse(input.configuration), receipt = candidateReceipt.parse(input.receipt), manifest = sourceManifest(input.source.manifest, receipt);
  const root = await open(config.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let reader: AsyncIterator<Uint8Array> | undefined, pending = Buffer.alloc(0);
  try {
    const iterator = input.source.blobs()[Symbol.asyncIterator](); reader = iterator;
    const original = await directoryIdentity(root), metadata = await root.stat();
    if (original.device !== config.device || original.uid !== process.getuid?.() || (metadata.mode & 0o7777) !== 0o700 || (await readdir(at(root))).length) throw hold();
    async function bytes(entry: Entry, consume: (value: Buffer) => Promise<void>) {
      const sha = createHash("sha256"), git = createHash(manifest.request.format).update(`blob ${entry.bytes}\0`); let size = 0;
      while (size < entry.bytes) {
        input.signal.throwIfAborted();
        if (!pending.length) { const next = await iterator.next(); if (next.done) throw hold(); pending = Buffer.from(next.value); continue; }
        const count = Math.min(pending.length, entry.bytes - size), chunk = pending.subarray(0, count);
        sha.update(chunk); git.update(chunk); await consume(chunk); pending = pending.subarray(count); size += count;
      }
      if (sha.digest("hex") !== entry.digest || canonicalDigest(gitObjectId.parse({ format: manifest.request.format, hex: git.digest("hex") })) !== canonicalDigest(entry.gitBlob)) throw hold();
    }
    for (const entry of manifest.entries) {
      input.signal.throwIfAborted(); const destination = await parent(root, entry.path, true, original);
      try {
        if (entry.kind === "file") {
          const file = await open(at(destination.directory, destination.name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { await bytes(entry, chunk => file.writeFile(chunk)); await file.chmod(entry.mode === "100755" ? 0o555 : 0o444); await file.sync(); }
          finally { await file.close(); }
        } else {
          const chunks: Buffer[] = []; await bytes(entry, async chunk => { chunks.push(Buffer.from(chunk)); });
          if (!Buffer.concat(chunks).equals(Buffer.from(entry.target))) throw hold();
        }
      } finally { await destination.close(); }
    }
    if (pending.length) throw hold();
    for (;;) { input.signal.throwIfAborted(); const next = await iterator.next(); if (next.done) break; if (next.value.byteLength) throw hold(); }
    for (const entry of manifest.entries) if (entry.kind === "symlink") {
      input.signal.throwIfAborted(); const destination = await parent(root, entry.path, true, original);
      try { await symlink(entry.target, at(destination.directory, destination.name)); } finally { await destination.close(); }
    }
    for (const path of [...directories(manifest).keys()].filter(Boolean).sort((a, b) => b.split("/").length - a.split("/").length)) {
      const destination = await parent(root, path + "/entry", true, original);
      try { await destination.directory.chmod(0o555); await destination.directory.sync(); } finally { await destination.close(); }
    }
    await root.chmod(0o555); await root.sync(); input.signal.throwIfAborted();
    const retained = binding.parse({ version: 1, candidate: receipt, root: original, policyDigest });
    const metadataDigest = await inspectMaterializedCandidate({ receipt: retained, manifest, configuration: config, signal: input.signal });
    return candidateMaterializationReceipt.parse({ ...retained, metadataDigest });
  } finally { try { await reader?.return?.(); } finally { await root.close(); } }
}

/** Rechecks content as well as inode identity. A same-inode edit, new file or
 * unsafe mode invalidates qualification even if a check returned exit zero. */
export async function verifyMaterializedCandidate(input: { receipt: unknown; manifest: unknown; configuration: unknown; signal: AbortSignal }) {
  input.signal.throwIfAborted();
  const receipt = candidateMaterializationReceipt.parse(input.receipt), manifest = sourceManifest(input.manifest, receipt.candidate), config = configuration.parse(input.configuration);
  if (await inspectMaterializedCandidate({ receipt, manifest, configuration: config, signal: input.signal }) !== receipt.metadataDigest) throw hold();
  return receipt;
}
async function inspectMaterializedCandidate(input: { receipt: z.infer<typeof binding>; manifest: Manifest;
  configuration: z.infer<typeof configuration>; signal: AbortSignal }) {
  const { receipt, manifest, configuration: config } = input;
  const root = await open(config.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (config.device !== receipt.root.device || canonicalDigest(await directoryIdentity(root)) !== canonicalDigest(receipt.root) || ((await root.stat()).mode & 0o7777) !== 0o555) throw hold();
    const observedDirectories = new Map<string, string>();
    const observations = new Map<string, string>();
    for (const [path, children] of directories(manifest)) {
      input.signal.throwIfAborted(); const location = await parent(root, path ? path + "/entry" : "entry", false, receipt.root);
      try {
        const digest = stamp(await location.directory.stat({ bigint: true })); observedDirectories.set(path, digest); observations.set("directory:" + path, digest);
        if (canonicalDigest((await readdir(at(location.directory))).sort()) !== canonicalDigest([...children].sort())) throw hold();
      }
      finally { await location.close(); }
    }
    for (const entry of manifest.entries) {
      input.signal.throwIfAborted(); const location = await parent(root, entry.path, false, receipt.root);
      try {
        const name = at(location.directory, location.name), before = await lstat(name, { bigint: true });
        if (before.uid !== BigInt(receipt.root.uid) || before.dev.toString() !== receipt.root.device || before.nlink !== 1n) throw hold();
        if (entry.kind === "symlink") {
          if (!before.isSymbolicLink() || !Buffer.from(await readlink(name)).equals(Buffer.from(entry.target))) throw hold();
        } else {
          const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const reader = readCandidateBlob({ file, uid: receipt.root.uid, device: receipt.root.device, bytes: entry.bytes, digest: entry.digest,
              format: manifest.request.format, signal: input.signal, mode: entry.mode === "100755" ? 0o555 : 0o444 });
            for (;;) { const next = await reader.next(); if (next.done) { if (canonicalDigest(next.value) !== canonicalDigest(entry.gitBlob)) throw hold(); break; } }
            if ((await file.stat({ bigint: true })).ino !== before.ino) throw hold();
          } finally { await file.close(); }
        }
        const after = await lstat(name, { bigint: true });
        if (before.ino !== after.ino || before.dev !== after.dev || before.mode !== after.mode || before.uid !== after.uid || before.nlink !== after.nlink ||
            before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw hold();
        observations.set(entry.kind + ":" + entry.path, stamp(after));
      } finally { await location.close(); }
    }
    for (const [path, digest] of observedDirectories) {
      input.signal.throwIfAborted(); const location = await parent(root, path ? path + "/entry" : "entry", false, receipt.root);
      try { if (stamp(await location.directory.stat({ bigint: true })) !== digest) throw hold(); }
      finally { await location.close(); }
    }
    const named = await open(config.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { if (canonicalDigest(await directoryIdentity(named)) !== canonicalDigest(receipt.root) || ((await named.stat()).mode & 0o7777) !== 0o555) throw hold(); }
    finally { await named.close(); }
    return canonicalDigest([...observations].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
  } finally { await root.close(); }
}
