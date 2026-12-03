import { workerTermination } from "./job-operation-contract.ts";
import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { runtimeAttempt } from "./job-runtime-state.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { JobToolProgress } from "./job-tool-progress.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = codingJobKey.extend({ generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid() });
export const recoveryCleanupAttempts = scope.extend({kind:z.literal("recovery_cleanup_attempts"),installationId:z.uuid(),attempts:z.array(runtimeAttempt)})
  .refine(value=>Buffer.byteLength(JSON.stringify(value))<=1024*1024);
export const recoveryCleanupEvidence = z.strictObject({ installationId: z.uuid(), attempts: z.array(runtimeAttempt) });
export const recoveryCleanupRequest = scope.extend({ attempts: z.array(runtimeAttempt) })
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 1024 * 1024, "Cleanup enumeration exceeds its evidence limit");
const preparation = scope.extend({ installationId: z.uuid(), termination: workerTermination,
  attemptsArtifactId: z.uuid(), attemptsDigest: digest, preparedAt: z.iso.datetime() });
export const recoveryCleanupPreparation = preparation.extend({ cleanupDigest: digest })
  .refine(({ cleanupDigest, ...value }) => canonicalDigest(value) === cleanupDigest && value.termination.workerId === value.workerId);
const input = scope.extend({ installationId: z.uuid(), termination: workerTermination, attempts: z.array(runtimeAttempt) })
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 1024 * 1024);

/** Physical evidence for resource release only. This never delivers an unknown
 * result, applies owner consent, or exempts an operation from new-work admission. */
export async function prepareRecoveryCleanup(db: PoolClient, value: unknown) {
  const request = input.parse(value), jobs = new JobStore(), operations = new JobOperations();
  const job = await jobs.get(db, request.ownerId, request.jobId, true);
  if (job.execution.kind !== "recovery_required" || request.termination.workerId !== request.workerId) throw new OperationRefused("recovery_required");
  const { rows } = await db.query<{ operation_id: string }>(`SELECT operation_id FROM birbcrew_ts.job_operations
    WHERE owner_id=$1 AND job_id=$2 AND generation<=$3 ORDER BY operation_id`, [request.ownerId, request.jobId, request.generation]);
  const saved:Awaited<ReturnType<JobOperations["get"]>>[]=[];
  for(const row of rows)saved.push(await operations.get(db,{ownerId:request.ownerId,operationId:row.operation_id}));
  const seen = new Set<string>();
  for (const attempt of request.attempts) {
    const operation = saved.find(operation => operation.operationId === attempt.operationId), phase = attempt.phase;
    if (!operation || seen.has(attempt.operationId) || attempt.jobId !== request.jobId || attempt.generation !== operation.generation ||
        attempt.attemptId !== operation.attemptId || attempt.inputDigest !== operation.inputDigest || attempt.toolKind !== operation.kind ||
        attempt.containerName !== `crew-attempt-${operation.attemptId}` ||
        !(phase.kind === "completed" || phase.kind === "retired" || phase.kind === "cancelled" || (phase.kind === "uncertain" && phase.termination))) {
      throw new OperationRefused("recovery_required");
    }
    seen.add(attempt.operationId);
  }
  if (saved.some(operation => operation.state.kind === "reserved" || operation.state.kind === "dispatched" ||
      (operation.state.kind === "uncertain" && !seen.has(operation.operationId)))) throw new OperationRefused("recovery_required");
  if ((await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`, [request.jobId])).rowCount) {
    throw new OperationRefused("recovery_required");
  }
  if ((await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments WHERE worker_id=$1 AND state->'termination' IS DISTINCT FROM $2::jsonb`,
    [request.workerId, JSON.stringify(request.termination)])).rowCount) throw new OperationRefused("operation_conflict");
  const attempts = [...request.attempts].sort((a, b) => a.operationId.localeCompare(b.operationId));
  const body = recoveryCleanupAttempts.parse({ kind: "recovery_cleanup_attempts", ownerId: request.ownerId, jobId: request.jobId, generation: request.generation,
    workerId: request.workerId, installationId: request.installationId, attempts });
  const record = preparation.parse({ ownerId: request.ownerId, jobId: request.jobId, generation: request.generation,
    workerId: request.workerId, installationId: request.installationId, termination: request.termination,
    attemptsArtifactId: randomUUID(), attemptsDigest: canonicalDigest(body), preparedAt: new Date().toISOString() });
  await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",
    [request.ownerId, request.jobId, record.attemptsArtifactId, codingJson.stringify(body)]);
  for (const attempt of attempts) await new JobToolProgress().abandon(db, { ownerId: request.ownerId, jobId: request.jobId, operationId: attempt.operationId });
  return recoveryCleanupPreparation.parse({ ...record, cleanupDigest: canonicalDigest(record) });
}

export async function finalizeRecoveryCleanup(db: PoolClient, input: unknown) {
  const saved = recoveryCleanupPreparation.parse(input);
  if (!(await db.query(`SELECT 1 FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 AND generation=$3
    AND worker_id=$4 AND state->>'kind'='released' AND state->'cleanup'=$5::jsonb`,
  [saved.ownerId, saved.jobId, saved.generation, saved.workerId, JSON.stringify(saved)])).rowCount) throw new OperationRefused("recovery_required");
  await db.query(`INSERT INTO birbcrew_ts.job_recovery_cleanups(owner_id,job_id,generation,worker_id,record)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(job_id,generation) DO NOTHING`, [saved.ownerId, saved.jobId, saved.generation, saved.workerId, JSON.stringify(saved)]);
  const { rows: [row] } = await db.query("SELECT record FROM birbcrew_ts.job_recovery_cleanups WHERE job_id=$1 AND generation=$2", [saved.jobId, saved.generation]);
  if (canonicalDigest(recoveryCleanupPreparation.parse(row.record)) !== canonicalDigest(saved)) throw new OperationRefused("operation_conflict");
  return saved;
}
