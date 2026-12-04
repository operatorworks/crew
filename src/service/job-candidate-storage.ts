import { constants } from "node:fs";
import { open, mkdir, readdir, lstat, unlink, link, statfs, type FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { workspaceLease } from "./job-workspace-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { prepareCandidateTree } from "./job-candidate-tree.ts";
import { gitObjectFormat, gitObjectId } from "./job-git-objects.ts";
import { candidateCaptureRequest, candidateInspection, candidateManifest, candidateStoragePolicy } from "./job-candidate-contract.ts";

const absent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const exists = (error: unknown) => error instanceof Error && "code" in error && error.code === "EEXIST";
const path = (directory: FileHandle, name = "") => `/proc/self/fd/${directory.fd}${name ? `/${name}` : ""}`;
const maximumManifestBytes = 32 * 1024 * 1024;
const callerUid = z.int().nonnegative().parse(process.getuid?.());
const digest = /^[a-f0-9]{64}$/;
const manifestName = /^[a-f0-9-]{36}\.json$/;
const temporaryName = /^\.candidate-[a-f0-9-]{36}$/;
const configuration = z.strictObject({ lease: workspaceLease, installationId: candidateManifest.shape.installationId, policy: candidateStoragePolicy })
  .refine(value => value.policy.maxBytes <= value.lease.bytes);

/** Read one pinned immutable object. Returned chunks own their bytes, so an
 * asynchronous pipe cannot observe a buffer reused by a later file read. */
export async function* readCandidateBlob(input: { file: FileHandle; uid: number; device: string; digest: string; bytes: number;
  format: z.infer<typeof gitObjectFormat>; signal?: AbortSignal; mode?: 0o400 | 0o444 | 0o555 }) {
  const { file, bytes, format } = input;
  if (!digest.test(input.digest) || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 5 * 1024 ** 3) throw conflict();
  input.signal?.throwIfAborted();
  const before = await file.stat({ bigint: true });
  if (!before.isFile() || before.uid !== BigInt(input.uid) || before.nlink !== 1n || (before.mode & 0o7777n) !== BigInt(input.mode ?? 0o400) ||
    before.size !== BigInt(bytes) || before.dev.toString() !== input.device) throw conflict();
  const content = createHash("sha256"), git = createHash(format).update(`blob ${bytes}\0`), buffer = Buffer.alloc(65536); let read = 0;
  for (;;) {
    input.signal?.throwIfAborted();
    const chunk = await file.read(buffer, 0, buffer.length, null); if (!chunk.bytesRead) break;
    read += chunk.bytesRead; if (read > bytes) throw conflict();
    const owned = Buffer.from(buffer.subarray(0, chunk.bytesRead)); content.update(owned); git.update(owned); yield owned;
  }
  input.signal?.throwIfAborted(); const after = await file.stat({ bigint: true });
  if (read !== bytes || content.digest("hex") !== input.digest || before.ino !== after.ino || before.dev !== after.dev || before.mode !== after.mode ||
    before.uid !== after.uid || before.gid !== after.gid || before.nlink !== after.nlink || before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw conflict();
  return gitObjectId.parse({ format, hex: git.digest("hex") });
}

export class CandidateStorageRefused extends Error {
  readonly code: "candidate_conflict" | "candidate_capacity";
  constructor(code: CandidateStorageRefused["code"]) { super(code); this.name = "CandidateStorageRefused"; this.code = code; }
}
const conflict = () => new CandidateStorageRefused("candidate_conflict");
const capacity = () => new CandidateStorageRefused("candidate_capacity");

async function privateDirectory(parent: FileHandle, name: string, device: bigint) {
  try { await mkdir(path(parent,name), { mode: 0o700 }); } catch (error) { if (!exists(error)) throw error; }
  const file = await open(path(parent,name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat({ bigint: true }), current = await lstat(path(parent,name), { bigint: true });
    if (metadata.uid !== BigInt(callerUid) || metadata.dev !== device || (metadata.mode & 0o7777n) !== 0o700n || current.ino !== metadata.ino || current.dev !== metadata.dev) throw conflict();
    await parent.sync(); return file;
  } catch (error) { await file.close(); throw error; }
}

async function cleanTemporary(directory: FileHandle, canonical: RegExp) {
  const names = await readdir(path(directory));
  for (const name of names) if (temporaryName.test(name)) {
    const before = await lstat(path(directory,name), { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(callerUid) || ![0o400n,0o600n].includes(before.mode & 0o7777n) || before.nlink > 2n) throw conflict();
    if (before.nlink === 2n) {
      let matches = 0;
      for (const other of names) if (canonical.test(other)) {
        const metadata = await lstat(path(directory,other), { bigint: true });
        if (metadata.dev === before.dev && metadata.ino === before.ino) matches++;
      }
      if (matches !== 1) throw conflict();
    }
    await unlink(path(directory,name));
  }
  await directory.sync();
}

/** Private physical storage under the allocator's existing project quota.
 * The allocator holds its pool lock and serial queue across these methods.
 * Only hashes/UUIDs become filenames; no repository-controlled path is used. */
export class CandidateStorage {
  readonly config: z.infer<typeof configuration>;
  readonly root: FileHandle;
  private readonly directory: FileHandle;
  private readonly objects: FileHandle;
  private retainedBytes: number;
  private constructor(config: z.infer<typeof configuration>, root: FileHandle, directory: FileHandle, objects: FileHandle, retainedBytes: number) {
    this.config = config; this.root = root; this.directory = directory; this.objects = objects; this.retainedBytes = retainedBytes;
  }
  static async open(input: unknown) {
    const config = configuration.parse(input), root = await open(config.lease.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    let directory: FileHandle | null = null, objects: FileHandle | null = null;
    try {
      const metadata = await root.stat({ bigint: true });
      if (metadata.dev.toString() !== config.lease.device || (metadata.mode & 0o7777n) !== 0o700n) throw conflict();
      directory = await privateDirectory(root,"candidates",metadata.dev); objects = await privateDirectory(directory,"objects",metadata.dev);
      await cleanTemporary(directory,manifestName); await cleanTemporary(objects,digest);
      for (const name of await readdir(path(directory))) if (name !== "objects" && !manifestName.test(name)) throw conflict();
      let retainedBytes = 0;
      for (const name of await readdir(path(objects))) {
        const metadata = await lstat(path(objects,name), { bigint: true });
        if (!digest.test(name) || !metadata.isFile() || metadata.uid !== BigInt(callerUid) || metadata.nlink !== 1n || (metadata.mode & 0o7777n) !== 0o400n || metadata.dev.toString() !== config.lease.device) throw conflict();
        retainedBytes += Number(metadata.size);
        if (!Number.isSafeInteger(retainedBytes) || retainedBytes > config.policy.maxBytes) throw capacity();
      }
      return new CandidateStorage(config,root,directory,objects,retainedBytes);
    } catch (error) {
      const closed = await Promise.allSettled([objects?.close(),directory?.close(),root.close()]);
      const failures = closed.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError([error,...failures],"Candidate storage cleanup failed");
      throw error;
    }
  }
  async close() {
    const results = await Promise.allSettled([this.objects.close(),this.directory.close(),this.root.close()]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  binding(request: z.infer<typeof candidateCaptureRequest>) {
    if (request.jobId !== this.config.lease.jobId) throw conflict();
    return { request, requestDigest: canonicalDigest(request), installationId: this.config.installationId, leaseDigest: canonicalDigest(this.config.lease),
      policyDigest: canonicalDigest({ allocator: this.config.lease.policyDigest, storage: this.config.policy }),
      selectionDigest: canonicalDigest({ tracked: [...request.tracked].sort(), newPaths: [...request.newPaths].sort(), parentTreeDigest: request.parentTreeDigest, parentGitTree: request.parentGitTree }) };
  }
  private async reserve(bytes: number) {
    // Linux statfs on a project-inherited directory reports that project's
    // remaining quota. The pool reserve belongs to the containing filesystem;
    // actual CAS writes still obey the job's kernel-enforced project quota.
    const parent = path(this.root,".."), metadata = await lstat(parent,{ bigint: true });
    if (!metadata.isDirectory() || metadata.dev.toString() !== this.config.lease.device) throw conflict();
    const free = await statfs(parent, { bigint: true });
    if (free.bavail * free.bsize < BigInt(bytes + this.config.policy.reserveBytes)) throw capacity();
  }
  async verifyBlob(hash: string, bytes: number, format: z.infer<typeof gitObjectFormat>) {
    if (!digest.test(hash) || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.config.policy.maxBytes) throw conflict();
    const file = await open(path(this.objects,hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const reader = readCandidateBlob({ file, uid: callerUid, device: this.config.lease.device, digest: hash, bytes, format });
      for (;;) { const next = await reader.next(); if (next.done) return next.value; }
    } finally { await file.close(); }
  }
  async putBlob(source: AsyncIterable<Uint8Array>, bytes: number, format: z.infer<typeof gitObjectFormat>) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.config.policy.maxBytes) throw capacity();
    await this.reserve(bytes);
    const temporary = `.candidate-${randomUUID()}`, target = path(this.objects,temporary);
    const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const hash = createHash("sha256"), git = createHash(format).update(`blob ${bytes}\0`); let written = 0;
      try {
        for await (const chunk of source) {
          written += chunk.byteLength; if (written > bytes) throw conflict();
          hash.update(chunk); git.update(chunk); await file.writeFile(chunk);
        }
        if (written !== bytes) throw conflict();
        await file.chmod(0o400); await file.sync();
      } finally { await file.close(); }
      const contentDigest = hash.digest("hex"), gitBlob = gitObjectId.parse({ format, hex: git.digest("hex") });
      try {
        await lstat(path(this.objects,contentDigest));
        if (canonicalDigest(await this.verifyBlob(contentDigest,bytes,format)) !== canonicalDigest(gitBlob)) throw conflict();
      } catch (error) {
        if (!absent(error)) throw error;
        if (this.retainedBytes + bytes > this.config.policy.maxBytes) throw capacity();
        await link(target,path(this.objects,contentDigest)); this.retainedBytes += bytes;
      }
      await unlink(target); await this.objects.sync();
      return { bytes, digest: contentDigest, gitBlob };
    } finally { await unlink(target).catch(error => { if (!absent(error)) throw error; }); }
  }
  private async validate(value: unknown, request: z.infer<typeof candidateCaptureRequest>) {
    const manifest = candidateManifest.parse(value), binding = this.binding(request);
    if (manifest.requestDigest !== binding.requestDigest || canonicalDigest(manifest.request) !== canonicalDigest(request) ||
        manifest.installationId !== binding.installationId || manifest.leaseDigest !== binding.leaseDigest || manifest.policyDigest !== binding.policyDigest) throw conflict();
    const tree = prepareCandidateTree({ format: request.format, entries: manifest.entries });
    const selected = new Set([...request.tracked,...request.newPaths]), captured = new Set(tree.entries.map(entry => entry.path)), tracked = new Set(request.tracked);
    if (tree.entries.some(entry => !selected.has(entry.path)) || request.newPaths.some(path => !tracked.has(path) && !captured.has(path))) throw conflict();
    if (tree.treeDigest !== manifest.treeDigest || canonicalDigest(tree.gitTree) !== canonicalDigest(manifest.gitTree) || binding.selectionDigest !== manifest.selectionDigest ||
        manifest.bytes !== tree.entries.reduce((total,entry) => total + entry.bytes,0) || manifest.bytes > this.config.lease.bytes) throw conflict();
    for (const entry of tree.entries) if (canonicalDigest(await this.verifyBlob(entry.digest,entry.bytes,request.format)) !== canonicalDigest(entry.gitBlob)) throw conflict();
    return manifest;
  }
  async load(input: unknown) {
    const request = candidateCaptureRequest.parse(input); if (request.jobId !== this.config.lease.jobId) throw conflict();
    const manifest = await this.inspect({ requestDigest: canonicalDigest(request),
      candidateId: request.candidateId, operationId: request.operationId, attemptId: request.attemptId,
      jobId: request.jobId, generation: request.generation });
    if (manifest && canonicalDigest(manifest.request) !== canonicalDigest(request)) throw conflict();
    return manifest;
  }
  async inspect(input: unknown) {
    const target = candidateInspection.parse(input); if (target.jobId !== this.config.lease.jobId) throw conflict();
    let file: FileHandle;
    try { file = await open(path(this.directory,`${target.candidateId}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (absent(error)) return null; throw error; }
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || (metadata.mode & 0o7777) !== 0o400 || metadata.size > maximumManifestBytes) throw conflict();
      const manifest = candidateManifest.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.readFile())));
      const request = manifest.request;
      if (request.jobId !== target.jobId || request.generation !== target.generation || request.candidateId !== target.candidateId ||
          request.operationId !== target.operationId || request.attemptId !== target.attemptId || manifest.requestDigest !== target.requestDigest) throw conflict();
      return await this.validate(manifest,request);
    } finally { await file.close(); }
  }
  async save(input: unknown) {
    const parsed = candidateManifest.parse(input), current = await this.load(parsed.request); if (current) return current;
    const value = await this.validate(parsed,parsed.request), bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > maximumManifestBytes || (await readdir(path(this.directory))).filter(name => manifestName.test(name)).length >= this.config.policy.maxCandidates) throw capacity();
    await this.reserve(bytes.length);
    const temporary = `.candidate-${randomUUID()}`, target = path(this.directory,temporary);
    try {
      const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(bytes); await file.chmod(0o400); await file.sync(); } finally { await file.close(); }
      await link(target,path(this.directory,`${value.request.candidateId}.json`));
      await unlink(target); await this.directory.sync(); return value;
    } finally { await unlink(target).catch(error => { if (!absent(error)) throw error; }); }
  }
}
