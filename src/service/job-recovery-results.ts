import { effectCompletion } from "./job-effect-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { containerCompletion } from "./job-operation-contract.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { runtimeWorkspaceAttempt } from "./job-runtime-state.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobRecoveryScopes } from "./job-recovery-scopes.ts";
import { codingJson } from "./coding-json.ts";
import { JobToolProgress } from "./job-tool-progress.ts";
import { publicationReadbackCompletion } from "./job-publication-readback-contract.ts";
import { operationInspection, restoredHistorySource } from "./job-restored-history-contract.ts";
import { operationEffectCompletion } from "./job-operation-effects.ts";
import { jobSourceEvidence } from "./job-source-result-contract.ts";
import { acceptedRestore } from "./recovery-acceptance-contract.ts";

const completed = runtimeWorkspaceAttempt.extend({ phase: containerCompletion });
const recoveryObservation = z.union([completed, effectCompletion]);
export function recoveryResultFacts(input: z.infer<typeof recoveryObservation>) {
  return "version" in input ? { ...input.target, result: input.result } : { ...input, result: input.phase.result };
}

/** Private runtime readback, retained for an explicit owner decision. Recording
 * evidence neither completes the logical operation nor authorizes dispatch. */
export class JobRecoveryResults {
  async get(db: PoolClient, operation: JobOperation) {
    const { rows: [row] } = await db.query("SELECT observation FROM birbcrew_ts.job_recovery_results WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3", [operation.ownerId, operation.jobId, operation.operationId]);
    return row ? recoveryObservation.parse(codingJson.read(row.observation)) : null;
  }
  async evidence(db: PoolClient, operation: JobOperation) {
    const result = await this.get(db, operation);
    const { rows: [source] } = await db.query(`SELECT source_evidence,
      birbcrew_ts.job_source_digest(birbcrew_ts.job_source_review_material(o)) AS digest,
      COALESCE(birbcrew_ts.job_source_adoption_current(o,r.source_evidence),false)
        AND birbcrew_ts.job_source_adoption_supported(o,r.observation) AS adoptable
      FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.job_recovery_results r USING(operation_id)
      WHERE o.owner_id=$1 AND o.operation_id=$2 AND r.source_evidence IS NOT NULL`, [operation.ownerId, operation.operationId]);
    if (source) {
      jobSourceEvidence.parse(codingJson.read(source.source_evidence));
      return { result, scope: null, digest: z.string().regex(/^[a-f0-9]{64}$/).parse(source.digest), adoptable: source.adoptable === true };
    }
    const { rows: [requirement] } = await db.query(`SELECT birbcrew_ts.job_result_requires_source(o) AS required,c.accepted_restore_key AS key
      FROM birbcrew_ts.job_operations o CROSS JOIN birbcrew_ts.recovery_control c WHERE o.owner_id=$1 AND o.operation_id=$2 AND c.singleton`,
      [operation.ownerId, operation.operationId]);
    if (requirement?.required === true) return { result, scope: null, adoptable: false,
      digest: canonicalDigest({ operation, verifiedResult: result, sourceRequired: { acceptanceKey: z.string().parse(requirement.key) } }) };
    const scope = await new JobRecoveryScopes().current(db,operation);
    const facts = scope ? {operation,verifiedResult:result,linkedScope:{artifactId:scope.artifactId,scopeDigest:scope.scopeDigest}} : result ? { operation, verifiedResult: result } : operation;
    const key = { ownerId: operation.ownerId, jobId: operation.jobId, operationId: operation.operationId };
    const readback = operation.backend === "broker" ? await new JobOperations().pushReadback(db, key) : null;
    return { result, scope, adoptable: result !== null, digest: canonicalDigest(readback ? { evidence: facts,
      readback: { revision: readback.revision, closure: readback.closure, verified: readback.verified } } : facts) };
  }
  async record(db: PoolClient, input: unknown) {
    const value = z.union([codingJobKey.extend({ operationId: z.uuid(), inspection: operationInspection }),
      codingJobKey.extend({ observation: recoveryObservation })]).parse(input);
    const key = codingJobKey.parse({ ownerId: value.ownerId, jobId: value.jobId });
    const job = await new JobStore().get(db, key.ownerId, key.jobId, true);
    let inspection: z.infer<typeof operationInspection> | undefined, observation: z.infer<typeof recoveryObservation>;
    if ("inspection" in value) {
      inspection = value.inspection;
      const operation = await new JobOperations().get(db, { ownerId: key.ownerId, operationId: value.operationId });
      if (operation.jobId !== key.jobId) throw new OperationRefused("operation_conflict");
      const completion = operationEffectCompletion(operation, inspection.observation);
      if (!completion) return null;
      observation = inspection.observation.backend === "runtime" && !("version" in inspection.observation.attempt) ?
        completed.parse(inspection.observation.attempt) : recoveryObservation.parse(completion);
    } else observation = value.observation;
    const facts = recoveryResultFacts(observation);
    if (job.execution.kind !== "recovery_required" || job.execution.operationId !== facts.operationId) throw new OperationRefused("operation_conflict");
    const operation = await new JobOperations().recoveryAttempt(db, { ...key, generation: facts.generation, operationId: facts.operationId, attemptId: facts.attemptId });
    if (operation.delivered || !["dispatched", "uncertain"].includes(operation.state.kind) || facts.jobId !== key.jobId ||
        operation.generation !== facts.generation || operation.inputDigest !== facts.inputDigest ||
        ("version" in observation ? canonicalDigest(observation.target) !== canonicalDigest(physicalStartTarget.strip().parse(operation)) :
          operation.kind !== observation.toolKind || operation.backend !== "runtime" || observation.containerName !== `crew-attempt-${operation.attemptId}`)) throw new OperationRefused("operation_conflict");
    if ("version" in observation) {
      new JobOperations().validateCompletionEvidence(operation, observation);
      if (observation.version !== 2) {
        const journal = await new JobOperations().pushReadback(db, { ownerId: operation.ownerId, jobId: operation.jobId, operationId: operation.operationId });
        const selected = journal && publicationReadbackCompletion(journal, observation.evidence.read);
        if (!selected || canonicalDigest(selected) !== canonicalDigest(observation)) throw new OperationRefused("operation_conflict");
      }
    }
    let source: z.infer<typeof jobSourceEvidence> | null = null;
    if (inspection?.kind === "restored") {
      const { rows: [row] } = await db.query(`SELECT c.accepted_restore_key AS key,r.accepted_restores->c.accepted_restore_key AS record
        FROM birbcrew_ts.recovery_control c JOIN birbcrew_ts.recovery_runs r ON r.accepted_restores ? c.accepted_restore_key WHERE c.singleton`);
      if (!row) throw new OperationRefused("recovery_required");
      const accepted = acceptedRestore.parse(row.record);
      if (accepted.history.kind !== "bound" || canonicalDigest(restoredHistorySource.strip().parse(accepted.history.binding.imported)) !== canonicalDigest(inspection.source))
        throw new OperationRefused("recovery_required");
      const floor = accepted.history.binding.imported.floors.find(floor => floor.jobId === operation.jobId);
      source = jobSourceEvidence.parse({ version: 1, acceptanceKey: row.key, original: inspection, importDigest: accepted.history.binding.importDigest, floor });
    }
    const { rows: [prior] } = await db.query("SELECT observation,source_evidence FROM birbcrew_ts.job_recovery_results WHERE operation_id=$1 FOR UPDATE", [operation.operationId]);
    if (prior) {
      if (canonicalDigest(codingJson.read(prior.observation)) !== canonicalDigest(observation) ||
        prior.source_evidence !== null && (!source || canonicalDigest(codingJson.read(prior.source_evidence)) !== canonicalDigest(source)))
        throw new OperationRefused("operation_conflict");
      if (source && prior.source_evidence === null) await db.query("UPDATE birbcrew_ts.job_recovery_results SET source_evidence=$2 WHERE operation_id=$1",
        [operation.operationId, codingJson.stringify(source)]);
      return observation;
    }
    await db.query("INSERT INTO birbcrew_ts.job_recovery_results(owner_id,job_id,operation_id,observation,source_evidence) VALUES($1,$2,$3,$4,$5)",
      [key.ownerId, key.jobId, operation.operationId, codingJson.stringify(observation), source ? codingJson.stringify(source) : null]);
    await new JobToolProgress().abandon(db, { ...key, operationId: operation.operationId });
    return observation;
  }
}
