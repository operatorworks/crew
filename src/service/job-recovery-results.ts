import { containerCompletion } from "./job-operation-contract.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { runtimeAttempt } from "./job-runtime-state.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobRecoveryScopes } from "./job-recovery-scopes.ts";
import { codingJson } from "./coding-json.ts";
import { JobToolProgress } from "./job-tool-progress.ts";

const completed = runtimeAttempt.extend({ phase: containerCompletion });

/** Private runtime readback, retained for an explicit owner decision. Recording
 * evidence neither completes the logical operation nor authorizes dispatch. */
export class JobRecoveryResults {
  async get(db: PoolClient, operation: JobOperation) {
    const { rows: [row] } = await db.query("SELECT observation FROM birbcrew_ts.job_recovery_results WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3", [operation.ownerId, operation.jobId, operation.operationId]);
    return row ? completed.parse(codingJson.read(row.observation)) : null;
  }
  async evidence(db: PoolClient, operation: JobOperation) {
    const result = await this.get(db, operation);
    const scope = await new JobRecoveryScopes().current(db,operation);
    return { result, scope, digest: canonicalDigest(scope ? {operation,verifiedResult:result,linkedScope:{artifactId:scope.artifactId,scopeDigest:scope.scopeDigest}} : result ? { operation, verifiedResult: result } : operation) };
  }
  async record(db: PoolClient, input: unknown) {
    const { observation, ...key } = codingJobKey.extend({ observation: completed }).parse(input);
    const job = await new JobStore().get(db, key.ownerId, key.jobId, true);
    if (job.execution.kind !== "recovery_required" || job.execution.operationId !== observation.operationId) throw new OperationRefused("operation_conflict");
    const operation = await new JobOperations().recoveryAttempt(db, { ...key, generation: observation.generation, operationId: observation.operationId, attemptId: observation.attemptId });
    if (operation.delivered || !["dispatched", "uncertain"].includes(operation.state.kind) || observation.jobId !== key.jobId ||
        operation.generation !== observation.generation || operation.inputDigest !== observation.inputDigest || operation.kind !== observation.toolKind ||
        observation.containerName !== `crew-attempt-${operation.attemptId}`) throw new OperationRefused("operation_conflict");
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
