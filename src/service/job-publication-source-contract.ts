import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { commitQualificationEvidence } from "./job-commit-contract.ts";
import { gitCommitPlan, encodeGitCommit } from "./job-git-objects.ts";
import { gitSourceTreeReceipt } from "./job-git-source-tree.ts";
import { gitConfigurationReceipt } from "./job-git-configuration.ts";
import { brokerWorkerFacts, brokerCommitFactsMatch } from "./job-broker-facts.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const publicationProducer = z.strictObject({producer:physicalStartTarget.extend({backend:z.literal("broker")}),
  completionDigest:digest,retirementDigest:digest});
export const publicationTree = publicationProducer.extend({sourceTree:gitSourceTreeReceipt,configuration:gitConfigurationReceipt})
  .refine(value => value.sourceTree.sourceId === value.producer.operationId && value.configuration.sourceId === value.producer.operationId &&
    value.configuration.sourceDigest === value.sourceTree.manifestDigest &&
    canonicalDigest(value.configuration.commit) === canonicalDigest(value.sourceTree.commit) &&
    canonicalDigest(value.configuration.gitTree) === canonicalDigest(value.sourceTree.gitTree));
export const publicationCommit = publicationProducer.extend({plan:gitCommitPlan,qualification:commitQualificationEvidence,
  facts:brokerWorkerFacts.options[1].safeExtend({commitId:z.uuid(),sourceTree:gitSourceTreeReceipt,configuration:gitConfigurationReceipt})})
  .refine(value => value.facts.commitId === value.producer.operationId && value.facts.sourceTree.sourceId === value.producer.operationId &&
    value.qualification.freeze.producer.ownerId === value.producer.ownerId && value.qualification.candidate.jobId === value.producer.jobId &&
    value.qualification.freeze.producer.generation <= value.producer.generation &&
    value.qualification.reports.every(report => report.producer.generation <= value.producer.generation) &&
    canonicalDigest(value.facts.commit) === canonicalDigest(encodeGitCommit(value.plan).id) &&
    brokerCommitFactsMatch({facts:value.facts,plan:value.plan,candidate:value.qualification.candidate}));
export const publicationBaseline = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("fetch"),tree:publicationTree}),
  z.strictObject({kind:z.literal("push"),publication:publicationProducer,tree:publicationTree}),
]);
export const publicationSourceSelection = z.strictObject({version:z.literal(1),repository:githubRepositorySchema,
  transport:z.enum(["ssh","https"]),baseRef:githubBranchSchema,bindingRevision:z.int().positive().max(Number.MAX_SAFE_INTEGER),
  authorizationDigest:digest,commit:publicationCommit,baseline:publicationBaseline,remoteBase:publicationTree}).refine(value => {
  const current = value.commit.producer, base = value.baseline.tree.producer;
  return value.commit.qualification.candidate.bindingRevision === value.bindingRevision && current.ownerId === base.ownerId &&
    current.jobId === base.jobId && base.generation <= current.generation && value.remoteBase.producer.ownerId === current.ownerId &&
    value.remoteBase.producer.jobId === current.jobId && value.remoteBase.sourceTree.commit.format === value.commit.facts.commit.format &&
    (value.baseline.kind !== "push" || value.baseline.publication.producer.ownerId === current.ownerId &&
      value.baseline.publication.producer.jobId === current.jobId && value.baseline.publication.producer.generation >= base.generation);
});

/** Metadata publication describes the exact qualified tip already acknowledged
 * as pushed, rather than a qualified commit still ahead of the remote branch. */
export const publishedPublicationSourceSelection = publicationSourceSelection.safeExtend({ baseline: publicationBaseline.options[1] })
  .refine(value => canonicalDigest(value.baseline.tree.sourceTree.commit) === canonicalDigest(value.commit.facts.commit) &&
    canonicalDigest(value.baseline.tree.sourceTree.gitTree) === canonicalDigest(value.commit.facts.tree))
  .brand<"PublishedPublicationSourceSelection">();
