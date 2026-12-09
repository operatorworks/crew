import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema, utf8Text } from "@birbcrew/client/contract";
import { githubPrincipal, githubPull, githubConversationComment } from "./job-github-contract.ts";
import { githubPublicationRegistration } from "./job-github-publication-contract.ts";

const identifier = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.iso.datetime();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const url = z.url().max(2048);
const body = utf8Text(256 * 1024);
export const jobWatchReadFailure=z.enum(["github_unavailable","rate_limited","malformed_response","binding","read_limit"]);
export const githubWatchPolicy = Object.freeze({ pages: 64, bytes: 2 * 1024 ** 2, overlapMs: 120_000 });
export const githubWatchBinding = z.strictObject({ repository: githubRepositorySchema, jobId: z.uuid(),
  head: githubBranchSchema, base: githubBranchSchema, registration: githubPublicationRegistration })
  .refine(value => value.head === `codex/crew-${value.jobId}` && value.head !== value.base);
export const githubWatchReview = z.object({ id: identifier, user: githubPrincipal.nullable(), body,
  state: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]),
  submitted_at: timestamp.nullable(), commit_id: sha, html_url: url, pull_request_url: url });
export const githubWatchInlineComment = z.object({ id: identifier, pull_request_review_id: identifier.nullable(),
  user: githubPrincipal.nullable(), body, path: utf8Text(4096), line: identifier.nullable(),
  commit_id: sha, original_commit_id: sha, created_at: timestamp, updated_at: timestamp,
  html_url: url, pull_request_url: url });
export const githubWatchConversation = githubConversationComment.extend({ user: githubPrincipal.nullable() });
export const githubWatchCheck = z.object({ id: identifier, name: utf8Text(1024), head_sha: sha, url, html_url: url,
  app: z.object({ id: identifier }),
  status: z.enum(["queued", "in_progress", "completed", "waiting", "requested", "pending"]),
  conclusion: z.enum(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale", "startup_failure"]).nullable(),
  started_at: timestamp.nullable(), completed_at: timestamp.nullable(),
  output: z.object({ title: utf8Text(64 * 1024).nullable(), summary: body.nullable(), text: body.nullable() }) });
export const githubWatchStatus = z.object({ id: identifier, context: utf8Text(1024),
  state: z.enum(["error", "failure", "pending", "success"]), description: utf8Text(64 * 1024).nullable(),
  target_url: url.nullable(), url, creator: githubPrincipal.nullable(), created_at: timestamp, updated_at: timestamp });
export const githubWatchValidator = z.strictObject({
  etag: z.string().min(1).max(1024).regex(/^[\x20-\x7e]+$/).nullable(),
  lastModified: z.string().min(1).max(256).regex(/^[\x20-\x7e]+$/).nullable(),
});
const page = githubWatchValidator.extend({ path: z.string().startsWith("/repos/").max(4096), link: z.string().max(16384).nullable() });
export const githubWatchPage = z.discriminatedUnion("feed", [
  page.extend({ feed: z.literal("pull"), value: githubPull }),
  page.extend({ feed: z.literal("reviews"), value: z.array(githubWatchReview).max(100) }),
  page.extend({ feed: z.literal("inline"), value: z.array(githubWatchInlineComment).max(100) }),
  page.extend({ feed: z.literal("conversation"), value: z.array(githubWatchConversation).max(100) }),
  page.extend({ feed: z.literal("checks"), totalCount: z.int().nonnegative(), value: z.array(githubWatchCheck).max(100) }),
  page.extend({ feed: z.literal("statuses"), value: z.array(githubWatchStatus).max(100) }),
]);
export const githubWatchCache = z.strictObject({ bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  updatedThrough: timestamp.nullable(), pages: z.array(githubWatchPage).max(1 + 5 * githubWatchPolicy.pages) })
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= githubWatchPolicy.bytes &&
    new Set(value.pages.map(page => page.path)).size === value.pages.length);
export const githubWatchCollectionInput = z.strictObject({ binding: githubWatchBinding, cache: githubWatchCache.nullable() });
export const githubWatchFeeds = z.strictObject({ pull: githubPull,
  reviews: z.array(githubWatchReview).max(6400), inline: z.array(githubWatchInlineComment).max(6400),
  conversation: z.array(githubWatchConversation).max(6400), checks: z.array(githubWatchCheck).max(6400),
  statuses: z.array(githubWatchStatus).max(6400) });
export const jobWatchCollection = z.strictObject({ feeds: githubWatchFeeds, cache: githubWatchCache,
  pollIntervalMs: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER) });
export type GitHubWatchResponse = { status: number; link: string | null; body: unknown;
  etag: string | null; lastModified: string | null; pollIntervalMs: number | null };
export class GitHubWatchRefused extends Error {
  readonly reason: "binding" | "head_changed" | "read_limit" | "cache";
  constructor(reason: GitHubWatchRefused["reason"]) { super(`github_watch_${reason}`); this.reason = reason; }
}
