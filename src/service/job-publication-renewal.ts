import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { qualifiedPushPrepared, publicationDraftPrepared, publicationReplyPrepared } from "./job-broker-contract.ts";
import type { workflowPublicationAuthority } from "./job-workflow-approval-contract.ts";

export const publicationRenewalOriginal = z.union([qualifiedPushPrepared, publicationDraftPrepared, publicationReplyPrepared]);
import { publicationRenewalChild, publicationRenewalClosedReads, brokerPublicationClosedScope, publicationRenewalScope } from "./job-publication-renewal-contract.ts";
import { duplicationWarning } from "./job-recovery-warning.ts";
export { publicationRenewalChild } from "./job-publication-renewal-contract.ts";
type Original = z.infer<typeof publicationRenewalOriginal>;
type Child = z.infer<typeof publicationRenewalChild>;

/** A semantic review has no future generation, nonce or owner-command receipt.
 * Historical producer identities remain part of the exact selected material. */
function materialForOperation(original: Original, operationId: string) {
  switch (original.kind) {
    case "push_commit": {
      const recipe = { ...original.recipe, plan: { ...original.recipe.plan, operationId } };
      switch (original.workflow.kind) {
        case "approved": {
          const kind: "new_owner_workflow_approval" = "new_owner_workflow_approval";
          return { ...original, recipe, workflow: { kind, scope: original.workflow.scope } };
        }
        case "unchanged": return { ...original, recipe };
        default: { const exhaustive: never = original.workflow; return exhaustive; }
      }
    }
    case "create_draft_pr": return { ...original, recipe: { ...original.recipe, plan: { ...original.recipe.plan, operationId } } };
    case "reply_to_pr": return { ...original, recipe: { ...original.recipe, plan: { ...original.recipe.plan, operationId } } };
    default: { const exhaustive: never = original; return exhaustive; }
  }
}

export function publicationRenewalMaterial(input: { original: Original; child: Child }) {
  if (input.child.operationId === input.original.recipe.plan.operationId || input.child.attemptId === input.original.recipe.plan.operationId)
    throw new Error("publication_renewal_identity_conflict");
  return materialForOperation(input.original, input.child.operationId);
}

/** Only the new operation marker and fresh workflow grant vary between edges.
 * No ancestor list or earlier scope is embedded in this flat content anchor. */
export function publicationRenewalAnchor(original: Original) {
  const material = materialForOperation(original, original.recipe.plan.operationId);
  const { operationId: _operationId, ...plan } = material.recipe.plan;
  return canonicalDigest({ ...material, recipe: { ...material.recipe, plan: { ...plan, operationId: { kind: "new_publication_identity" } } } });
}

type Preparation =
  | { kind: "push_commit"; original: z.infer<typeof qualifiedPushPrepared>; child: Child; workflow: z.infer<typeof workflowPublicationAuthority> }
  | { kind: "create_draft_pr"; original: z.infer<typeof publicationDraftPrepared>; child: Child }
  | { kind: "reply_to_pr"; original: z.infer<typeof publicationReplyPrepared>; child: Child };

/** Resolve only the reviewed workflow-authority role. SQL independently proves
 * the fresh applied approval and consumes it for this exact child before use. */
export function preparePublicationRenewal(input: Preparation) {
  const material = publicationRenewalMaterial(input);
  switch (input.kind) {
    case "push_commit": {
      const previous = input.original.workflow, next = input.workflow;
      if (previous.kind !== next.kind || canonicalDigest(previous.scope) !== canonicalDigest(next.scope) ||
          previous.kind === "approved" && next.kind === "approved" &&
          (previous.grantId === next.grantId || previous.commandId === next.commandId)) throw new Error("publication_renewal_workflow_conflict");
      return qualifiedPushPrepared.parse({ ...material, workflow: next });
    }
    case "create_draft_pr": return publicationDraftPrepared.parse(material);
    case "reply_to_pr": return publicationReplyPrepared.parse(material);
    default: { const exhaustive: never = input; return exhaustive; }
  }
}


/** Derive one compact review from independently verified closure. The caller
 * rechecks SQL source/authority before persisting it; this derivation grants
 * neither owner consent nor Root launch permission. */
export function preparePublicationRenewalOffer(input: unknown) {
  const { original,child,closed,root } = z.strictObject({ original: publicationRenewalOriginal, child: publicationRenewalChild,
    closed: publicationRenewalClosedReads, root: brokerPublicationClosedScope }).parse(input);
  if (original.recipe.plan.operationId !== closed.original.operationId || original.recipe.plan.jobId !== closed.original.jobId ||
      canonicalDigest(original) !== closed.original.preparedDigest) throw new Error("publication_renewal_original_conflict");
  const material = publicationRenewalMaterial({ original,child });
  return publicationRenewalScope.parse({ kind: "linked_operation_scope", version: 2, backend: "broker", ownerId: closed.original.ownerId,
    jobId: closed.original.jobId, predecessorOperationId: closed.original.operationId, operationKind: original.kind, child,
    inputDigest: closed.original.inputDigest, cleanupDigest: closed.cleanupDigest,
    source: { originalPreparedDigest: canonicalDigest(original), sourceDigest: canonicalDigest(original.source), semanticMaterialDigest: canonicalDigest(material),
      contentAnchor: publicationRenewalAnchor(original), bindingRevision: original.bindingRevision, authorizationDigest: original.authorizationDigest,
      workspaceLeaseDigest: original.workspaceLeaseDigest }, closed,root,
    workflow: original.kind === "push_commit" && original.workflow.kind === "approved" ? { kind: "approval_required", scope: original.workflow.scope } :
      { kind: "not_required" }, warning: duplicationWarning });
}
