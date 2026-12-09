import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema } from "@birbcrew/client/contract";
import { githubCompactPull, githubPrincipal, githubRepositoryFacts } from "./job-github-contract.ts";

export const recoveryDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const recoveryUuid = z.uuid().overwrite(value => value.toLowerCase());
export const recoveryGitHubReference = z.object({ ref: z.string().startsWith("refs/heads/codex/crew-").max(512),
  object: z.object({ type: z.literal("commit"), sha: z.string().regex(/^[a-f0-9]{40}$/) }) });
export const recoveryGitHubMarker = z.strictObject({ jobId: recoveryUuid, operationId: recoveryUuid });
export const recoveryGitHubPull = z.strictObject({ pull: githubCompactPull,
  marker: recoveryGitHubMarker.nullable(), mentionsOwnership: z.boolean() });
export const recoveryGitHubObservationIdentity = z.object({ repository: githubRepositoryFacts, principal: githubPrincipal });
export const recoveryGitHubObservation = z.strictObject({ repository: githubRepositoryFacts, principal: githubPrincipal,
  branches: z.array(recoveryGitHubReference).max(6400), pulls: z.array(recoveryGitHubPull).max(6400) });

/** Captured evidence is compared with current reads, never used to authorize a
 * write. Missing SQL operations do not imply that a remote effect is absent. */
export const recoveryGitHubExpected = z.strictObject({ repository: githubRepositorySchema,
  repositoryId: z.int().positive().max(Number.MAX_SAFE_INTEGER), principalId: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  jobs: z.array(z.strictObject({ jobId: recoveryUuid, branch: githubBranchSchema,
    commit: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
    pulls: z.array(z.strictObject({ id: z.int().positive(), number: z.int().positive(), operationId: recoveryUuid, contentDigest: recoveryDigest })).max(100) }))
    .max(1024).refine(jobs => new Set(jobs.map(job => job.jobId)).size === jobs.length)
    .refine(jobs => jobs.every(job => job.branch === `codex/crew-${job.jobId}`)) });

export const recoveryGitHubMaxRepositories = 32;
export const recoveryGitHubPlan = z.array(recoveryGitHubExpected).min(1).max(recoveryGitHubMaxRepositories)
  .refine(repositories => new Set(repositories.map(value => `${value.repository.owner}/${value.repository.name}`.toLowerCase())).size === repositories.length);

export const recoveryGitHubIssue = z.strictObject({
  kind: z.enum(["branch", "pull"]),
  identity: z.string().min(1).max(512),
  reason: z.enum(["unknown_or_changed", "missing"]),
  jobIds: z.array(recoveryUuid).max(4),
});

export const recoveryGitHubQuarantinedIssue = recoveryGitHubIssue.extend({
  repository: githubRepositorySchema,
});
export type RecoveryGitHubQuarantinedIssue = z.infer<typeof recoveryGitHubQuarantinedIssue>;

export const recoveryGitHubMaxQuarantinedJobs = 1024;
export const recoveryGitHubMaxAcknowledgedIssues = 12800;
// Upper bound for a single repository's reconciled issues (6400 branches + 6400
// pulls + up to 1024 captured jobs with 1 branch and 100 pulls each); overall
// persistence remains bounded by recoveryGitHubStoredJsonBytes.
export const recoveryGitHubMaxRepoIssues = 12800 + 1024 * 101;
// Conservative compact-JSON limit leaving headroom under the 8 MiB SQL CHECKs
// in 151-recovery-github-review.sql and matching private review/plan file reads.
export const recoveryGitHubStoredJsonBytes = 6 * 1024 ** 2;
export const recoveryGitHubPrivateFileBytes = recoveryGitHubStoredJsonBytes;
export const recoveryGitHubQuarantinedIssues = z.array(recoveryGitHubQuarantinedIssue).max(recoveryGitHubMaxAcknowledgedIssues);
export const recoveryGitHubSharedRepositories = z.array(githubRepositorySchema).max(recoveryGitHubMaxRepositories);
export const recoveryGitHubReviewInput = z.strictObject({
  inventoryDigest: recoveryDigest,
  quarantinedJobs: z.array(recoveryUuid).max(recoveryGitHubMaxQuarantinedJobs).refine(ids => new Set(ids).size === ids.length),
  acknowledgedUnmatchedIssues: recoveryGitHubQuarantinedIssues,
});

function compareCodeUnits(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Locale-independent exact string ordering for quarantined GitHub issues so
 * canonical digest verification never depends on Unicode collation equivalence. */
export function compareRecoveryGitHubIssue(left: RecoveryGitHubQuarantinedIssue, right: RecoveryGitHubQuarantinedIssue) {
  const leftRepo = `${left.repository.owner}/${left.repository.name}`.toLowerCase();
  const rightRepo = `${right.repository.owner}/${right.repository.name}`.toLowerCase();
  return compareCodeUnits(leftRepo, rightRepo) ||
    compareCodeUnits(left.kind, right.kind) ||
    compareCodeUnits(left.identity, right.identity) ||
    compareCodeUnits(left.reason, right.reason) ||
    compareCodeUnits(left.jobIds.join(","), right.jobIds.join(","));
}

export const recoveryGitHubCardSampleLimit = 24;

/** Single attribution rule for unattributed repo-wide issues (jobIds: []) that
 * quarantine every captured job bound to any of the given repositories. */
export function sharedRepositoryIssues(
  unmatched: readonly RecoveryGitHubQuarantinedIssue[],
  repositories: readonly z.infer<typeof githubRepositorySchema>[],
) {
  const names = new Set(repositories.map(repo => `${repo.owner}/${repo.name}`.toLowerCase()));
  return unmatched.filter(issue => issue.jobIds.length === 0 && names.has(`${issue.repository.owner}/${issue.repository.name}`.toLowerCase()));
}

export type SharedRepoIssuePreview = { count: number; sample: RecoveryGitHubQuarantinedIssue[] };

/** Single shared-issue count + bounded sample projection used by both activation
 * precomputation and reopened quarantine cards. */
export function sharedIssuePreview(
  unmatched: readonly RecoveryGitHubQuarantinedIssue[],
  repositories: readonly z.infer<typeof githubRepositorySchema>[],
): SharedRepoIssuePreview {
  const matching = sharedRepositoryIssues(unmatched, repositories).toSorted(compareRecoveryGitHubIssue);
  return { count: matching.length, sample: matching.slice(0, recoveryGitHubCardSampleLimit) };
}
