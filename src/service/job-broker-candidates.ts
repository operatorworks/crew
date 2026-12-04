import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { candidateManifest, candidateReceipt, candidateReceiptFromManifest } from "./job-candidate-contract.ts";
import { prepareCandidateTree } from "./job-candidate-tree.ts";
import { readCandidateBlob } from "./job-candidate-storage.ts";
import type { JobWorkspaces } from "./job-workspace-client.ts";

export class BrokerCandidateRefused extends Error {
  constructor() { super("broker_candidate_source_unavailable"); this.name = "BrokerCandidateRefused"; }
}
const hold = () => new BrokerCandidateRefused();
const configuration = z.strictObject({ installationId: z.uuid(), executionUid: z.int().min(1000).max(60000) });
const at = (file: FileHandle, name: string) => `/proc/self/fd/${file.fd}/${name}`;

class BrokerCandidateRead {
  private closed = false;
  private readonly value: z.infer<typeof candidateManifest>;
  private readonly handles: readonly FileHandle[];
  private readonly objects: FileHandle;
  private readonly device: string;
  private readonly signal: AbortSignal;
  private readonly cancellation = new AbortController();
  private readonly readers = new Map<symbol, AsyncGenerator<Buffer, void>>();
  private closing: Promise<void> | null = null;
  constructor(input: { manifest: z.infer<typeof candidateManifest>; handles: readonly FileHandle[]; objects: FileHandle; device: string; signal: AbortSignal }) {
    this.value = input.manifest; this.handles = input.handles; this.objects = input.objects; this.device = input.device;
    this.signal = AbortSignal.any([input.signal, this.cancellation.signal]);
  }
  get manifest() { return structuredClone(this.value); }
  blobs() {
    if (this.closed) throw hold();
    const source = this, key = Symbol();
    const iterator = (async function* () {
      try {
        for (const entry of source.value.entries) {
          source.signal.throwIfAborted(); if (source.closed) throw hold();
          const file = await open(at(source.objects, entry.digest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const reader = readCandidateBlob({ file, uid: 0, device: source.device, digest: entry.digest, bytes: entry.bytes,
              format: source.value.request.format, signal: source.signal });
            for (;;) {
              const next = await reader.next();
              if (next.done) { if (canonicalDigest(next.value) !== canonicalDigest(entry.gitBlob)) throw hold(); break; }
              yield next.value;
            }
          } finally { await file.close(); }
        }
      } finally { source.readers.delete(key); }
    })();
    this.readers.set(key, iterator); return iterator;
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.cancellation.abort();
    this.closing = (async () => {
      const readers = await Promise.allSettled([...this.readers.values()].map(reader => reader.return())); this.readers.clear();
      const results = await Promise.allSettled(this.handles.map(file => file.close()));
      if ([...readers, ...results].some(result => result.status === "rejected")) throw hold();
    })();
    return this.closing;
  }
}

/** Opens existing immutable allocator artifacts only. It does not use the
 * writer's startup cleanup or manufacture missing directories, manifests or
 * blobs from the current workspace. The dispatcher owns this read's lifetime. */
export class JobBrokerCandidates {
  private readonly config: z.infer<typeof configuration>;
  private readonly workspaces: JobWorkspaces;
  constructor(options: { workspaces: JobWorkspaces; configuration: unknown }) {
    this.config = configuration.parse(options.configuration); this.workspaces = options.workspaces;
  }
  async open(input: unknown, signal: AbortSignal) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    signal.throwIfAborted();
    const receipt = candidateReceipt.parse(input), handles: FileHandle[] = [];
    try {
      if (receipt.installationId !== this.config.installationId) throw hold();
      const lease = await this.workspaces.inspectForBroker(receipt.jobId, this.config.executionUid);
      if (canonicalDigest(lease) !== receipt.leaseDigest || receipt.bytes > lease.bytes) throw hold();
      const root = await open(lease.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(root);
      const metadata = await root.stat({ bigint: true });
      if (metadata.uid !== BigInt(this.config.executionUid) || metadata.dev.toString() !== lease.device || (metadata.mode & 0o7777n) !== 0o700n) throw hold();
      async function directory(parent: FileHandle, name: string) {
        const child = await open(at(parent, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(child);
        const metadata = await child.stat({ bigint: true });
        if (metadata.uid !== 0n || metadata.dev.toString() !== lease.device || (metadata.mode & 0o7777n) !== 0o700n) throw hold(); return child;
      }
      const candidates = await directory(root, "candidates"), objects = await directory(candidates, "objects");
      const manifestPath = at(candidates, `${receipt.candidateId}.json`), file = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let value: unknown;
      try {
        const before = await file.stat({ bigint: true });
        if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n || before.dev.toString() !== lease.device || (before.mode & 0o7777n) !== 0o400n || before.size > 32n * 1024n ** 2n) throw hold();
        const chunks: Buffer[] = []; let size = 0;
        for (;;) {
          signal.throwIfAborted(); const buffer = Buffer.alloc(65536), chunk = await file.read(buffer, 0, buffer.length, null);
          if (!chunk.bytesRead) break; size += chunk.bytesRead; if (size > 32 * 1024 ** 2 || size > Number(before.size)) throw hold(); chunks.push(buffer.subarray(0, chunk.bytesRead));
        }
        const after = await file.stat({ bigint: true }), current = await lstat(manifestPath, { bigint: true });
        if (size !== Number(before.size) || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.size !== before.size || after.nlink !== 1n ||
          current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) throw hold();
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
      } finally { await file.close(); }
      signal.throwIfAborted(); const manifest = candidateManifest.parse(value);
      const tree = prepareCandidateTree({ format: manifest.request.format, entries: manifest.entries });
      if (canonicalDigest(candidateReceiptFromManifest(manifest)) !== canonicalDigest(receipt) || manifest.requestDigest !== canonicalDigest(manifest.request) ||
        manifest.treeDigest !== tree.treeDigest || canonicalDigest(manifest.gitTree) !== canonicalDigest(tree.gitTree) ||
        canonicalDigest(manifest.entries) !== canonicalDigest(tree.entries) || manifest.entries.reduce((sum, entry) => sum + entry.bytes, 0) !== manifest.bytes) throw hold();
      return new BrokerCandidateRead({ manifest, handles, objects, device: lease.device, signal });
    } catch {
      await Promise.allSettled(handles.map(file => file.close())); signal.throwIfAborted(); throw hold();
    }
  }
}
