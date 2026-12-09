import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { candidateManifest, candidateReceipt, candidateReceiptFromManifest } from "./job-candidate-contract.ts";
import { prepareCandidateTree } from "./job-candidate-tree.ts";
import { brokerRegistryIdentity, brokerWorkspaceScope } from "./job-broker-contract.ts";

const maximumManifestBytes = 32 * 1024 ** 2;
export const brokerCandidateRead = z.strictObject({ version: z.literal(1), expectedIdentity: brokerRegistryIdentity,
  scope: brokerWorkspaceScope, candidate: candidateReceipt }).refine(value => value.candidate.jobId === value.scope.jobId &&
    value.candidate.generation <= value.scope.generation && value.candidate.installationId === value.expectedIdentity.installationId);
type Source = { readonly manifest: z.infer<typeof candidateManifest>; blobs(): AsyncIterable<Uint8Array> };
const hold = () => new Error("candidate_stream_unproven");

export async function* candidateSourceBytes(source: Source, signal: AbortSignal) {
  signal.throwIfAborted();
  const retained = source.manifest, manifest = Buffer.from(canonical(retained));
  if (!manifest.length || manifest.length > maximumManifestBytes) throw hold();
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(manifest.length);
  yield prefix; yield manifest;
  let size = 0;
  for await (const bytes of source.blobs()) {
    signal.throwIfAborted(); size += bytes.byteLength;
    if (size > retained.bytes) throw hold(); yield bytes;
  }
  if (size !== retained.bytes) throw hold(); signal.throwIfAborted();
}

/** The callback must consume the complete stream. A partial destination never
 * receives a successful qualification source, even if its callback returns. */
export async function consumeCandidateStream<T>(input: { bytes: AsyncIterable<Uint8Array>; receipt: unknown; signal: AbortSignal;
  run(source: Source): Promise<T> }) {
  const receipt = candidateReceipt.parse(input.receipt), iterator = input.bytes[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0), done = false, started = false;
  async function next() {
    input.signal.throwIfAborted(); const value = await iterator.next(); input.signal.throwIfAborted();
    if (!value.done && !(value.value instanceof Uint8Array)) throw hold();
    return value;
  }
  async function take(count: number) {
    const result = Buffer.alloc(count); let offset = 0;
    while (offset < count) {
      if (!pending.length) { const value = await next(); if (value.done) throw hold(); pending = Buffer.from(value.value); continue; }
      const length = Math.min(count - offset, pending.length); pending.copy(result, offset, 0, length);
      pending = pending.subarray(length); offset += length;
    }
    return result;
  }
  let reader: AsyncGenerator<Buffer, void> | undefined;
  try {
    const length = (await take(4)).readUInt32BE(); if (!length || length > maximumManifestBytes) throw hold();
    const bytes = await take(length), manifest = candidateManifest.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
    const tree = prepareCandidateTree({ format: manifest.request.format, entries: manifest.entries });
    if (!bytes.equals(Buffer.from(canonical(manifest))) || canonicalDigest(candidateReceiptFromManifest(manifest)) !== canonicalDigest(receipt) ||
        manifest.requestDigest !== canonicalDigest(manifest.request) || tree.treeDigest !== manifest.treeDigest || canonicalDigest(tree.gitTree) !== canonicalDigest(manifest.gitTree) ||
        canonicalDigest(tree.entries) !== canonicalDigest(manifest.entries) || manifest.entries.reduce((total, entry) => total + entry.bytes, 0) !== receipt.bytes) throw hold();
    const value = await input.run({ manifest, blobs() {
      if (started) throw hold(); started = true;
      reader = (async function* () {
        // Transport fragmentation must not become one file write per byte.
        let remaining = receipt.bytes;
        while (remaining > 0) {
          input.signal.throwIfAborted();
          const bytes = await take(Math.min(64 * 1024, remaining));
          remaining -= bytes.length; yield bytes;
        }
        if (pending.length) throw hold();
        for (;;) {
          const value = await next(); if (value.done) break;
          if (value.value.byteLength) throw hold();
        }
        done = true;
      })(); return reader;
    } });
    if (!done) throw hold(); input.signal.throwIfAborted(); return value;
  } finally { try { await reader?.return(); } finally { await iterator.return?.(); } }
}
