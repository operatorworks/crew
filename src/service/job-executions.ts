import { repositoryApprovalWaits } from "./job-approval-waits.ts";
import { workerTermination } from "./job-operation-contract.ts";
import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { JobStore } from "./job-store.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { recoveryCleanupEvidence, recoveryCleanupPreparation, recoveryCleanupArtifact, prepareRecoveryCleanup, finalizeRecoveryCleanup } from "./job-recovery-cleanups.ts";
import { effectsCleanup } from "./job-effects-contract.ts";
import { brokerWorkspacePreparation } from "./job-broker-contract.ts";
import { brokerPublicationOwnerAdoption } from "./job-publication-grant-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { parseCodingCheckpoint } from "./pi-coding-state.ts";

const scope = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid() });
const target = scope.extend({ generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid() });
const releasing = z.strictObject({ kind: z.enum(["releasing", "released"]), termination: workerTermination });
const execution = target.extend({ slot: z.int().positive(), adoptionId: z.uuid(), origin:z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("model")}),z.strictObject({kind:z.literal("owner_linked"),operationId:z.uuid()}),
  z.strictObject({kind:z.literal("watch_repair"),watchId:z.uuid(),cycleId:z.uuid()}),
  z.strictObject({kind:z.literal("publication_owner"),operationId:z.uuid(),attemptId:z.uuid(),grantDigest:z.string().regex(/^[a-f0-9]{64}$/)})]), state: z.union([
  z.strictObject({ kind: z.literal("active") }),
  releasing, releasing.extend({ cleanup: recoveryCleanupPreparation }),
  releasing.extend({ kind: z.literal("released"), version: z.literal(2), effects: effectsCleanup }),
  releasing.extend({ kind: z.literal("released"), version: z.literal(2), effects: effectsCleanup, cleanup: recoveryCleanupPreparation }),
]) }).refine(value => (value.state.kind === "active" || value.state.termination.workerId === value.workerId) &&
  (!("cleanup" in value.state) || (value.state.cleanup.ownerId === value.ownerId && value.state.cleanup.jobId === value.jobId &&
    value.state.cleanup.generation === value.generation && value.state.cleanup.workerId === value.workerId &&
    canonicalDigest(value.state.cleanup.termination) === canonicalDigest(value.state.termination))) &&
  (!("effects" in value.state) || (value.state.effects.kind === "quiesced" && value.state.effects.coverage.scope.jobId === value.jobId &&
    value.state.effects.coverage.scope.generation === value.generation)));
export type JobExecution = z.infer<typeof execution>;
export function jobExecutionAdoption(claim:JobExecution) {
  const ordinary={jobId:claim.jobId,previousGeneration:claim.generation-1,adoptionId:claim.adoptionId};
  if(claim.origin.kind!=="publication_owner")return ordinary;
  return brokerPublicationOwnerAdoption.parse({...ordinary,version:2,kind:"publication_owner",ownerId:claim.ownerId,
    workerId:claim.workerId,child:{operationId:claim.origin.operationId,attemptId:claim.origin.attemptId},grantDigest:claim.origin.grantDigest});
}
const columns = `owner_id AS "ownerId",job_id AS "jobId",generation::float8 AS generation,worker_id AS "workerId",adoption_id AS "adoptionId",slot,state,
  CASE WHEN watch_cycle_id IS NOT NULL THEN
    (SELECT jsonb_build_object('kind','watch_repair','watchId',cycle.watch_id,'cycleId',cycle.cycle_id)
      FROM birbcrew_ts.job_watch_cycles cycle WHERE cycle.cycle_id=job_executions.watch_cycle_id)
  WHEN owner_operation_id IS NULL THEN jsonb_build_object('kind','model') ELSE
    (SELECT CASE WHEN operation.backend='broker' THEN jsonb_build_object('kind','publication_owner','operationId',operation.operation_id,
      'attemptId',operation.attempt_id,'grantDigest',operation.linked_permission->>'grantDigest')
    ELSE jsonb_build_object('kind','owner_linked','operationId',operation.operation_id) END FROM birbcrew_ts.job_operations operation
    WHERE operation.owner_id=job_executions.owner_id AND operation.job_id=job_executions.job_id AND operation.operation_id=job_executions.owner_operation_id) END AS origin`;

/** SQL admission only. An existing claim names the same supervised worker; it
 * never authorizes another process launch. Heartbeat expiry cannot free a slot.
 * The supervisor supplies physical worker termination and runtime reconciliation
 * before release; this journal does not manufacture either observation. */
export class JobExecutions {
  private readonly jobs = new JobStore();
  private readonly operations = new JobOperations();
  private async latest(db: PoolClient, value: z.infer<typeof scope>) {
    const { rows: [row] } = await db.query(`SELECT ${columns} FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 ORDER BY generation DESC LIMIT 1`,
      [value.ownerId, value.jobId]);
    return row ? execution.parse({ ...row, state: codingJson.read(row.state) }) : null;
  }
  private async assigned(db: PoolClient, saved: JobExecution) {
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_execution_slots WHERE slot=$1 AND job_id=$2 AND generation=$3 AND worker_id=$4
      AND NOT termination_proven FOR UPDATE`, [saved.slot, saved.jobId, saved.generation, saved.workerId]);
    if (!rowCount) throw new OperationRefused("recovery_required");
  }
  async get(db: PoolClient, input: unknown) {
    const value = scope.parse(input); await this.jobs.get(db, value.ownerId, value.jobId);
    return this.latest(db, value);
  }
  async brokerWorkspace(db: PoolClient, input: unknown) {
    const value = target.parse(input); await this.current(db, value);
    const { rows: [row] } = await db.query("SELECT broker_workspace FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 AND generation=$3", [value.ownerId, value.jobId, value.generation]);
    return row?.broker_workspace ? brokerWorkspacePreparation.parse(row.broker_workspace) : null;
  }
  async recordBrokerWorkspace(db: PoolClient, input: unknown) {
    const { preparation, installationId, ...value } = target.extend({ installationId: z.uuid(), preparation: brokerWorkspacePreparation }).parse(input);
    const saved = await this.current(db, value);
    if (saved.state.kind !== "active" || preparation.jobId !== saved.jobId || preparation.generation !== saved.generation ||
        preparation.adoptionId !== saved.adoptionId || preparation.identity.installationId !== installationId) throw new OperationRefused("operation_conflict");
    await this.assigned(db, saved); await this.operations.currentGeneration(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation });
    const prior = await this.brokerWorkspace(db, value);
    if (prior) {
      const identity = brokerWorkspacePreparation.omit({ preparedAt: true }).strip();
      if (canonicalDigest(identity.parse(prior)) !== canonicalDigest(identity.parse(preparation))) throw new OperationRefused("operation_conflict");
      return prior;
    }
    await db.query("UPDATE birbcrew_ts.job_executions SET broker_workspace=$4 WHERE owner_id=$1 AND job_id=$2 AND generation=$3", [value.ownerId, value.jobId, value.generation, JSON.stringify(preparation)]);
    return preparation;
  }
  async acquire(db: PoolClient, input: unknown) {
    return this.acquireClaim(db,scope.parse(input),null,null);
  }
  async acquireLinked(db:PoolClient,input:unknown) {
    const {operationId,...value}=scope.extend({operationId:z.uuid()}).parse(input);
    return this.acquireClaim(db,value,operationId,null);
  }
  async acquireWatch(db:PoolClient,input:unknown){
    const {cycleId,...value}=scope.extend({cycleId:z.uuid()}).parse(input);
    return this.acquireClaim(db,value,null,cycleId);
  }
  private async acquireClaim(db:PoolClient,value:z.infer<typeof scope>,operationId:string|null,cycleId:string|null) {
    const job = await this.jobs.get(db, value.ownerId, value.jobId, true), prior = await this.latest(db, value);
    const origin=prior?.origin;
    if(prior && prior.state.kind!=="released"){
      if(origin?.kind==="watch_repair" ? origin.cycleId!==cycleId : cycleId!==null)throw new OperationRefused("operation_conflict");
      if((origin?.kind==="owner_linked" || origin?.kind==="publication_owner") && origin.operationId!==operationId)throw new OperationRefused("operation_conflict");
      if(operationId && (origin?.kind==="model" || origin?.kind==="watch_repair"))throw new OperationRefused("operation_conflict");
    }
    if (prior?.state.kind === "releasing") {
      await this.assigned(db, prior);
      await this.operations.quiesce(db, { ownerId: value.ownerId, jobId: value.jobId, generation: prior.generation, termination: prior.state.termination });
      return { kind: "releasing", execution: prior } as const;
    }
    if (prior?.state.kind === "active") {
      await this.operations.currentGeneration(db, { ...value, generation: prior.generation }); await this.assigned(db, prior);
      return { kind: "existing", execution: prior } as const;
    }
    if (job.desired !== "running" || ["waiting_owner", "watching_pr", "merged", "closed_unmerged"].includes(job.work) ||
        ["interrupted", "stopped", "recovery_required"].includes(job.execution.kind)) return { kind: "parked" } as const;
    if ((await db.query("SELECT 1 FROM birbcrew_ts.job_restore_quarantines WHERE job_id=$1 AND resolved_at IS NULL AND superseded_at IS NULL LIMIT 1", [value.jobId])).rowCount)
      return { kind: "parked" } as const;
    const { rows: [slot] } = await db.query(`SELECT slot FROM birbcrew_ts.job_execution_slots WHERE job_id IS NULL AND termination_proven ORDER BY slot FOR UPDATE SKIP LOCKED LIMIT 1`);
    if (!slot) return { kind: "waiting_capacity" } as const;
    const workerId = randomUUID(), adoptionId = randomUUID();
    const adoption={...value,previousGeneration:prior?.generation??0,adoptionId};
    const generation = operationId ? await this.operations.adoptLinked(db,{...adoption,operationId}) : await this.operations.adopt(db,adoption);
    const saved = { ...value, generation, workerId, adoptionId, slot: slot.slot, state: { kind: "active" } };
    await db.query(`INSERT INTO birbcrew_ts.job_executions(owner_id,job_id,generation,worker_id,adoption_id,slot,state,owner_operation_id,watch_cycle_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [saved.ownerId, saved.jobId, saved.generation, saved.workerId, saved.adoptionId, saved.slot, JSON.stringify(saved.state),operationId,cycleId]);
    const assigned = await db.query(`UPDATE birbcrew_ts.job_execution_slots SET job_id=$2,generation=$3,worker_id=$4,heartbeat_at=clock_timestamp(),termination_proven=false
      WHERE slot=$1 AND job_id IS NULL AND termination_proven`, [saved.slot, saved.jobId, saved.generation, saved.workerId]);
    if (assigned.rowCount !== 1) throw new OperationRefused("recovery_required");
    const claimed=await this.latest(db,value);
    if(!claimed || claimed.generation!==saved.generation || claimed.workerId!==saved.workerId)throw new OperationRefused("operation_conflict");
    return { kind: "acquired", execution: claimed } as const;
  }
  private async current(db: PoolClient, value: z.infer<typeof target>) {
    await this.jobs.get(db, value.ownerId, value.jobId, true);
    const saved = await this.latest(db, value);
    if (!saved || saved.generation !== value.generation || saved.workerId !== value.workerId) throw new OperationRefused("stale_generation");
    return saved;
  }
  async heartbeat(db: PoolClient, input: unknown) {
    const value = target.parse(input), saved = await this.current(db, value);
    if (saved.state.kind !== "active") throw new OperationRefused("stale_generation");
    await this.operations.currentGeneration(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation });
    await this.assigned(db, saved);
    await db.query(`UPDATE birbcrew_ts.job_execution_slots SET heartbeat_at=clock_timestamp() WHERE slot=$1`, [saved.slot]);
    return saved;
  }
  /** Commit this intent before runtime quiescence. It fences all new SQL work
   * while retaining the slot until that physical acknowledgment is obtained. */
  async prepareRelease(db: PoolClient, input: unknown) {
    const value = z.union([target.extend({ termination: workerTermination }),
      target.extend({ termination: workerTermination, cleanup: recoveryCleanupEvidence })]).parse(input), saved = await this.current(db, value);
    if (value.termination.workerId !== value.workerId) throw new OperationRefused("operation_conflict");
    if (saved.state.kind !== "active") {
      if (canonicalDigest(saved.state.termination) !== canonicalDigest(value.termination)) throw new OperationRefused("operation_conflict");
      if ("cleanup" in value) {
        if (!("cleanup" in saved.state) || saved.state.cleanup.installationId !== value.cleanup.installationId) throw new OperationRefused("operation_conflict");
        const { rows: [artifact] } = await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1", [saved.state.cleanup.attemptsArtifactId]);
        const body = artifact ? recoveryCleanupArtifact.parse(codingJson.read(artifact.body)) : null;
        if (!body || body.kind !== "recovery_cleanup_effects" || canonicalDigest(body.effects) !== canonicalDigest(value.cleanup.effects)) throw new OperationRefused("operation_conflict");
      }
      return saved;
    }
    await this.assigned(db, saved);
    const job = await this.jobs.get(db, value.ownerId, value.jobId);
    const { rows: [episode] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
      [value.ownerId, value.jobId, job.activeEpisode]);
    if (!episode) throw new OperationRefused("recovery_required");
    if (episode.checkpoint && !("cleanup" in value)) {
      const checkpoint = parseCodingCheckpoint(codingJson.read(episode.checkpoint));
      if (checkpoint.jobId !== value.jobId || checkpoint.episodeId !== job.activeEpisode) throw new OperationRefused("operation_conflict");
      const approvals = await repositoryApprovalWaits(db, value, checkpoint);
      if (checkpoint.pending?.slots.some(slot => slot.kind === "proposed" && slot.toolName !== "ask_owner" && !approvals.some(card => card.nativeCallId === slot.nativeCallId))) throw new OperationRefused("operation_busy");
    }
    const cleanup = "cleanup" in value ? await prepareRecoveryCleanup(db, { ...value.cleanup,
      ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId, termination: value.termination }) : null;
    const next = execution.parse({ ...saved, state: { kind: "releasing", termination: value.termination, ...(cleanup ? { cleanup } : {}) } });
    await db.query(`UPDATE birbcrew_ts.job_executions SET state=$3 WHERE job_id=$1 AND generation=$2`, [saved.jobId, saved.generation, codingJson.stringify(next.state)]);
    await this.operations.quiesce(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, termination: value.termination });
    return next;
  }
  /** The supervisor calls this only after the same generation's runtime has
   * durably quiesced. Retrying a lost reply consumes the original release intent. */
  async release(db: PoolClient, input: unknown) {
    const value = target.extend({ termination: workerTermination, installationId: z.uuid(), effects: effectsCleanup }).parse(input), saved = await this.current(db, value);
    if (value.termination.workerId !== value.workerId || value.effects.kind !== "quiesced" || value.effects.coverage.scope.jobId !== value.jobId ||
        value.effects.coverage.scope.generation !== value.generation || value.effects.coverage.identity.installationId !== value.installationId) throw new OperationRefused("operation_conflict");
    if (value.effects.coverage.runtime.registry.jobs.find(job => job.jobId === value.jobId)?.adoptionId !== saved.adoptionId) throw new OperationRefused("operation_conflict");
    if (saved.state.kind === "active") throw new OperationRefused("recovery_required");
    if (canonicalDigest(saved.state.termination) !== canonicalDigest(value.termination)) throw new OperationRefused("operation_conflict");
    if (saved.state.kind === "released") return saved;
    if ("cleanup" in saved.state) {
      const { rows: [artifact] } = await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1", [saved.state.cleanup.attemptsArtifactId]);
      const body = recoveryCleanupArtifact.parse(codingJson.read(artifact?.body));
      if (body.kind === "recovery_cleanup_effects" && canonicalDigest(body.effects.coverage.identity) !== canonicalDigest(value.effects.coverage.identity)) throw new OperationRefused("operation_conflict");
    }
    await this.assigned(db, saved);
    await this.operations.quiesce(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, termination: value.termination });
    const next = execution.parse({ ...saved, state: { ...saved.state, kind: "released", version: 2, effects: value.effects } });
    await db.query(`UPDATE birbcrew_ts.job_execution_slots SET job_id=NULL,worker_id=NULL,heartbeat_at=NULL,termination_proven=true WHERE slot=$1`, [saved.slot]);
    await db.query(`UPDATE birbcrew_ts.job_executions SET state=$3 WHERE job_id=$1 AND generation=$2`, [saved.jobId, saved.generation, codingJson.stringify(next.state)]);
    if ("cleanup" in next.state) await finalizeRecoveryCleanup(db, next.state.cleanup);
    return next;
  }
}
