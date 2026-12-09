import { createHash } from "node:crypto";
import { z } from "zod";
import { utf8Text, isGitMetadataComponent } from "@birbcrew/client/contract";

export const gitObjectFormat = z.enum(["sha1", "sha256"]);
export const gitObjectId = z.discriminatedUnion("format", [
  z.strictObject({ format: z.literal("sha1"), hex: z.string().regex(/^[a-f0-9]{40}$/) }),
  z.strictObject({ format: z.literal("sha256"), hex: z.string().regex(/^[a-f0-9]{64}$/) }),
]).brand<"GitObjectId">();
const name = utf8Text(1024).min(1).refine(value => value !== "." && value !== ".." && !isGitMetadataComponent(value) && !/[\/\\]/.test(value));
const entry = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("blob"), name, mode: z.enum(["100644", "100755", "120000"]), object: gitObjectId }),
  z.strictObject({ kind: z.literal("tree"), name, object: gitObjectId }),
]);
const treeInput = z.strictObject({ format: gitObjectFormat, entries: z.array(entry).max(10000) })
  .refine(value => value.entries.every(entry => entry.object.format === value.format) && new Set(value.entries.map(entry => entry.name)).size === value.entries.length);
const identity = z.strictObject({ name: utf8Text(256).min(1).refine(value => !/[<>\p{Cc}]/u.test(value) && value === value.trim()),
  email: z.string().min(1).max(256).regex(/^[A-Za-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[A-Za-z0-9.-]+$/),
  unixSeconds: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER) });
export const gitCommitPlan = z.strictObject({ format: gitObjectFormat, tree: gitObjectId, parent: gitObjectId.nullable(),
  author: identity, committer: identity, message: utf8Text(65536).min(1) })
  .refine(value => value.tree.format === value.format && (value.parent === null || value.parent.format === value.format));

function object<const Kind extends "blob" | "tree" | "commit">(format: z.infer<typeof gitObjectFormat>, kind: Kind, bytes: Buffer) {
  const hash = createHash(format).update(`${kind} ${bytes.length}\0`).update(bytes).digest("hex");
  return { kind, id: gitObjectId.parse({ format, hex: hash }), bytes };
}

export function encodeGitBlob(input: { format: z.infer<typeof gitObjectFormat>; bytes: Uint8Array }) {
  return object(input.format, "blob", Buffer.from(input.bytes));
}

/** These bytes and identities can be prepared inside SQL without executing Git.
 * The broker must still verify Git's actual imported objects before publication. */
export function encodeGitTree(input: unknown) {
  const value = treeInput.parse(input);
  const entries = value.entries.map(entry => ({ ...entry, order: Buffer.from(entry.name + (entry.kind === "tree" ? "/" : "\0")) }))
    .sort((a, b) => Buffer.compare(a.order, b.order));
  const bytes = Buffer.concat(entries.flatMap(entry => [Buffer.from(`${entry.kind === "tree" ? "40000" : entry.mode} ${entry.name}\0`), Buffer.from(entry.object.hex, "hex")]));
  return object(value.format, "tree", bytes);
}

export function encodeGitCommit(input: unknown) {
  const value = gitCommitPlan.parse(input);
  const person = (kind: "author" | "committer") => {
    const person = value[kind]; return `${kind} ${person.name} <${person.email}> ${person.unixSeconds} +0000\n`;
  };
  const bytes = Buffer.from(`tree ${value.tree.hex}\n${value.parent ? `parent ${value.parent.hex}\n` : ""}${person("author")}${person("committer")}\n${value.message}`);
  return object(value.format, "commit", bytes);
}
