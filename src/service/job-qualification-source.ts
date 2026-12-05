import type { PoolClient } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { prepareCheckoutSource } from "./job-checkout-source.ts";
import { qualificationSourceRequest, qualificationSourceSelection } from "./job-qualification-contract.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "./job-effect-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";

const hold = () => new OperationRefused("operation_conflict");

/** Select immutable SQL facts only. Runtime reads the retained Root bytes
 * after reservation; neither a report nor a caller can supply a candidate. */
export async function prepareQualificationSource(db: PoolClient, input: unknown) {
  const value = qualificationSourceRequest.parse(input);
  await new JobStore().get(db,value.ownerId,value.jobId,true);
  const { rows } = await db.query(`SELECT operation_id FROM birbcrew_ts.job_operations
    WHERE owner_id=$1 AND job_id=$2 AND kind='freeze_candidate'
      AND prepared_json::jsonb->'capture'->>'candidateId'=$3 LIMIT 2`,[value.ownerId,value.jobId,value.candidateId]);
  if (rows.length !== 1) throw hold();
  const operations = new JobOperations(), operationId = z.uuid().parse(rows[0].operation_id);
  const saved = await operations.get(db,{ ownerId: value.ownerId, operationId });
  if (!saved.delivered || saved.kind !== "freeze_candidate" || saved.prepared?.kind !== "freeze_candidate" ||
      saved.generation === null || saved.generation > value.generation) throw hold();
  const current = await prepareCheckoutSource(db,{ ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
    fetchOperationId: saved.prepared.source.source.read.completion.target.operationId });
  if (saved.prepared.source.source.bindingRevision !== current.bindingRevision ||
      saved.prepared.source.source.authorizationDigest !== current.authorizationDigest) throw hold();
  const completion = effectCompletion.parse(saved.state), evidence = completion.evidence;
  if (evidence.backend !== "allocator" || !("kind" in evidence) || completion.result.isError ||
      evidence.receipt.candidateId !== value.candidateId || canonicalDigest(completion.target) !== canonicalDigest(physicalStartTarget.strip().parse(saved)) ||
      evidence.start.instanceId !== current.read.expectedIdentity.instanceId ||
      evidence.start.installationId !== current.read.expectedIdentity.installationId) throw hold();
  operations.validateCompletionEvidence(saved,completion);
  const { rows: [row] } = await db.query(`SELECT effect_result_receipt AS receipt,runtime_result_receipt AS legacy,
      birbcrew_ts.job_physical_start_receipt(operation) AS start FROM birbcrew_ts.job_operations operation
    WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`,[value.ownerId,value.jobId,operationId]);
  if (!row?.receipt || row.legacy !== null || canonicalDigest(row.start) !== canonicalDigest(evidence.start)) throw hold();
  const retirement = effectRetirement.parse(codingJson.read(row.receipt));
  if (!retirementMatchesCompletion(completion,retirement)) throw hold();
  return qualificationSourceSelection.parse({ version: 1, producer: completion.target, completionDigest: canonicalDigest(completion),
    retirementDigest: canonicalDigest(retirement), bindingRevision: current.bindingRevision, authorizationDigest: current.authorizationDigest,
    read: { version: 1, expectedIdentity: current.read.expectedIdentity, scope: current.read.scope, candidate: evidence.receipt } });
}
