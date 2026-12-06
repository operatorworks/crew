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
    const scope = await new JobRecoveryScopes().current(db,operation);
    const facts = scope ? {operation,verifiedResult:result,linkedScope:{artifactId:scope.artifactId,scopeDigest:scope.scopeDigest}} : result ? { operation, verifiedResult: result } : operation;
    const key = { ownerId: operation.ownerId, jobId: operation.jobId, operationId: operation.operationId };
    const readback = operation.kind === "push_commit" ? await new JobOperations().pushReadback(db, key) : null;
    return { result, scope, digest: canonicalDigest(readback ? { evidence: facts,
      readback: { revision: readback.revision, closure: readback.closure, verified: readback.verified } } : facts) };
  }
  async record(db: PoolClient, input: unknown) {
    const { observation, ...key } = codingJobKey.extend({ observation: recoveryObservation }).parse(input);
    const job = await new JobStore().get(db, key.ownerId, key.jobId, true);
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
    const prior = await this.get(db, operation);
    if (prior) {
      if (canonicalDigest(prior) !== canonicalDigest(observation)) throw new OperationRefused("operation_conflict");
      return prior;
    }
    await db.query("INSERT INTO birbcrew_ts.job_recovery_results(owner_id,job_id,operation_id,observation) VALUES($1,$2,$3,$4)", [key.ownerId, key.jobId, operation.operationId, codingJson.stringify(observation)]);
    await new JobToolProgress().abandon(db, { ...key, operationId: operation.operationId });
    return observation;
  }
}
