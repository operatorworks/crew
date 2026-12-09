import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { gitObjectId } from "./job-git-objects.ts";
import { publicationSourceSelection } from "./job-publication-source-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const comparison = z.object({requiresApproval:z.boolean(),analysis:z.enum(["complete","incomplete"]),digest});
export const workflowPublicationScope = z.strictObject({kind:z.literal("workflow_publication"),version:z.literal(1),
  ownerId:z.string().min(1).max(256),jobId:z.uuid(),repository:githubRepositorySchema,transport:z.enum(["ssh","https"]),
  bindingRevision:z.int().positive().max(Number.MAX_SAFE_INTEGER),authorizationDigest:digest,baseRef:githubBranchSchema,
  branch:githubBranchSchema,expectedOld:gitObjectId.nullable(),baseCommit:gitObjectId,comparisonBase:gitObjectId,target:gitObjectId,
  commitId:z.uuid(),candidateId:z.uuid(),tree:gitObjectId,treeDigest:digest,comparisonDigest:digest,
  requiresApproval:z.boolean(),analysis:z.enum(["complete","incomplete"]),
}).refine(value => value.branch === `codex/crew-${value.jobId}` && value.target.format === value.tree.format &&
  value.baseCommit.format === value.target.format && (value.expectedOld === null || value.expectedOld.format === value.target.format));

export const workflowPublicationAuthority = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("unchanged"),scope:workflowPublicationScope.safeExtend({requiresApproval:z.literal(false)})}),
  z.strictObject({kind:z.literal("approved"),scope:workflowPublicationScope.safeExtend({requiresApproval:z.literal(true)}),
    grantId:z.uuid(),commandId:z.uuid(),receiptDigest:digest}),
]);

export function workflowScopeFor(input: {source:z.infer<typeof publicationSourceSelection>;comparison:unknown}) {
  const source = input.source, checked = comparison.parse(input.comparison), candidate = source.commit.qualification.candidate;
  return workflowPublicationScope.parse({kind:"workflow_publication",version:1,ownerId:source.commit.producer.ownerId,jobId:source.commit.producer.jobId,
    repository:source.repository,transport:source.transport,bindingRevision:source.bindingRevision,authorizationDigest:source.authorizationDigest,
    baseRef:source.baseRef,branch:`codex/crew-${source.commit.producer.jobId}`,
    expectedOld:source.baseline.kind === "fetch" ? null : source.baseline.tree.sourceTree.commit,
    baseCommit:source.remoteBase.sourceTree.commit,comparisonBase:source.baseline.tree.sourceTree.commit,
    target:source.commit.facts.commit,commitId:source.commit.producer.operationId,candidateId:candidate.candidateId,tree:candidate.gitTree,
    treeDigest:candidate.treeDigest,comparisonDigest:checked.digest,requiresApproval:checked.requiresApproval,analysis:checked.analysis});
}

export function workflowScopeMatchesSource(scope:z.infer<typeof workflowPublicationScope>,source:z.infer<typeof publicationSourceSelection>) {
  return canonicalDigest(scope) === canonicalDigest(workflowScopeFor({source,
    comparison:{requiresApproval:scope.requiresApproval,analysis:scope.analysis,digest:scope.comparisonDigest}}));
}
