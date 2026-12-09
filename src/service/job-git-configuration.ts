import { createHash } from "node:crypto";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { candidateEntry } from "./job-candidate-tree.ts";
import { GitTreePaths } from "./job-git-tree-paths.ts";
import { gitSourceTree, gitSourceTreeRequest } from "./job-git-source-tree.ts";
import { encodeGitBlob, gitObjectId } from "./job-git-objects.ts";

export const maximumGitConfigurationBytes = 8 * 1024 ** 2;
export const maximumGitConfigurationMetadataBytes = 16 * 1024 ** 2;
const fileEntry = candidateEntry.options[0];
const configurationFile = z.strictObject({ entry: fileEntry,
  content: z.string().max(Math.ceil(maximumGitConfigurationBytes / 3) * 4),
}).refine(value => {
  const bytes = Buffer.from(value.content,"base64");
  return bytes.length === value.entry.bytes && bytes.toString("base64") === value.content &&
    createHash("sha256").update(bytes).digest("hex") === value.entry.digest &&
    canonicalDigest(encodeGitBlob({ format: value.entry.gitBlob.format, bytes }).id) === canonicalDigest(value.entry.gitBlob);
});
const common = z.strictObject({ version: z.literal(1), commit: gitObjectId, gitTree: gitObjectId,
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/) });
export const gitConfiguration = z.discriminatedUnion("kind", [
  common.extend({ kind: z.literal("complete"), files: z.array(configurationFile).max(32768) }),
  common.extend({ kind: z.literal("unavailable"), reason: z.literal("size_limit") }),
]).refine(value => value.commit.format === value.gitTree.format &&
  Buffer.byteLength(canonical(value)) <= maximumGitConfigurationMetadataBytes &&
  (value.kind !== "complete" || value.files.reduce((sum,file) => sum + file.entry.bytes,0) <= maximumGitConfigurationBytes));

/** Include metadata aliases and their actual targets. Dockerfiles are retained
 * for later analysis of local action references, not classified as actions here. */
export function gitConfigurationEntries(source: z.infer<typeof gitSourceTree>) {
  const paths = new GitTreePaths(source), selected = new Map<string,z.infer<typeof fileEntry>>();
  const workflows = paths.resolve(".github/workflows");
  const prefix = workflows.kind === "directory" ? workflows.path === "." ? "" : workflows.path + "/" : null;
  for (const entry of source.entries) {
    const name = entry.path.slice(entry.path.lastIndexOf("/") + 1).toLowerCase();
    if (!(name === "action.yml" || name === "action.yaml" || name.startsWith("dockerfile.") || name.endsWith("dockerfile") ||
        prefix !== null && entry.path.startsWith(prefix) && /\.ya?ml$/i.test(entry.path))) continue;
    const target = paths.resolve(entry.path);
    if (target.kind === "file") selected.set(target.entry.path,fileEntry.parse(target.entry));
  }
  return [...selected.values()].sort((a,b) => Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
}

export async function collectGitConfiguration(source: z.infer<typeof gitSourceTree>,
  read: (entry: z.infer<typeof fileEntry>) => AsyncIterable<Uint8Array>) {
  const common = { version: 1, commit: source.commit, gitTree: source.gitTree, sourceDigest: canonicalDigest(source) };
  const selected = gitConfigurationEntries(source);
  if (selected.reduce((sum,entry) => sum + entry.bytes,0) > maximumGitConfigurationBytes)
    return gitConfiguration.parse({ ...common, kind: "unavailable", reason: "size_limit" });
  const files: z.infer<typeof configurationFile>[] = [];
  for (const entry of selected) {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of read(entry)) {
      bytes += chunk.byteLength;
      if (bytes > entry.bytes) throw new Error("git_configuration_unproven");
      chunks.push(Buffer.from(chunk));
    }
    files.push(configurationFile.parse({ entry, content: Buffer.concat(chunks).toString("base64") }));
  }
  const value = { ...common, kind: "complete", files };
  return gitConfiguration.parse(Buffer.byteLength(canonical(value)) > maximumGitConfigurationMetadataBytes
    ? { ...common, kind: "unavailable", reason: "size_limit" } : value);
}

/** Completeness follows from the verified tree, never a worker's supplied list. */
export function verifyGitConfiguration(source: z.infer<typeof gitSourceTree>, input: unknown) {
  const value = gitConfiguration.parse(input);
  if (value.sourceDigest !== canonicalDigest(source) || canonicalDigest(value.commit) !== canonicalDigest(source.commit) ||
      canonicalDigest(value.gitTree) !== canonicalDigest(source.gitTree) || value.kind === "complete" &&
      canonicalDigest(value.files.map(file => file.entry)) !== canonicalDigest(gitConfigurationEntries(source)))
    throw new Error("git_configuration_unproven");
  return value;
}

export const gitConfigurationReceipt = common.extend({ sourceId: gitSourceTreeRequest.shape.sourceId,
  kind: z.enum(["complete","unavailable"]), digest: z.string().regex(/^[a-f0-9]{64}$/),
  metadataBytes: z.int().positive().max(maximumGitConfigurationMetadataBytes),
}).refine(value => value.commit.format === value.gitTree.format);

export function gitConfigurationReceiptFor(input: { sourceId: z.infer<typeof gitSourceTreeRequest.shape.sourceId>;
  configuration: z.infer<typeof gitConfiguration> }) {
  const { sourceId, configuration } = input;
  return gitConfigurationReceipt.parse({ version: 1, sourceId, kind: configuration.kind, commit: configuration.commit,
    gitTree: configuration.gitTree, sourceDigest: configuration.sourceDigest, digest: canonicalDigest(configuration),
    metadataBytes: Buffer.byteLength(canonical(configuration)) });
}
