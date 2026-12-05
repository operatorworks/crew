import { workerTermination } from "./job-operation-contract.ts";
import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { effectsCleanup, cleanupObservations, effectsObservationMatches } from "./job-effects-contract.ts";
import { candidateAttempt } from "./job-candidate-lifecycle.ts";
import { operationEffectDispatch } from "./job-operation-effects.ts";
import { runtimeAttempt } from "./job-runtime-state.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { JobToolProgress } from "./job-tool-progress.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = codingJobKey.extend({ generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid() });
export const recoveryCleanupAttempts = scope.extend({kind:z.literal("recovery_cleanup_attempts"),installationId:z.uuid(),attempts:z.array(runtimeAttempt)})
  .refine(value=>Buffer.byteLength(JSON.stringify(value))<=1024*1024);
export const recoveryCleanupEffects = scope.extend({ kind: z.literal("recovery_cleanup_effects"), version: z.literal(2), installationId: z.uuid(), effects: effectsCleanup })
  .refine(value => value.effects.coverage.scope.jobId === value.jobId && value.effects.coverage.scope.generation === value.generation &&
    value.effects.coverage.identity.installationId === value.installationId && Buffer.byteLength(JSON.stringify(value)) <= 64 * 1024 ** 2);
export const recoveryCleanupArtifact = z.union([recoveryCleanupAttempts, recoveryCleanupEffects]);
export function cleanupRuntimeAttempts(body: z.infer<typeof recoveryCleanupArtifact>) {
  return body.kind === "recovery_cleanup_attempts" ? body.attempts : body.effects.coverage.runtime.registry.attempts.filter(attempt => attempt.jobId === body.jobId);
}
export const recoveryCleanupEvidence = z.strictObject({ installationId: z.uuid(), effects: effectsCleanup });
export const recoveryCleanupRequest = scope.extend({ effects: effectsCleanup });
const preparation = scope.extend({ installationId: z.uuid(), termination: workerTermination,
  attemptsArtifactId: z.uuid(), attemptsDigest: digest, preparedAt: z.iso.datetime() });
export const recoveryCleanupPreparation = preparation.extend({ cleanupDigest: digest })
  .refine(({ cleanupDigest, ...value }) => canonicalDigest(value) === cleanupDigest && value.termination.workerId === value.workerId);
const input = scope.extend({ installationId: z.uuid(), termination: workerTermination, effects: effectsCleanup })
  .refine(value => value.effects.coverage.scope.jobId === value.jobId && value.effects.coverage.scope.generation === value.generation &&
    value.effects.coverage.identity.installationId === value.installationId);

export function validateCandidateCleanup(operation: JobOperation, attempt: z.infer<typeof candidateAttempt>) {
  const dispatch = operationEffectDispatch(operation), phase = attempt.phase;
  if (dispatch.backend !== "allocator" || !effectsObservationMatches(dispatch, { backend: "allocator", attempt }) ||
      !(phase.kind === "completed" || phase.kind === "retired" || (phase.kind === "uncertain" && phase.settlement))) {
    throw new OperationRefused("recovery_required");
  }
}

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
  const { rows: [execution] } = await db.query(`SELECT adoption_id FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND worker_id=$4`,
    [request.ownerId, request.jobId, request.generation, request.workerId]);
  if (!execution || request.effects.coverage.runtime.registry.jobs.find(job => job.jobId === request.jobId)?.adoptionId !== execution.adoption_id) throw new OperationRefused("operation_conflict");
  const seen = new Set<string>();
  const observations = cleanupObservations(request.effects);
  for (const observed of observations) {
    const { attempt } = observed, operation = saved.find(operation => operation.operationId === attempt.operationId);
    if (!operation || seen.has(attempt.operationId) || operation.backend !== observed.backend || attempt.jobId !== request.jobId ||
        attempt.generation !== operation.generation || attempt.attemptId !== operation.attemptId) throw new OperationRefused("recovery_required");
    switch (observed.backend) {
      case "runtime": {
        const attempt = observed.attempt, phase = attempt.phase;
        if (attempt.inputDigest !== operation.inputDigest || attempt.toolKind !== operation.kind || attempt.containerName !== `crew-attempt-${operation.attemptId}` ||
            !(phase.kind === "completed" || phase.kind === "retired" || phase.kind === "cancelled" || (phase.kind === "uncertain" && phase.termination))) throw new OperationRefused("recovery_required");
        break;
      }
      case "broker": {
        const attempt = observed.attempt, phase = attempt.phase;
        if (attempt.ownerId !== operation.ownerId || attempt.inputDigest !== operation.inputDigest || attempt.preparedDigest !== operation.preparedDigest ||
            !(phase.kind === "completed" || phase.kind === "retired" || (phase.kind === "uncertain" && phase.death))) throw new OperationRefused("recovery_required");
        break;
      }
      case "allocator": {
        validateCandidateCleanup(operation, observed.attempt);
        break;
      }
      default: { const exhaustive: never = observed; return exhaustive; }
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
  const body = recoveryCleanupEffects.parse({ kind: "recovery_cleanup_effects", version: 2, ownerId: request.ownerId, jobId: request.jobId, generation: request.generation,
    workerId: request.workerId, installationId: request.installationId, effects: request.effects });
  const record = preparation.parse({ ownerId: request.ownerId, jobId: request.jobId, generation: request.generation,
    workerId: request.workerId, installationId: request.installationId, termination: request.termination,
    attemptsArtifactId: randomUUID(), attemptsDigest: canonicalDigest(body), preparedAt: new Date().toISOString() });
  await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",
    [request.ownerId, request.jobId, record.attemptsArtifactId, codingJson.stringify(body)]);
  for (const { attempt } of observations) await new JobToolProgress().abandon(db, { ownerId: request.ownerId, jobId: request.jobId, operationId: attempt.operationId });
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
