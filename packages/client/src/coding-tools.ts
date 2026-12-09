import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema } from "./publication.ts";
import { utf8Text } from "./text.ts";

const unicode = z.string().refine(value => value.isWellFormed(), "Use well-formed Unicode text");
const path = unicode.min(1).max(1024).refine(value =>
  !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") &&
  (value === "." || value.split("/").every(part => part !== "" && part !== "." && part !== "..")), "Use a relative workspace path");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const body = unicode.max(256 * 1024).refine(value => new TextEncoder().encode(value).length <= 256 * 1024, "File input exceeds 256 KiB");
// Git's HFS+ and NTFS metadata aliases: git/utf8.c and git/path.c.
export function isGitMetadataComponent(value: string) {
  const portable = value.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu, "");
  return /^(?:\.git|git~1)[ .]*(?::|$)/i.test(portable);
}
export const candidateSourcePathSchema = utf8Text(4096).min(1).refine(value => !value.startsWith("/") && !value.includes("\\") &&
  value.split("/").length <= 64 && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && !isGitMetadataComponent(part)));
export const workspaceToolRequests = {
  read: z.strictObject({ kind: z.literal("read"), path, offset: z.int().min(0).max(8 * 1024 * 1024).default(0), maxBytes: z.int().min(1).max(16384).default(16384), encoding: z.enum(["utf8", "base64"]).default("utf8") }),
  list: z.strictObject({ kind: z.literal("list"), path: path.default("."), limit: z.int().min(1).max(200).default(200) }),
  search: z.strictObject({ kind: z.literal("search"), path: path.default("."), text: unicode.min(1).max(256), limit: z.int().min(1).max(100).default(100) }),
  write: z.strictObject({ kind: z.literal("write"), path, text: body, expectedDigest: digest.nullable() }),
  patch: z.strictObject({ kind: z.literal("patch"), path, oldText: body.refine(value => value.length > 0), newText: body, expectedDigest: digest }),
  command: z.strictObject({ kind: z.literal("command"), cwd: path.default("."), command: unicode.min(1).max(32768).refine(value => new TextEncoder().encode(value).length <= 32768 && !value.includes("\0")), purpose: z.enum(["inspect", "test", "build", "other"]), timeoutMs: z.int().min(1).max(600000).default(600000) }),
};
export const workspaceToolRequest = z.discriminatedUnion("kind", [workspaceToolRequests.read, ...Object.values(workspaceToolRequests).filter(request => request !== workspaceToolRequests.read)]);
export const workspaceToolKind = z.enum(workspaceToolRequest.options.map(option => option.shape.kind.value));
export type WorkspaceToolRequest = z.infer<typeof workspaceToolRequest>;
const checkName = utf8Text(200).min(1);
export const qualificationCheckSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run"), name: checkName, command: workspaceToolRequests.command.shape.command,
    cwd: workspaceToolRequests.command.shape.cwd.refine(value => value === "." || candidateSourcePathSchema.safeParse(value).success),
    timeoutMs: workspaceToolRequests.command.shape.timeoutMs, outputAdapter: z.literal("external_outputs").default("external_outputs") }),
  z.strictObject({ kind: z.literal("not_run"), name: checkName, reason: utf8Text(4096).min(1) }),
]);
export const publicationToolRequests = {
  read_github_issue: z.strictObject({ kind: z.literal("read_github_issue"), repository: githubRepositorySchema, number: z.int().positive().max(Number.MAX_SAFE_INTEGER) }),
  fetch_repository: z.strictObject({ kind: z.literal("fetch_repository"), repository: githubRepositorySchema, branch: githubBranchSchema, transport: z.enum(["ssh", "https"]) }),
  checkout_repository: z.strictObject({ kind: z.literal("checkout_repository"), fetchOperationId: z.uuid().overwrite(value => value.toLowerCase()) }),
  freeze_candidate: z.strictObject({ kind: z.literal("freeze_candidate"), newPaths: z.array(candidateSourcePathSchema).max(32768)
    .refine(value => new Set(value).size === value.length) }),
  qualify_candidate: z.strictObject({ kind: z.literal("qualify_candidate"), candidateId: z.uuid().overwrite(value => value.toLowerCase()), check: qualificationCheckSchema }),
  commit_candidate: z.strictObject({ kind: z.literal("commit_candidate"), candidateId: z.uuid().overwrite(value => value.toLowerCase()),
    reportIds: z.array(z.uuid().overwrite(value => value.toLowerCase())).min(1).max(32).refine(values => new Set(values).size === values.length),
    message: utf8Text(65536).min(1) }),
  push_commit:z.strictObject({kind:z.literal("push_commit"),commitId:z.uuid().overwrite(value => value.toLowerCase())}),
  read_publication_state: z.strictObject({ kind: z.literal("read_publication_state") }),
  create_draft_pr: z.strictObject({ kind: z.literal("create_draft_pr"), observationId: z.uuid().overwrite(value => value.toLowerCase()),
    title: utf8Text(256).min(1), body: utf8Text(60000) }),
  reply_to_pr: z.strictObject({ kind: z.literal("reply_to_pr"), observationId: z.uuid().overwrite(value => value.toLowerCase()), body: utf8Text(60000) }),
};
export const publicationToolRequest = z.discriminatedUnion("kind", [publicationToolRequests.read_github_issue, publicationToolRequests.fetch_repository,
  publicationToolRequests.checkout_repository, publicationToolRequests.freeze_candidate, publicationToolRequests.qualify_candidate, publicationToolRequests.commit_candidate,publicationToolRequests.push_commit,
  publicationToolRequests.read_publication_state, publicationToolRequests.create_draft_pr, publicationToolRequests.reply_to_pr]);
export const publicationToolKind = z.enum(publicationToolRequest.options.map(option => option.shape.kind.value));
export const codingToolRequests = { ...workspaceToolRequests, ...publicationToolRequests };
export const codingToolRequest = z.discriminatedUnion("kind", [codingToolRequests.read, ...Object.values(codingToolRequests).filter(request => request !== codingToolRequests.read)]);
export type CodingToolRequest = z.infer<typeof codingToolRequest>;
export const codingToolKind = z.enum(codingToolRequest.options.map(option => option.shape.kind.value));
