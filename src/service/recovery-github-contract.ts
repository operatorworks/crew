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

export const recoveryGitHubPlan = z.array(recoveryGitHubExpected).min(1).max(32)
  .refine(repositories => new Set(repositories.map(value => `${value.repository.owner}/${value.repository.name}`)).size === repositories.length);

export const recoveryGitHubIssue = z.strictObject({
  kind: z.enum(["branch", "pull"]),
  identity: z.string().min(1).max(512),
  reason: z.enum(["unknown_or_changed", "missing"]),
  jobIds: z.array(recoveryUuid).max(4),
});

export const recoveryGitHubQuarantinedIssue = recoveryGitHubIssue.extend({
  repository: githubRepositorySchema,
});

export const recoveryGitHubMaxQuarantinedJobs = 1024;
export const recoveryGitHubMaxAcknowledgedIssues = 12800;
export const recoveryGitHubPrivateFileBytes = 6 * 1024 ** 2;
export const recoveryGitHubReviewInput = z.strictObject({
  inventoryDigest: recoveryDigest,
  quarantinedJobs: z.array(recoveryUuid).max(recoveryGitHubMaxQuarantinedJobs).refine(ids => new Set(ids).size === ids.length),
  acknowledgedUnmatchedIssues: z.array(recoveryGitHubQuarantinedIssue).max(recoveryGitHubMaxAcknowledgedIssues),
});
