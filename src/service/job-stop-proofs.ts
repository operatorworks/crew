import type { PoolClient } from "pg";
import { z } from "zod";
import { jobActionSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobStore, jobRestoreQuarantined } from "./job-store.ts";
import { OperationRefused } from "./job-operations.ts";
import { effectsCleanup } from "./job-effects-contract.ts";
import { recoveryCleanupPreparation } from "./job-recovery-cleanups.ts";

const scope = codingJobKey.extend({ generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid() });
const legacyStopProof = scope.extend({ commandId: z.uuid(), installationId: z.uuid(), observedAt: z.iso.datetime(), noDescendants: z.literal(true), runtimeDigest: z.string().regex(/^[a-f0-9]{64}$/) });
export const jobStopProof = z.union([legacyStopProof, legacyStopProof.extend({ version: z.literal(2), effectsDigest: z.string().regex(/^[a-f0-9]{64}$/) })]);
export type JobStopProof = z.infer<typeof jobStopProof>;

/** The caller holds the model worker's kernel scope and supplies a successful
 * runtime terminate acknowledgment. Container death never proves model death;
 * the existing scoped release still has to establish that independently. */
export class JobStopProofs {
  private readonly jobs = new JobStore();
  async consent(db: PoolClient, input: unknown) {
    const key = codingJobKey.parse(input), job = await this.jobs.get(db, key.ownerId, key.jobId, true);
    if (job.desired !== "stopped") return null;
    let targetOperationId: string;
    if (job.execution.kind === "recovery_required") {
      targetOperationId = job.execution.operationId;
    } else if (job.execution.kind === "stopping") {
      // A resolved restore quarantine with an unreleased execution transitions
      // to `stopping`; honor its applied Stop consent only when no active
      // quarantine exists and this quarantine Stop is the latest applied
      // recovery resolution (not superseded by a subsequent local adoption).
      if (await jobRestoreQuarantined(db, key.jobId)) return null;
      const { rows: [resolved] } = await db.query<{ quarantineId: string; commandId: string }>(`SELECT quarantine_id AS "quarantineId",resolution_command_id AS "commandId"
        FROM birbcrew_ts.job_restore_quarantines
        WHERE owner_id=$1 AND job_id=$2 AND resolved_at IS NOT NULL AND superseded_at IS NULL
        ORDER BY resolved_at DESC LIMIT 1`, [key.ownerId, key.jobId]);
      if (!resolved) return null;
      const { rows: [latestResolve] } = await db.query<{ command_id: string }>(`SELECT command_id FROM birbcrew_ts.job_commands
        WHERE owner_id=$1 AND job_id=$2 AND payload->>'kind'='resolveRecovery' AND receipt->'outcome'->>'kind'='applied'
        ORDER BY admission_sequence DESC LIMIT 1`, [key.ownerId, key.jobId]);
      if (!latestResolve || latestResolve.command_id !== resolved.commandId) return null;
      targetOperationId = resolved.quarantineId;
    } else {
      return null;
    }
    const { rows: [row] } = await db.query<{ payload: unknown; command_id: string }>(
      `SELECT payload,command_id FROM birbcrew_ts.job_commands
       WHERE owner_id=$1 AND command_id=birbcrew_ts.job_retained_stop_command($1,$2,$3)`,
      [key.ownerId, key.jobId, targetOperationId]);
    if (!row) return null;
    const action = jobActionSchema.parse(row.payload);
    if (action.kind !== "resolveRecovery" || action.disposition !== "retain_uncertainty_and_stop" || action.operationId !== targetOperationId) throw new OperationRefused("operation_conflict");
    return z.uuid().parse(row.command_id);
  }
  /** Accept a previously recorded Stop proof for this exact job/generation/worker
   * when current Stop consent exists and either matches the proof directly or the
   * proof was recorded under a resolved/superseded quarantine Stop (or the prior
   * local recovery target displaced by that quarantine) for the same job. */
  async proofMatchesConsent(db: PoolClient, key: { ownerId: string; jobId: string }, saved: JobStopProof, currentCommandId: string | null) {
    if (!currentCommandId) return false;
    if (saved.commandId === currentCommandId) return true;
    const { rowCount } = await db.query(
      `SELECT 1 FROM birbcrew_ts.job_restore_quarantines q
       WHERE q.owner_id=$1 AND q.job_id=$2
         AND (q.resolved_at IS NOT NULL OR q.superseded_at IS NOT NULL)
         AND (
           birbcrew_ts.job_retained_stop_command($1,$2,q.quarantine_id)=$3
           OR (
             q.prior_execution->>'kind'='recovery_required'
             AND birbcrew_ts.job_retained_stop_command($1,$2,(q.prior_execution->>'operationId')::uuid)=$3
           )
         )
       LIMIT 1`, [key.ownerId, key.jobId, saved.commandId]);
    return (rowCount ?? 0) > 0;
  }
  async get(db: PoolClient, input: unknown) {
    const value = scope.parse(input); await this.jobs.get(db, value.ownerId, value.jobId);
    const { rows: [row] } = await db.query("SELECT record FROM birbcrew_ts.job_stop_proofs WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND worker_id=$4", [value.ownerId, value.jobId, value.generation, value.workerId]);
    return row ? jobStopProof.parse(row.record) : null;
  }
  async record(db: PoolClient, input: unknown) {
    const { effects, ...value } = scope.extend({ commandId: z.uuid(), installationId: z.uuid(), noDescendants: z.literal(true), effects: effectsCleanup }).parse(input);
    if (effects.coverage.scope.jobId !== value.jobId || effects.coverage.scope.generation !== value.generation || effects.coverage.identity.installationId !== value.installationId) throw new OperationRefused("operation_conflict");
    const attempts = effects.coverage.runtime.registry.attempts.filter(attempt => attempt.jobId === value.jobId);
    await this.jobs.get(db, value.ownerId, value.jobId, true);
    const commandId = await this.consent(db, { ownerId: value.ownerId, jobId: value.jobId });
    if (commandId !== value.commandId) throw new OperationRefused("operation_conflict");
    for (const attempt of attempts) {
      const phase = attempt.phase;
      if (attempt.jobId !== value.jobId || attempt.generation > value.generation ||
          !(phase.kind === "completed" || phase.kind === "retired" || phase.kind === "cancelled" || (phase.kind === "uncertain" && phase.termination))) throw new OperationRefused("recovery_required");
    }
    const prior = await this.get(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId });
    if (prior) {
      if (prior.installationId !== value.installationId || prior.commandId !== value.commandId) throw new OperationRefused("operation_conflict");
      return prior;
    }
    const { rows: [execution] } = await db.query(`SELECT generation::float8 AS generation,worker_id,adoption_id,state->>'kind' AS phase,state->'cleanup' AS cleanup
      FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 ORDER BY generation DESC LIMIT 1 FOR UPDATE`, [value.ownerId, value.jobId]);
    if (!execution || execution.generation !== value.generation || execution.worker_id !== value.workerId) throw new OperationRefused("stale_generation");
    if (effects.coverage.runtime.registry.jobs.find(job => job.jobId === value.jobId)?.adoptionId !== execution.adoption_id) throw new OperationRefused("operation_conflict");
    let cleanupDigest: string | null = null;
    if (execution.phase !== "active") {
      const cleanup = recoveryCleanupPreparation.safeParse(execution.cleanup);
      if (execution.phase !== "released" || !cleanup.success || cleanup.data.installationId !== value.installationId ||
          !(await db.query("SELECT 1 FROM birbcrew_ts.job_recovery_cleanups WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND worker_id=$4 AND record=$5::jsonb",
            [value.ownerId, value.jobId, value.generation, value.workerId, JSON.stringify(cleanup.data)])).rowCount) throw new OperationRefused("recovery_required");
      cleanupDigest = cleanup.data.cleanupDigest;
    }
    const saved = jobStopProof.parse({ ...value, version: 2, effectsDigest: effects.evidenceDigest, observedAt: new Date().toISOString(), runtimeDigest: canonicalDigest({ scope: value, attempts,
      ...(cleanupDigest ? { cleanupDigest } : {}) }) });
    await db.query("INSERT INTO birbcrew_ts.job_stop_proofs(owner_id,job_id,generation,worker_id,resolution_command_id,record) VALUES($1,$2,$3,$4,$5,$6)",
      [value.ownerId, value.jobId, value.generation, value.workerId, value.commandId, JSON.stringify(saved)]);
    return saved;
  }
}
