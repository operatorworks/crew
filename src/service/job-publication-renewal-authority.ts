import type { PoolClient } from "pg";
import type { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { jobOperationDescriptor } from "./job-tool-catalog.ts";
import { publicationRenewalOriginal, publicationRenewalMaterial, publicationRenewalAnchor } from "./job-publication-renewal.ts";
import { publicationRenewalClosedReads, type publicationRenewalScope } from "./job-publication-renewal-contract.ts";
import type { JobOperation } from "./job-operations.ts";

export function publicationRenewalEligible(operation: JobOperation) {
  const saved = publicationRenewalOriginal.safeParse(operation.prepared), descriptor = jobOperationDescriptor(operation.kind);
  return operation.backend === "broker" && saved.success && descriptor.descriptor.ownerLinkedRecovery === "same_scope" &&
    saved.data.descriptorDigest === descriptor.descriptorDigest;
}

/** Preview authority only. Consent delivers the original and creates a child;
 * grant and start validate their own applied/named execution boundaries. */
export async function publicationRenewalOfferCurrent(db: PoolClient, operation: JobOperation, scope: z.infer<typeof publicationRenewalScope>) {
  if (!publicationRenewalEligible(operation) || operation.generation === null || operation.state.kind !== "uncertain" || operation.delivered ||
      operation.ownerId !== scope.ownerId || operation.jobId !== scope.jobId || operation.operationId !== scope.predecessorOperationId ||
      operation.attemptId !== scope.closed.original.attemptId || operation.inputDigest !== scope.inputDigest ||
      operation.preparedDigest !== scope.source.originalPreparedDigest) return false;
  const original = publicationRenewalOriginal.parse(operation.prepared);
  if (canonicalDigest(publicationRenewalMaterial({ original,child:scope.child })) !== scope.source.semanticMaterialDigest ||
      publicationRenewalAnchor(original) !== scope.source.contentAnchor || canonicalDigest(original.source) !== scope.source.sourceDigest) return false;
  const { rows: [admission] } = await db.query(`SELECT 1 FROM birbcrew_ts.coding_jobs job
    JOIN birbcrew_ts.job_executions execution ON execution.owner_id=job.owner_id AND execution.job_id=job.job_id AND execution.generation=$3
    JOIN birbcrew_ts.recovery_control control ON control.singleton
    WHERE job.owner_id=$1 AND job.job_id=$2 AND job.state->>'desired'<>'stopped'
      AND job.state->>'work' NOT IN ('merged','closed_unmerged') AND job.state->'execution'->>'kind'='recovery_required'
      AND job.state->'execution'->>'operationId'=$4 AND execution.state->>'kind'='released'
      AND execution.broker_workspace->'identity'=$5::jsonb AND control.phase='active'
      AND control.installation_id::text=$5::jsonb->>'installationId' AND control.instance_id::text=$5::jsonb->>'instanceId'
      AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations child WHERE child.parent_operation_id=$4::uuid)
      AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_recovery_results result WHERE result.operation_id=$4::uuid)
      AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands command WHERE command.owner_id=$1 AND command.job_id=$2
        AND command.payload->>'kind'='stop' AND command.receipt->'outcome'->>'kind'='admitted')`,
    [scope.ownerId,scope.jobId,operation.generation,scope.predecessorOperationId,scope.root.identity]);
  if (!admission) return false;
  await db.query("SAVEPOINT publication_offer_current");
  try {
    const { rows: [facts] } = await db.query(`SELECT birbcrew_ts.job_publication_closed_reads(operation) AS closed,
      birbcrew_ts.job_publication_renewal_source(operation.owner_id,operation.operation_id) AS source
      FROM birbcrew_ts.job_operations operation WHERE operation.owner_id=$1 AND operation.operation_id=$2`,[scope.ownerId,scope.predecessorOperationId]);
    if (!facts || canonicalDigest(publicationRenewalClosedReads.parse(codingJson.read(facts.closed))) !== canonicalDigest(scope.closed) ||
        canonicalDigest(codingJson.read(facts.source)) !== scope.source.sourceDigest) return false;
    if (original.kind !== "push_commit") await db.query("SELECT birbcrew_ts.job_publication_renewal_context($1,$2)",[scope.ownerId,scope.predecessorOperationId]);
    return true;
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT publication_offer_current");
    if (error instanceof Error && "code" in error && (error.code === "23514" || error.code === "55000")) return false;
    throw error;
  } finally { await db.query("RELEASE SAVEPOINT publication_offer_current"); }
}
