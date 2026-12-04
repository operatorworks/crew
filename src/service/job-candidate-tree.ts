import { createHash } from "node:crypto";
import { z } from "zod";
import { utf8Text } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { encodeGitBlob, encodeGitTree, gitObjectFormat, gitObjectId } from "./job-git-objects.ts";

export const candidatePath = utf8Text(4096).min(1).refine(value => !value.startsWith("/") && !value.includes("\\") &&
  value.split("/").length <= 64 && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const content = { path: candidatePath, bytes: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER), digest, gitBlob: gitObjectId };
export const candidateEntry = z.discriminatedUnion("kind", [
  z.strictObject({ ...content, kind: z.literal("file"), mode: z.enum(["100644", "100755"]) }),
  z.strictObject({ ...content, kind: z.literal("symlink"), mode: z.literal("120000"), target: utf8Text(4096).min(1) }),
]);
const input = z.strictObject({ format: gitObjectFormat, entries: z.array(candidateEntry).max(32768) }).refine(value => {
  let size = 0;
  for (const entry of value.entries) { size += Buffer.byteLength(JSON.stringify(entry)); if (size > 16 * 1024 * 1024) return false; }
  return true;
});
type Entry = z.infer<typeof candidateEntry>;
type Directory = Map<string, Directory | Entry>;

export class CandidateTreeRefused extends Error {
  constructor() { super("Candidate paths, symbolic links or content identities are inconsistent"); this.name = "CandidateTreeRefused"; }
}
const refused = () => new CandidateTreeRefused();
const portableKey = (value: string) => value.normalize("NFC").toUpperCase();

function safeLinks(entries: Entry[]) {
  const byPath = new Map(entries.map(entry => [portableKey(entry.path), entry]));
  for (const entry of entries) if (entry.kind === "symlink") {
    const pending = entry.path.split("/").reverse(), resolved: string[] = [];
    let expansions = 0, steps = 0;
    while (pending.length) {
      if (++steps > 65536) throw refused();
      const part = pending.pop();
      if (!part || part === ".") continue;
      if (part.toLowerCase() === ".git") throw refused();
      if (part === "..") { if (!resolved.length) throw refused(); resolved.pop(); continue; }
      const target = byPath.get(portableKey([...resolved, part].join("/")));
      if (target?.kind !== "symlink") { resolved.push(part); if (resolved.length > 64) throw refused(); continue; }
      if (++expansions > 64 || target.target.startsWith("/") || target.target.includes("\\")) throw refused();
      pending.push(...target.target.split("/").reverse());
    }
  }
}

/** Git-normalized modes and byte identities, independent of writable workspace
 * permissions and Git object format. No index, config, attributes or ignore rules. */
export function prepareCandidateTree(value: unknown) {
  const parsed = input.parse(value), entries = parsed.entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const root: Directory = new Map();
  const portable = new Map<string, string>();
  for (const entry of entries) {
    const parts = entry.path.split("/");
    for (let count = 1; count <= parts.length; count++) {
      const path = parts.slice(0, count).join("/"), key = portableKey(path), prior = portable.get(key);
      if (prior && prior !== path) throw refused(); portable.set(key, path);
    }
    if (entry.gitBlob.format !== parsed.format) throw refused();
    if (entry.kind === "symlink") {
      const bytes = Buffer.from(entry.target), blob = encodeGitBlob({ format: parsed.format, bytes });
      if (bytes.length !== entry.bytes || canonicalDigest(blob.id) !== canonicalDigest(entry.gitBlob) ||
          createHash("sha256").update(bytes).digest("hex") !== entry.digest) throw refused();
    }
    const [leaf, ...reversed] = entry.path.split("/").reverse();
    let directory = root;
    for (const name of reversed.reverse()) {
      const found = directory.get(name);
      if (found instanceof Map) directory = found;
      else if (found) throw refused();
      else { const child: Directory = new Map(); directory.set(name, child); directory = child; }
    }
    if (directory.has(leaf)) throw refused();
    directory.set(leaf, entry);
  }
  safeLinks(entries);
  const trees: ReturnType<typeof encodeGitTree>[] = [];
  function encode(directory: Directory): ReturnType<typeof encodeGitTree> {
    const tree = encodeGitTree({ format: parsed.format, entries: [...directory].map(([name, value]) => value instanceof Map
      ? { kind: "tree", name, object: encode(value).id }
      : { kind: "blob", name, mode: value.mode, object: value.gitBlob }) });
    trees.push(tree); return tree;
  }
  const gitTree = encode(root).id;
  const treeDigest = canonicalDigest(entries.map(entry => ({ path: entry.path, mode: entry.mode, bytes: entry.bytes, digest: entry.digest })));
  return { entries, gitTree, treeDigest, trees };
}
