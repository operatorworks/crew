import { createHash } from "node:crypto";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { candidateEntry, candidatePath, prepareCandidateTree } from "./job-candidate-tree.ts";
import { gitObjectFormat, gitObjectId } from "./job-git-objects.ts";

export const maximumGitSourceMetadataBytes = 16 * 1024 ** 2;
export const gitSourceTree = z.strictObject({ version: z.literal(1), commit: gitObjectId, gitTree: gitObjectId,
  treeDigest: z.string().regex(/^[a-f0-9]{64}$/), entries: z.array(candidateEntry).max(32768),
  bytes: z.int().nonnegative().max(5 * 1024 ** 3) }).refine(value => {
  if (value.commit.format !== value.gitTree.format || Buffer.byteLength(JSON.stringify(value)) > maximumGitSourceMetadataBytes ||
      value.entries.reduce((sum, entry) => sum + entry.bytes, 0) !== value.bytes) return false;
  try {
    const tree = prepareCandidateTree({ format: value.commit.format, entries: value.entries });
    return tree.treeDigest === value.treeDigest && canonicalDigest(tree.gitTree) === canonicalDigest(value.gitTree) &&
      canonicalDigest(tree.entries) === canonicalDigest(value.entries);
  } catch { return false; }
});
const sourceEntry = z.strictObject({ path: candidatePath, mode: z.enum(["100644", "100755", "120000"]), object: gitObjectId });

export class GitSourceRefused extends Error {
  constructor() { super("git_source_unproven"); this.name = "GitSourceRefused"; }
}
const refused = () => new GitSourceRefused();

/** NUL-delimited, unquoted paths from the fixed ls-tree recipe. */
export function parseGitSourceListing(bytes: Buffer, format: z.infer<typeof gitObjectFormat>) {
  if (bytes.length > maximumGitSourceMetadataBytes || (bytes.length && bytes.at(-1) !== 0)) throw refused();
  const entries: Array<z.infer<typeof sourceEntry>> = [];
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0, start), separator = bytes.indexOf(9, start);
    if (end < 0 || separator < start || separator >= end || entries.length >= 32768) throw refused();
    const header = bytes.subarray(start, separator).toString("ascii"), match = /^(100644|100755|120000) blob ([a-f0-9]+)$/.exec(header);
    if (!match || !bytes.subarray(start, separator).equals(Buffer.from(header, "ascii"))) throw refused();
    const path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(separator + 1, end));
    entries.push(sourceEntry.parse({ path, mode: match[1], object: { format, hex: match[2] } })); start = end + 1;
  }
  if (new Set(entries.map(entry => entry.path)).size !== entries.length) throw refused();
  return entries;
}

/** One cat-file --batch process serves the complete tree. Large blobs are
 * hashed as a stream; only a bounded symlink target is retained in memory. */
export class GitSourceBatch {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private pending = Buffer.alloc(0);
  constructor(source: AsyncIterable<Uint8Array>) { this.iterator = source[Symbol.asyncIterator](); }
  private async fill() {
    while (!this.pending.length) {
      const next = await this.iterator.next();
      if (next.done) throw refused();
      this.pending = Buffer.from(next.value);
    }
  }
  private async line() {
    const chunks: Buffer[] = []; let bytes = 0;
    for (;;) {
      await this.fill(); const newline = this.pending.indexOf(10), count = newline < 0 ? this.pending.length : newline + 1;
      bytes += count; if (bytes > 1024) throw refused();
      chunks.push(this.pending.subarray(0, count)); this.pending = this.pending.subarray(count);
      if (newline >= 0) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    }
  }
  async blob(entry: z.infer<typeof sourceEntry>, availableBytes: number, consume?: (bytes: Buffer) => Promise<void>) {
    const match = /^([a-f0-9]+) blob (0|[1-9][0-9]*)\n$/.exec(await this.line());
    if (!match || match[1] !== entry.object.hex) throw refused();
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size > availableBytes || (entry.mode === "120000" && size > 4096)) throw refused();
    const content = createHash("sha256"), object = createHash(entry.object.format).update(`blob ${size}\0`), target: Buffer[] = [];
    for (let remaining = size; remaining > 0;) {
      await this.fill(); const count = Math.min(remaining, this.pending.length), bytes = this.pending.subarray(0, count);
      content.update(bytes); object.update(bytes); if (entry.mode === "120000") target.push(bytes);
      if (consume) await consume(bytes);
      this.pending = this.pending.subarray(count); remaining -= count;
    }
    await this.fill(); if (this.pending[0] !== 10) throw refused(); this.pending = this.pending.subarray(1);
    if (object.digest("hex") !== entry.object.hex) throw refused();
    const common = { path: entry.path, bytes: size, digest: content.digest("hex"), gitBlob: entry.object };
    return candidateEntry.parse(entry.mode === "120000"
      ? { ...common, kind: "symlink", mode: entry.mode, target: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(target)) }
      : { ...common, kind: "file", mode: entry.mode });
  }
  async end() {
    if (this.pending.length) throw refused();
    for (;;) { const next = await this.iterator.next(); if (next.done) return; if (next.value.byteLength) throw refused(); }
  }
}

export const gitSourceTreeRequest = z.strictObject({ sourceId: z.uuid().overwrite(value => value.toLowerCase()).brand<"GitSourceId">(), commit: gitObjectId });
export const gitSourceTreeReceipt = gitSourceTreeRequest.extend({ version: z.literal(1), gitTree: gitObjectId,
  treeDigest: z.string().regex(/^[a-f0-9]{64}$/), manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  entries: z.int().nonnegative().max(32768), bytes: z.int().nonnegative().max(5 * 1024 ** 3),
  metadataBytes: z.int().positive().max(maximumGitSourceMetadataBytes) }).refine(value => value.commit.format === value.gitTree.format);

export function gitSourceTreeReceiptFor(input: { sourceId: z.infer<typeof gitSourceTreeRequest.shape.sourceId>; source: z.infer<typeof gitSourceTree> }) {
  const { sourceId, source } = input;
  return gitSourceTreeReceipt.parse({ version: 1, sourceId, commit: source.commit, gitTree: source.gitTree, treeDigest: source.treeDigest,
    manifestDigest: canonicalDigest(source), entries: source.entries.length, bytes: source.bytes, metadataBytes: Buffer.byteLength(canonical(source)) });
}
