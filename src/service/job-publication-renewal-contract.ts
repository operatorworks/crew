import { z } from "zod";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { workflowPublicationScope } from "./job-workflow-approval-contract.ts";
import { duplicationWarning } from "./job-recovery-warning.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { pushReadTarget, pushReadbackJournal, pushReadbackPolicy } from "./job-publication-readback-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const reader = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("revoked"), target: pushReadTarget }),
  z.strictObject({ kind: z.literal("terminal"), target: pushReadTarget, terminalDigest: digest }),
]);
/** Committed logical closure. Root must independently prove its original and
 * every reader dead/absent, including any task not yet stored in its journal. */
export const publicationRenewalClosedReads = z.strictObject({
  version: z.literal(1), original: pushReadTarget.shape.original, originalEvidenceDigest: digest,
  readbackRevision: integer, readbackDigest: digest, readEpoch: integer, installationReadEpoch: integer,
  closure: pushReadbackJournal.shape.closure.unwrap(), cleanupDigest: digest,
  readers: z.array(reader).max(pushReadbackPolicy.maximumProbes),
}).refine(value => new Set(value.readers.map(reader => reader.target.probeId)).size === value.readers.length &&
  value.readers.every(reader => canonicalDigest(reader.target.original) === canonicalDigest(value.original)));

export const brokerPublicationClosedScope = z.strictObject({
  version: z.literal(1), identity: brokerRegistryIdentity, original: pushReadTarget.shape.original,
  originalEvidenceDigest: digest, closureDigest: digest, readerClosureDigest: digest,
  workspaceLeaseDigest: digest, noWritersDigest: digest,
});


const uuid = z.uuid().overwrite(value => value.toLowerCase());
export const publicationRenewalChild = z.strictObject({ operationId: uuid, attemptId: uuid })
  .refine(value => value.operationId !== value.attemptId);
export const publicationRenewalWorkflow = z.discriminatedUnion("kind",[
  z.strictObject({ kind: z.literal("not_required") }),
  z.strictObject({ kind: z.literal("approval_required"), scope: workflowPublicationScope.safeExtend({ requiresApproval: z.literal(true) }) }),
]);
/** An immutable offer pins saved journal material by digest. It contains neither
 * a second full preparation nor future execution/gate authority. */
export const publicationRenewalScope = z.strictObject({
  kind: z.literal("linked_operation_scope"), version: z.literal(2), backend: z.literal("broker"),
  ownerId: z.string().min(1).max(256), jobId: uuid, predecessorOperationId: uuid,
  operationKind: z.enum(["push_commit","create_draft_pr","reply_to_pr"]), child: publicationRenewalChild,
  inputDigest: digest, cleanupDigest: digest,
  source: z.strictObject({ originalPreparedDigest: digest, sourceDigest: digest, semanticMaterialDigest: digest,
    contentAnchor: digest, bindingRevision: integer, authorizationDigest: digest, workspaceLeaseDigest: digest }),
  closed: publicationRenewalClosedReads, root: brokerPublicationClosedScope, workflow: publicationRenewalWorkflow,
  warning: z.literal(duplicationWarning),
}).refine(value => value.ownerId === value.closed.original.ownerId && value.jobId === value.closed.original.jobId &&
  value.predecessorOperationId === value.closed.original.operationId &&
  [value.child.operationId,value.child.attemptId].every(id => id !== value.predecessorOperationId && id !== value.closed.original.attemptId) &&
  value.closed.original.inputDigest === value.inputDigest && value.closed.original.preparedDigest === value.source.originalPreparedDigest &&
  value.cleanupDigest === value.closed.cleanupDigest && canonicalDigest(value.root.original) === canonicalDigest(value.closed.original) &&
  value.root.originalEvidenceDigest === value.closed.originalEvidenceDigest && value.root.closureDigest === canonicalDigest(value.closed) &&
  value.root.workspaceLeaseDigest === value.source.workspaceLeaseDigest &&
  (value.workflow.kind === "not_required" || value.operationKind === "push_commit" && value.workflow.scope.ownerId === value.ownerId &&
    value.workflow.scope.jobId === value.jobId && value.workflow.scope.bindingRevision === value.source.bindingRevision &&
    value.workflow.scope.authorizationDigest === value.source.authorizationDigest) && Buffer.byteLength(JSON.stringify(value)) <= 64*1024);
