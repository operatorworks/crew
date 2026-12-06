import type { z } from "zod";
import { publicationRecoveryReviewSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerEffectCompletion } from "./job-broker-completion-contract.ts";
import { githubPublicationBody } from "./job-github-contract.ts";
import { qualificationStatus } from "./job-qualification-report.ts";
import { publicationRenewalMaterial, publicationRenewalAnchor, type publicationRenewalOriginal } from "./job-publication-renewal.ts";
import type { publicationRenewalScope } from "./job-publication-renewal-contract.ts";

/** Owner-facing content is derived from pinned saved material. The observation
 * supplies the exact acknowledged account name; no credentialed read runs. */
export function publicationRenewalReview(input: { original: z.infer<typeof publicationRenewalOriginal>;
  scope: z.infer<typeof publicationRenewalScope>; observation: unknown }) {
  const { original,scope } = input, material = publicationRenewalMaterial({ original,child:scope.child });
  if (scope.operationKind !== original.kind || scope.source.originalPreparedDigest !== canonicalDigest(original) ||
      scope.source.sourceDigest !== canonicalDigest(original.source) || scope.source.semanticMaterialDigest !== canonicalDigest(material) ||
      scope.source.contentAnchor !== publicationRenewalAnchor(original)) throw new Error("publication_renewal_review_conflict");
  const source = original.source;
  const common = { version: 1, newOperationId: scope.child.operationId, repository: source.repository, transport: source.transport,
    branch: `codex/crew-${scope.jobId}`, base: source.baseRef, commit: source.commit.facts.commit.hex, commitMessage: source.commit.plan.message,
    tests: source.commit.qualification.reports.map(({ report }) => report.kind === "not_run" ?
      { reportId:report.reportId,name:report.checkName,status:qualificationStatus(report),reason:report.reason } :
      { reportId:report.reportId,name:report.checkName,status:qualificationStatus(report) }),
    workflow: scope.workflow.kind === "not_required" ? { kind: "not_required" } : { kind: "approval_required",
      scopeDigest: canonicalDigest(scope.workflow.scope), analysis: scope.workflow.scope.analysis,
      comparisonBase: scope.workflow.scope.comparisonBase.hex, target: scope.workflow.scope.target.hex } };
  if (original.kind === "push_commit") {
    if (input.observation !== null) throw new Error("publication_renewal_review_conflict");
    return publicationRecoveryReviewSchema.parse({ ...common,publication:{kind:original.kind,
      expectedOld:original.recipe.plan.expectedOld?.hex ?? null,target:original.recipe.plan.target.hex} });
  }
  const read = brokerEffectCompletion.parse(input.observation), facts = read.evidence.worker?.facts;
  if (read.result.isError || canonicalDigest(read) !== original.observation.completionDigest ||
      canonicalDigest(read.target) !== canonicalDigest(original.observation.producer) || facts?.kind !== "read_publication" ||
      facts.observation.principal.id !== original.recipe.plan.principalId || facts.observation.repository.id !== original.recipe.plan.repositoryId)
    throw new Error("publication_renewal_review_conflict");
  const author = { principalId:facts.observation.principal.id,principalLogin:facts.observation.principal.login };
  switch (original.kind) {
    case "create_draft_pr": return publicationRecoveryReviewSchema.parse({ ...common,publication:{kind:original.kind,...author,
      title:original.recipe.plan.title,postedBody:githubPublicationBody({...original.recipe.plan,operationId:scope.child.operationId})} });
    case "reply_to_pr": return publicationRecoveryReviewSchema.parse({ ...common,publication:{kind:original.kind,...author,
      number:original.recipe.plan.number,postedBody:githubPublicationBody({...original.recipe.plan,operationId:scope.child.operationId})} });
    default: { const exhaustive: never = original; return exhaustive; }
  }
}
