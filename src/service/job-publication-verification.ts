import type { z } from "zod";
import type { BrokerGitRepository } from "./job-broker-git.ts";
import type { qualifiedPushPrepared } from "./job-broker-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { compareWorkflowConfiguration } from "./job-workflow-configuration.ts";
import { workflowScopeFor } from "./job-workflow-approval-contract.ts";
import { brokerWorkerFacts } from "./job-broker-facts.ts";
import type { gitPushPlan } from "./job-git-network.ts";
import type { gitObjectId } from "./job-git-objects.ts";

/** Independently repeat configuration analysis inside the gated broker worker
 * before materializing credentials or sending a network operation. */
export async function verifyPublicationSource(git:Pick<BrokerGitRepository,"inspectCommit"|"inspectSourceTree"|"inspectConfiguration">,
  prepared:z.infer<typeof qualifiedPushPrepared>) {
  const {source,workflow} = prepared, committed = source.commit;
  const actual = await git.inspectCommit(committed.plan);
  if (actual.kind !== "verified" || canonicalDigest(actual.commit) !== canonicalDigest(committed.facts.commit))
    throw new Error("publication_commit_unproven");
  const parent = await git.inspectSourceTree(source.baseline.tree.sourceTree), target = await git.inspectSourceTree(committed.facts.sourceTree);
  const remoteBase = await git.inspectSourceTree(source.remoteBase.sourceTree);
  await git.inspectConfiguration({receipt:source.remoteBase.configuration,source:remoteBase});
  const parentConfiguration = await git.inspectConfiguration({receipt:source.baseline.tree.configuration,source:parent});
  const targetConfiguration = await git.inspectConfiguration({receipt:committed.facts.configuration,source:target});
  const comparison = compareWorkflowConfiguration({parent,target,parentConfiguration,targetConfiguration});
  const scope = workflowScopeFor({source,comparison});
  if (canonicalDigest(scope) !== canonicalDigest(workflow.scope)) throw new Error("publication_workflow_scope_unproven");
  return {parent,target,comparison};
}

/** A refusal is retained only before the first call that can send a push. */
export async function publicationPrewriteCheck(git:Pick<BrokerGitRepository,"inspectBranch">,
  input:{plan:z.infer<typeof gitPushPlan>;baseRef:string;expectedBase:z.infer<typeof gitObjectId>},
  credentials:Parameters<BrokerGitRepository["inspectBranch"]>[1]) {
  const {plan,expectedBase}=input,baseRef=`refs/heads/${input.baseRef}`;
  let observed:Awaited<ReturnType<BrokerGitRepository["inspectBranch"]>>;
  try {observed=await git.inspectBranch({jobId:plan.jobId,operationId:plan.operationId,
    repository:plan.repository,transport:plan.transport,branch:input.baseRef},credentials);}
  catch {return brokerWorkerFacts.parse({kind:"push_refused",baseRef,expectedBase,observation:{kind:"unavailable"}});}
  if (observed.ref !== baseRef) throw new Error("publication_base_unproven");
  if (canonicalDigest(observed.tip) !== canonicalDigest(expectedBase))
    return brokerWorkerFacts.parse({kind:"push_refused",baseRef,expectedBase,observation:{kind:"changed",tip:observed.tip}});
  return null;
}
