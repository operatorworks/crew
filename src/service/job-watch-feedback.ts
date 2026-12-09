import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { githubWatchBinding, githubWatchFeeds, githubWatchReview, githubWatchInlineComment,
  githubWatchConversation, githubWatchCheck, githubWatchStatus } from "./job-github-watch-contract.ts";

export const watchFeedbackBatchLimit=128;

export const jobWatchFeedbackSource = z.discriminatedUnion("feed", [
  z.strictObject({ feed: z.literal("review"), value: githubWatchReview }),
  z.strictObject({ feed: z.literal("inline"), value: githubWatchInlineComment }),
  z.strictObject({ feed: z.literal("conversation"), value: githubWatchConversation }),
  z.strictObject({ feed: z.literal("check"), value: githubWatchCheck }),
  z.strictObject({ feed: z.literal("status"), value: githubWatchStatus }),
]);
type Source = z.infer<typeof jobWatchFeedbackSource>;
type Classification = "feedback" | "failed_ci" | "informational" | "self_comment";
export type JobWatchFeedback = Readonly<{
  provenance: "untrusted_github";
  bindingDigest: string; headSha: string; externalId: number; contentDigest: string; keyDigest: string;
  updatedAt: string | null; classification: Classification; source: Source;
}>;
const failedConclusions = new Set(["failure", "timed_out", "action_required", "startup_failure"]);

/** Observation eligibility only. SQL separately owns admission, resolution,
 * budgets and owner controls; remote authors never become owner commands. */
export function watchFeedback(binding: z.infer<typeof githubWatchBinding>, feeds: z.infer<typeof githubWatchFeeds>): JobWatchFeedback[] {
  const bindingDigest = canonicalDigest(binding), headSha = feeds.pull.head.sha;
  const marker = new RegExp(`<!-- crew-job:${binding.jobId} crew-operation:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12} -->`);
  const sources: Source[] = [
    ...feeds.reviews.map(value => ({ feed: "review", value }) as const),
    ...feeds.inline.map(value => ({ feed: "inline", value }) as const),
    ...feeds.conversation.map(value => ({ feed: "conversation", value }) as const),
  ];
  // A newer run (including a pending one) supersedes an older failure for the
  // same app/name. Keep all other observations in the provider cache.
  const checks = new Map<string, z.infer<typeof githubWatchCheck>>();
  for (const value of feeds.checks) {
    const key = canonicalDigest({ appId: value.app.id, name: value.name, head: value.head_sha }), prior = checks.get(key);
    if (!prior || value.id > prior.id) checks.set(key, value);
  }
  sources.push(...[...checks.values()].map(value => ({ feed: "check", value }) as const));
  const statuses = new Map<string, z.infer<typeof githubWatchStatus>>();
  for (const value of feeds.statuses) {
    const prior = statuses.get(value.context);
    if (!prior || Date.parse(value.created_at) > Date.parse(prior.created_at) ||
        Date.parse(value.created_at) === Date.parse(prior.created_at) && value.id > prior.id) statuses.set(value.context, value);
  }
  sources.push(...[...statuses.values()].map(value => ({ feed: "status", value }) as const));
  return sources.map(source => {
    let content: object, classification: Classification, updatedAt: string | null;
    switch (source.feed) {
      case "review": {
        const { value } = source;
        content = { body: value.body, state: value.state, commit: value.commit_id };
        classification = value.state === "PENDING" || value.state === "DISMISSED" ? "informational" :
          value.body.trim().length > 0 || value.state === "CHANGES_REQUESTED" ? "feedback" : "informational";
        updatedAt = value.submitted_at;
        if (value.user?.id === feeds.pull.user.id && marker.test(value.body)) classification = "self_comment";
        break;
      }
      case "inline": {
        const { value } = source;
        content = { body: value.body, path: value.path, line: value.line, commit: value.commit_id, originalCommit: value.original_commit_id };
        classification = value.user?.id === feeds.pull.user.id && marker.test(value.body) ? "self_comment" : value.body.trim() ? "feedback" : "informational";
        updatedAt = value.updated_at; break;
      }
      case "conversation": {
        const { value } = source;
        content = { body: value.body };
        classification = value.user?.id === feeds.pull.user.id && marker.test(value.body) ? "self_comment" : value.body.trim() ? "feedback" : "informational";
        updatedAt = value.updated_at; break;
      }
      case "check": {
        const { value } = source;
        content = { name: value.name, appId: value.app.id, head: value.head_sha, status: value.status, conclusion: value.conclusion, output: value.output };
        classification = value.head_sha === headSha && value.status === "completed" && value.completed_at !== null &&
          value.conclusion !== null && failedConclusions.has(value.conclusion) ? "failed_ci" : "informational";
        updatedAt = value.completed_at ?? value.started_at; break;
      }
      case "status": {
        const { value } = source;
        content = { context: value.context, state: value.state, description: value.description, target: value.target_url };
        const url = new URL(value.url);
        classification = url.origin === "https://api.github.com" && !url.search && !url.hash && !url.username && !url.password &&
          url.pathname.toLowerCase() === `/repos/${binding.repository.owner}/${binding.repository.name}/statuses/${headSha}`.toLowerCase() &&
          (value.state === "failure" || value.state === "error") ? "failed_ci" : "informational";
        updatedAt = value.updated_at; break;
      }
    }
    const contentDigest = canonicalDigest(content), externalId = source.value.id;
    return { provenance: "untrusted_github", bindingDigest, headSha, externalId, contentDigest,
      keyDigest: canonicalDigest({ bindingDigest, headSha, feed: source.feed, externalId, contentDigest }), updatedAt, classification, source };
  });
}
