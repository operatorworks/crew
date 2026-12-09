import type { PoolClient } from "pg";
import { z } from "zod";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { qualificationSourceRequest } from "./job-qualification-contract.ts";
import { prepareQualificationSource } from "./job-qualification-source.ts";
import { prepareCommitParent } from "./job-commit-parent.ts";
import { commitQualificationEvidence } from "./job-commit-contract.ts";
import { qualificationStatus } from "./job-qualification-report.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "./job-effect-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";

export const commitSourceRequest = qualificationSourceRequest.extend({ reportIds: publicationToolRequests.commit_candidate.shape.reportIds });
const hold = () => new OperationRefused("operation_conflict");

/** Selects evidence from the sole operation journal under the job lock. A report
 * is a named decision about one immutable candidate, never a workspace test. */
export async function prepareCommitSource(db: PoolClient, input: unknown, purpose: { kind: "reserve" } | { kind: "revalidate"; operationId: string } = { kind: "reserve" }) {
  const value = commitSourceRequest.parse(input), { reportIds, ...candidateRequest } = value;
  const source = await prepareQualificationSource(db, candidateRequest), operations = new JobOperations();
  const { rows } = await db.query(`SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2
    AND kind='qualify_candidate' AND prepared_json::jsonb->'source'->'read'->'candidate'->>'candidateId'=$3`,
  [value.ownerId,value.jobId,value.candidateId]);
  const candidates = new Map<string, JobOperation>();
  for (const row of rows) {
    const operation = await operations.get(db,{ ownerId: value.ownerId, operationId: z.uuid().parse(row.operation_id) });
    if (operation.prepared?.kind !== "qualify_candidate" || operation.generation === null || operation.generation > value.generation ||
        canonicalDigest(operation.prepared.source.read.candidate) !== canonicalDigest(source.read.candidate)) throw hold();
    // An invalid source is a hard hold on this object, even when the caller
    // selects a different report or supplies an explicit Not run decision.
    if (operation.state.kind === "completed") {
      const completion = effectCompletion.parse(operation.state), evidence = completion.evidence;
      if (evidence.backend !== "runtime" || !("report" in evidence)) throw hold();
      operations.validateCompletionEvidence(operation,completion);
      if (qualificationStatus(evidence.report) === "invalid_candidate") throw hold();
    } else if (operation.state.kind === "reserved" || operation.state.kind === "dispatched" || operation.state.kind === "uncertain") throw hold();
    const id = operation.prepared.reportId; if (candidates.has(id)) throw hold(); candidates.set(id, operation);
  }
  const reports = [];
  for (const id of reportIds) {
    const operation = candidates.get(id);
    if (!operation || !operation.delivered || operation.state.kind !== "completed" || operation.prepared?.kind !== "qualify_candidate" ||
        operation.prepared.source.bindingRevision !== source.bindingRevision || operation.prepared.source.authorizationDigest !== source.authorizationDigest ||
        canonicalDigest(operation.prepared.source.read.expectedIdentity) !== canonicalDigest(source.read.expectedIdentity)) throw hold();
    const completion = effectCompletion.parse(operation.state), evidence = completion.evidence;
    if (evidence.backend !== "runtime" || !("report" in evidence) || canonicalDigest(completion.target) !== canonicalDigest(physicalStartTarget.strip().parse(operation))) throw hold();
    const { rows: [row] } = await db.query(`SELECT effect_result_receipt AS receipt,runtime_result_receipt AS legacy,
      birbcrew_ts.job_physical_start_receipt(operation) AS start FROM birbcrew_ts.job_operations operation
      WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`,[value.ownerId,value.jobId,operation.operationId]);
    if (!row?.receipt || row.legacy !== null || canonicalDigest(row.start) !== canonicalDigest(evidence.start)) throw hold();
    const retirement = effectRetirement.parse(codingJson.read(row.receipt));
    if (!retirementMatchesCompletion(completion,retirement) || canonicalDigest(evidence.report.candidate) !== canonicalDigest(source.read.candidate)) throw hold();
    reports.push({ producer: completion.target, reportId: id, completionDigest: canonicalDigest(completion), retirementDigest: canonicalDigest(retirement),
      report: evidence.report, status: qualificationStatus(evidence.report) });
  }
  const qualification = commitQualificationEvidence.parse({ version: 1, candidate: source.read.candidate,
    freeze: { producer: source.producer, completionDigest: source.completionDigest, retirementDigest: source.retirementDigest },
    reports: reports.map(({ status: _status, ...report }) => report) });
  const frozen = await operations.get(db,{ ownerId: value.ownerId, operationId: source.producer.operationId });
  if (frozen.prepared?.kind !== "freeze_candidate") throw hold();
  const { parent } = await prepareCommitParent(db,value,frozen.prepared.source.source,purpose.kind === "revalidate" ? purpose.operationId : null);
  return { version: 1, source, reports, qualification, parent };
}
