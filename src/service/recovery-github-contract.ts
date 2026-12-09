import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema } from "@birbcrew/client/contract";
import { githubCompactPull, githubPrincipal, githubRepositoryFacts } from "./job-github-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const recoveryGitHubReference = z.object({ ref: z.string().startsWith("refs/heads/codex/crew-").max(512),
  object: z.object({ type: z.literal("commit"), sha: z.string().regex(/^[a-f0-9]{40}$/) }) });
export const recoveryGitHubMarker = z.strictObject({ jobId: z.uuid(), operationId: z.uuid() });
const observedReply = z.strictObject({ id: z.int().positive(), marker: recoveryGitHubMarker.nullable(), contentDigest: digest });
export const recoveryGitHubPull = z.strictObject({ pull: githubCompactPull,
  marker: recoveryGitHubMarker.nullable(), mentionsOwnership: z.boolean(), replies: z.array(observedReply).max(6400) });
export const recoveryGitHubObservation = z.strictObject({ repository: githubRepositoryFacts, principal: githubPrincipal,
  branches: z.array(recoveryGitHubReference).max(6400), pulls: z.array(recoveryGitHubPull).max(6400) });

/** Captured evidence is compared with current reads, never used to authorize a
 * write. Missing SQL operations do not imply that a remote effect is absent. */
export const recoveryGitHubExpected = z.strictObject({ repository: githubRepositorySchema,
  repositoryId: z.int().positive().max(Number.MAX_SAFE_INTEGER), principalId: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  jobs: z.array(z.strictObject({ jobId: z.uuid(), branch: githubBranchSchema,
    commit: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
    pulls: z.array(z.strictObject({ id: z.int().positive(), number: z.int().positive(), operationId: z.uuid(), contentDigest: digest,
      replies: z.array(z.strictObject({ id: z.int().positive(), operationId: z.uuid(), contentDigest: digest }))
        .max(6400).refine(replies => new Set(replies.map(reply => reply.id)).size === replies.length).optional() })).max(100) }))
    .max(1024).refine(jobs => new Set(jobs.map(job => job.jobId)).size === jobs.length)
    .refine(jobs => jobs.every(job => job.branch === `codex/crew-${job.jobId}`))
    .refine(jobs=>{
      const pulls=jobs.flatMap(job=>job.pulls);
      return new Set(pulls.map(pull=>pull.id)).size===pulls.length&&new Set(pulls.map(pull=>pull.number)).size===pulls.length;
    }) });

export const recoveryGitHubPlan = z.array(recoveryGitHubExpected).max(32)
  .refine(repositories => new Set(repositories.map(value => `${value.repository.owner}/${value.repository.name}`)).size === repositories.length);

export const recoveryGitHubResolutionRequest = z.strictObject({
  disposition:z.literal("retain_remote_stop_jobs"), inventoryDigest:digest, plan:recoveryGitHubPlan,
});
