import { z } from "zod";
import type { candidateReceipt } from "./job-candidate-contract.ts";
import { gitObjectId, gitCommitPlan, encodeGitCommit } from "./job-git-objects.ts";
import { gitSourceTreeReceipt } from "./job-git-source-tree.ts";
import { gitConfigurationReceipt } from "./job-git-configuration.ts";
import { gitBundleReceipt } from "./job-git-bundle-contract.ts";
import { githubPrincipal, githubRepositoryFacts, githubIssue, githubPull, githubConversationComment,
  draftPullPlan, conversationCommentPlan, reconcileDraftPull, reconcileConversationComment, githubCompactPull, githubCompactComment,
  githubMetadataPolicy, githubPullBinding, githubCommentBinding, githubRepositoryName, githubTextContentFor, githubPublicationBody } from "./job-github-contract.ts";
import { githubPublicationObservation, githubPublicationReadPlan, githubPublicationDraftPlan, githubPublicationReplyPlan, githubPublicationSummary,
  githubPublicationObservationMatches, githubPublicationWriteObservationMatches } from "./job-github-publication-contract.ts";
import { operationResult } from "./job-operation-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { gitPushRef, type gitPushPlan } from "./job-git-network.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const brokerWorkerFactsBytes = 4 * 1024 ** 2;
const github = { principal: githubPrincipal, repository: githubRepositoryFacts };
const reference = z.string().min(1).max(512);
const sourceEvidence = z.object({sourceTree:gitSourceTreeReceipt.optional(),configuration:gitConfigurationReceipt.optional()});
function configurationMatchesSource(value:z.infer<typeof sourceEvidence>) {
  return !value.configuration || !!value.sourceTree && value.configuration.sourceId === value.sourceTree.sourceId &&
    value.configuration.sourceDigest === value.sourceTree.manifestDigest &&
    canonicalDigest(value.configuration.commit) === canonicalDigest(value.sourceTree.commit) &&
    canonicalDigest(value.configuration.gitTree) === canonicalDigest(value.sourceTree.gitTree);
}
export const brokerWorkerFacts = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fetch"), commit: gitObjectId, ref: reference, bundle: gitBundleReceipt, ...sourceEvidence.shape, jobBranch: z.strictObject({ ref: reference, tip: gitObjectId.nullable() }).optional() })
    .refine(value => canonicalDigest(value.commit) === canonicalDigest(value.bundle.commit) &&
      (!value.jobBranch?.tip || value.jobBranch.tip.format === value.commit.format) &&
      (!value.sourceTree || (canonicalDigest(value.commit) === canonicalDigest(value.sourceTree.commit) && value.sourceTree.sourceId === value.bundle.bundleId)))
    .refine(configurationMatchesSource),
  z.strictObject({ kind: z.literal("commit"), commitId: z.uuid().optional(), commit: gitObjectId, tree: gitObjectId, parent: gitObjectId.nullable(), metadataDigest: digest, manifestDigest: digest, ...sourceEvidence.shape }).refine(configurationMatchesSource),
  z.strictObject({ kind: z.literal("export_bundle"), bundle: gitBundleReceipt }),
  z.strictObject({ kind: z.literal("push"), target: gitObjectId, ref: reference, readback: z.strictObject({ kind: z.literal("verified"), target: gitObjectId, ref: reference }) }),
  z.strictObject({kind:z.literal("push_refused"),baseRef:reference,expectedBase:gitObjectId,observation:z.discriminatedUnion("kind",[
    z.strictObject({kind:z.literal("changed"),tip:gitObjectId.nullable()}),z.strictObject({kind:z.literal("unavailable")}),
  ])}).refine(value=>value.observation.kind === "unavailable" || canonicalDigest(value.observation.tip) !== canonicalDigest(value.expectedBase)),
  z.strictObject({ kind: z.literal("create_draft"), pull: githubPull }),
  z.strictObject({ kind: z.literal("reply"), comment: githubConversationComment }),
  z.strictObject({ kind: z.literal("read_issue"), ...github, issue: githubIssue }),
  z.strictObject({ kind: z.literal("read_pull"), ...github, pull: githubPull }),
  z.strictObject({ kind: z.literal("read_pulls"), ...github, pulls: z.array(githubPull).max(6400) }),
  z.strictObject({ kind: z.literal("read_comments"), ...github, pull: githubPull, comments: z.array(githubConversationComment).max(6400) }),
  z.strictObject({ kind: z.literal("read_failed"), recipe: z.enum(["read_issue", "read_pull", "read_pulls", "read_comments", "read_publication"]), code: z.literal("broker_read_failed") }),
  z.strictObject({ kind: z.literal("read_publication"), observationId: z.uuid(), publication: githubPublicationSummary, observation: githubPublicationObservation }),
  z.strictObject({ kind: z.literal("publication_draft"), pull: githubCompactPull }),
  z.strictObject({ kind: z.literal("publication_reply"), comment: githubCompactComment }),
  z.strictObject({ kind: z.literal("publication_refused"), recipe: z.enum(["publication_draft","publication_reply"]), observation: githubPublicationObservation }),
]).refine(value => Buffer.byteLength(JSON.stringify(value)) <=
  (["read_publication","publication_draft","publication_reply","publication_refused"].includes(value.kind) ? githubMetadataPolicy.compactBytes : brokerWorkerFactsBytes));

export function brokerWorkerResult(facts: z.infer<typeof brokerWorkerFacts>) {
  const text = JSON.stringify(facts), bytes = Buffer.from(text);
  return operationResult.parse({ text: bytes.length <= 32768 ? text : bytes.subarray(0, 32400).toString("utf8") + "\n[Truncated; full facts are retained in the private broker receipt.]",
    isError: facts.kind === "read_failed" || facts.kind === "push_refused" || facts.kind === "publication_refused" });
}
export const brokerWorkerEvidence = z.strictObject({ version: z.literal(1), recipeDigest: digest,
  factsDigest: digest, facts: brokerWorkerFacts }).refine(value => value.factsDigest === canonicalDigest(value.facts));

/** Match retained facts against the original immutable command plan before
 * either accepting a worker reply or adopting a saved completion. */
export function brokerCommitFactsMatch(input: { facts: Extract<z.infer<typeof brokerWorkerFacts>, { kind: "commit" }>;
  plan: z.infer<typeof gitCommitPlan>; candidate: z.infer<typeof candidateReceipt> }) {
  const { facts, plan, candidate } = input;
  return canonicalDigest(facts.commit) === canonicalDigest(encodeGitCommit(plan).id) &&
    canonicalDigest(facts.tree) === canonicalDigest(plan.tree) && canonicalDigest(facts.parent) === canonicalDigest(plan.parent) &&
    facts.metadataDigest === canonicalDigest(plan) && facts.manifestDigest === candidate.manifestDigest &&
    (!facts.sourceTree || (canonicalDigest(facts.sourceTree.commit) === canonicalDigest(facts.commit) &&
      canonicalDigest(facts.sourceTree.gitTree) === canonicalDigest(candidate.gitTree) && facts.sourceTree.treeDigest === candidate.treeDigest &&
      facts.sourceTree.entries === candidate.entries && facts.sourceTree.bytes === candidate.bytes));
}

export function brokerPushFactsMatch(input:{facts:Extract<z.infer<typeof brokerWorkerFacts>,{kind:"push"}>;plan:z.infer<typeof gitPushPlan>}) {
  const {facts,plan} = input, ref = gitPushRef(plan);
  return facts.ref === ref && facts.readback.ref === ref && canonicalDigest(facts.target) === canonicalDigest(plan.target) &&
    canonicalDigest(facts.readback.target) === canonicalDigest(plan.target);
}

export function brokerPublicationFactsMatch(input:{facts:z.infer<typeof brokerWorkerFacts>;plan:z.infer<typeof gitPushPlan>;
  base:{ref:string;commit:z.infer<typeof gitObjectId>}|null}) {
  const {facts,plan,base}=input;
  if (facts.kind === "push") return brokerPushFactsMatch({facts,plan});
  return facts.kind === "push_refused" && base !== null && facts.baseRef === base.ref && canonicalDigest(facts.expectedBase) === canonicalDigest(base.commit);
}

export function brokerMetadataFactsMatch(input: { facts: z.infer<typeof brokerWorkerFacts>; recipe:
  { kind: "create_draft"; plan: z.infer<typeof draftPullPlan> } | { kind: "reply"; plan: z.infer<typeof conversationCommentPlan> } |
  { kind: "read_publication"; plan: z.infer<typeof githubPublicationReadPlan>; observationId: string; publication: z.infer<typeof githubPublicationSummary> } |
  { kind: "publication_draft"; plan: z.infer<typeof githubPublicationDraftPlan> } | { kind: "publication_reply"; plan: z.infer<typeof githubPublicationReplyPlan> } }) {
  const { facts, recipe } = input;
  switch (recipe.kind) {
    case "create_draft": return facts.kind === "create_draft" && reconcileDraftPull(recipe.plan, [facts.pull]).kind === "verified";
    case "reply": return facts.kind === "reply" && reconcileConversationComment(recipe.plan, [facts.comment]).kind === "verified";
    case "read_publication": return facts.kind === "read_failed" ? facts.recipe === recipe.kind : facts.kind === "read_publication" &&
      facts.observationId === recipe.observationId && canonicalDigest(facts.publication) === canonicalDigest(recipe.publication) &&
      githubPublicationObservationMatches(recipe.plan,facts.observation);
    case "publication_draft": case "publication_reply": {
      const plan = recipe.plan;
      if (facts.kind === "publication_refused") {
        const write = recipe.kind === "publication_draft" ? { kind: "draft", plan: recipe.plan } as const : { kind: "reply", plan: recipe.plan } as const;
        const registration = recipe.kind === "publication_draft" ? null :
          { id: recipe.plan.pullId, number: recipe.plan.number, nodeId: recipe.plan.nodeId, repositoryId: recipe.plan.repositoryId };
        return facts.recipe === recipe.kind && githubPublicationObservationMatches({ repository: plan.repository, jobId: plan.jobId,
          head: plan.head, base: plan.base, registration },facts.observation) && !githubPublicationWriteObservationMatches(write,facts.observation);
      }
      if (recipe.kind === "publication_draft") {
        if (facts.kind !== "publication_draft") return false;
        const { pull } = facts, plan = recipe.plan;
        return githubPullBinding(pull,plan.repository) && pull.base.repo?.id === plan.repositoryId && pull.base.ref === plan.base &&
          pull.head.repo?.id === plan.repositoryId && pull.head.repo.full_name.toLowerCase() === githubRepositoryName(plan.repository) &&
          pull.head.ref === plan.head && pull.head.sha === plan.target.hex && pull.user.id === plan.principalId && pull.draft &&
          canonicalDigest(pull.title) === canonicalDigest(githubTextContentFor(plan.title)) &&
          canonicalDigest(pull.body) === canonicalDigest(githubTextContentFor(githubPublicationBody(plan)));
      }
      return facts.kind === "publication_reply" && facts.comment.user.id === plan.principalId &&
        githubCommentBinding(facts.comment,recipe.plan.repository,recipe.plan.number) &&
        canonicalDigest(facts.comment.body) === canonicalDigest(githubTextContentFor(githubPublicationBody(recipe.plan)));
    }
    default: { const exhaustive: never = recipe; return exhaustive; }
  }
}
