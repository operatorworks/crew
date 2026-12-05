import type { PoolClient } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { checkoutImport, checkoutInstallationReceipt } from "./job-checkout-contract.ts";
import { checkoutSourceRequest, checkoutSourceSelection } from "./job-checkout-source-contract.ts";
import { prepareCheckoutSource } from "./job-checkout-source.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "./job-effect-contract.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { runtimeCheckoutDispatch, runtimeCheckoutImport } from "./job-runtime-checkout-contract.ts";
import { gitSourceTree, gitSourceTreeReceiptFor } from "./job-git-source-tree.ts";
import { candidateCaptureRequest, candidateTarget } from "./job-candidate-contract.ts";
import { JobStore } from "./job-store.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const candidateSourceRequest = checkoutSourceRequest.omit({ fetchOperationId: true });
export const candidateSourceSelection = z.strictObject({ version: z.literal(1), installation: checkoutInstallationReceipt,
  completionDigest: digest, retirementDigest: digest, source: checkoutSourceSelection }).refine(value => {
  const { source, installation: { plan } } = value, facts = source.read.completion.evidence.worker.facts;
  return plan.target.jobId === source.read.scope.jobId && plan.target.generation <= source.read.scope.generation &&
    plan.bindingRevision === source.bindingRevision && value.installation.installationId === source.read.expectedIdentity.installationId &&
    canonicalDigest(plan.imported.source) === canonicalDigest(facts.sourceTree) && canonicalDigest(plan.imported.bundle) === canonicalDigest(facts.bundle);
});
const hold = () => new OperationRefused("operation_conflict");

/** SQL selection only. The caller reads the selected Root artifact outside the
 * transaction, then repeats this selection when reserving capture. */
export async function prepareCandidateSource(db: PoolClient, input: unknown) {
  const value = candidateSourceRequest.parse(input);
  await new JobStore().get(db, value.ownerId, value.jobId, true);
  const { rows } = await db.query(`SELECT operation_id FROM birbcrew_ts.job_operations
    WHERE owner_id=$1 AND job_id=$2 AND kind='checkout_repository'
      AND (state->>'kind' IN ('reserved','dispatched','uncertain') OR state->'evidence'->'outcome'->>'kind'='installed')`, [value.ownerId, value.jobId]);
  // A second installation or an unresolved checkout cannot silently select a
  // different parent. No ordering heuristic can prove which workspace survived.
  if (rows.length !== 1) throw hold();
  const operationId = z.uuid().parse(rows[0].operation_id), saved = await new JobOperations().get(db, { ownerId: value.ownerId, operationId });
  if (!saved.delivered || saved.kind !== "checkout_repository" || saved.prepared?.kind !== "checkout_repository" || saved.generation === null || saved.generation > value.generation) throw hold();
  const completion = effectCompletion.parse(saved.state), evidence = completion.evidence;
  if (evidence.backend !== "runtime" || !("kind" in evidence) || evidence.outcome.kind !== "installed" || completion.result.isError) throw hold();
  if (canonicalDigest(completion.target) !== canonicalDigest(physicalStartTarget.strip().parse(saved))) throw hold();
  const dispatch = runtimeCheckoutDispatch.parse({ ...completion.target, request: saved.input, prepared: saved.prepared });
  const installation = evidence.outcome.installation;
  if (canonicalDigest(runtimeCheckoutImport(dispatch)) !== canonicalDigest(checkoutImport.strip().parse(installation.plan.imported)) ||
      installation.plan.adoptionId !== saved.prepared.source.read.scope.adoptionId ||
      installation.plan.bindingRevision !== saved.prepared.source.bindingRevision) throw hold();
  const { rows: [row] } = await db.query(`SELECT effect_result_receipt AS receipt, runtime_result_receipt AS legacy,
      birbcrew_ts.job_physical_start_receipt(operation) AS start
    FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`, [value.ownerId, value.jobId, operationId]);
  if (!row?.receipt || row.legacy !== null || canonicalDigest(row.start) !== canonicalDigest(evidence.start)) throw hold();
  const retirement = effectRetirement.parse(codingJson.read(row.receipt));
  if (!retirementMatchesCompletion(completion, retirement)) throw hold();
  const source = await prepareCheckoutSource(db, { ...value, fetchOperationId: dispatch.request.fetchOperationId });
  if (source.authorizationDigest !== saved.prepared.source.authorizationDigest || source.bindingRevision !== saved.prepared.source.bindingRevision ||
      source.read.completion.target.operationId !== saved.prepared.source.read.completion.target.operationId ||
      source.read.completion.evidence.start.instanceId !== evidence.start.instanceId) throw hold();
  return candidateSourceSelection.parse({ version: 1, installation, completionDigest: canonicalDigest(completion), retirementDigest: canonicalDigest(retirement), source });
}

/** Convert the verified broker manifest into capture's trusted tracked list.
 * Public callers supply only explicitly selected new paths and fresh IDs. */
export function candidateCaptureFromSource(input: unknown) {
  const { selection, source, target } = z.strictObject({ selection: candidateSourceSelection, source: gitSourceTree,
    target: candidateTarget.extend({ newPaths: candidateCaptureRequest.shape.newPaths }) }).parse(input);
  const read = selection.source.read, receipt = read.completion.evidence.worker.facts.sourceTree;
  if (target.jobId !== read.scope.jobId || target.generation !== read.scope.generation ||
      canonicalDigest(gitSourceTreeReceiptFor({ sourceId: receipt.sourceId, source })) !== canonicalDigest(receipt)) throw hold();
  return candidateCaptureRequest.parse({ ...target, bindingRevision: selection.source.bindingRevision, parentTreeDigest: source.treeDigest,
    parentGitTree: source.gitTree, format: source.commit.format, tracked: source.entries.map(entry => entry.path) });
}
