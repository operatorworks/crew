import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { gitObjectId } from "./job-git-objects.ts";
import { githubPrincipal, githubRepositoryFacts, githubCompactPull, githubMetadataPolicy, githubRepositoryName,
  draftPullPlan, conversationCommentPlan } from "./job-github-contract.ts";

const identifier = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const checkCount = z.int().nonnegative().max(32);
export const githubPublicationSummary = z.strictObject({ kind: z.enum(["unpublished","published"]), commitId: z.uuid().nullable(),
  checks: z.strictObject({ passed: checkCount, failed: checkCount, notRun: checkCount, cancelled: checkCount }) })
  .refine(value => (value.kind !== "published" || value.commitId !== null) && Object.values(value.checks).reduce((sum,count) => sum + count,0) <= 32);
export const githubPublicationRegistration = z.strictObject({ id: identifier, number: identifier,
  nodeId: z.string().min(1).max(256), repositoryId: identifier });
export const githubPublicationReadPlan = z.strictObject({ repository: githubRepositorySchema, jobId: z.uuid(),
  head: githubBranchSchema, base: githubBranchSchema, registration: githubPublicationRegistration.nullable() })
  .refine(value => value.head === `codex/crew-${value.jobId}` && value.head !== value.base);
const reference = z.strictObject({ ref: z.string().min(1).max(512), commit: gitObjectId.refine(value => value.format === "sha1") });
export const githubPublicationDraftPlan = draftPullPlan.safeExtend({ baseCommit: reference.shape.commit });
export const githubPublicationReplyPlan = conversationCommentPlan.safeExtend({ baseCommit: reference.shape.commit,
  nodeId: githubPublicationRegistration.shape.nodeId });
export const githubPublicationObservation = z.strictObject({ version: z.literal(1), principal: githubPrincipal,
  repository: githubRepositoryFacts, head: reference.extend({ commit: reference.shape.commit.nullable() }), base: reference,
  pull: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("absent"), count: z.literal(0), scanDigest: digest }),
    z.strictObject({ kind: z.literal("unregistered"), count: identifier.max(6400), scanDigest: digest }),
    z.strictObject({ kind: z.literal("registered"), value: githubCompactPull }),
  ]) }).refine(value => Buffer.byteLength(JSON.stringify(value)) <= githubMetadataPolicy.compactBytes);

/** Remote facts remain observations. The journal separately selects an
 * acknowledged observation and compares its source before allowing a write. */
export function githubPublicationObservationMatches(plan: z.infer<typeof githubPublicationReadPlan>,
  observation: z.infer<typeof githubPublicationObservation>) {
  const name = githubRepositoryName(plan.repository), { repository, pull } = observation;
  if (repository.full_name.toLowerCase() !== name || repository.html_url !== `https://github.com/${repository.full_name}` ||
      observation.head.ref !== `refs/heads/${plan.head}` || observation.base.ref !== `refs/heads/${plan.base}`) return false;
  if (plan.registration === null) return pull.kind !== "registered" &&
    (pull.kind !== "absent" || pull.scanDigest === canonicalDigest([]));
  if (pull.kind !== "registered") return false;
  const expected = plan.registration, actual = pull.value;
  return expected.repositoryId === repository.id && actual.id === expected.id && actual.number === expected.number && actual.node_id === expected.nodeId &&
    actual.base.repo?.id === repository.id && actual.base.repo.full_name.toLowerCase() === name &&
    actual.html_url === `https://github.com/${actual.base.repo.full_name}/pull/${actual.number}`;
}

export function githubPublicationWriteObservationMatches(input:
  { kind: "draft"; plan: z.infer<typeof githubPublicationDraftPlan> } | { kind: "reply"; plan: z.infer<typeof githubPublicationReplyPlan> },
  observation: z.infer<typeof githubPublicationObservation>) {
  const { plan } = input, registration = input.kind === "draft" ? null :
    { id: input.plan.pullId, number: input.plan.number, nodeId: input.plan.nodeId, repositoryId: input.plan.repositoryId };
  if (!githubPublicationObservationMatches({ repository: plan.repository, jobId: plan.jobId, head: plan.head, base: plan.base, registration },observation) ||
      observation.principal.id !== plan.principalId || observation.repository.id !== plan.repositoryId ||
      canonicalDigest(observation.head.commit) !== canonicalDigest(plan.target) || canonicalDigest(observation.base.commit) !== canonicalDigest(plan.baseCommit)) return false;
  if (input.kind === "draft") return observation.pull.kind === "absent";
  if (observation.pull.kind !== "registered") return false;
  const pull = observation.pull.value;
  return pull.head.repo?.id === plan.repositoryId && pull.head.repo.full_name.toLowerCase() === githubRepositoryName(plan.repository) &&
    pull.head.ref === plan.head && pull.head.sha === plan.target.hex && pull.base.ref === plan.base &&
    pull.state === "open" && pull.merged_at === null;
}
