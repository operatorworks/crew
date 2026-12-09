import { repositoryApprovalWaits } from "./job-approval-waits.ts";
import { codingJson } from "./coding-json.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { commandReceiptSchema, createJobSchema, jobActionSchema, operationIdSchema } from "@birbcrew/client/contract";
import { JobStore } from "./job-store.ts";
import { OperationRefused, JobOperations } from "./job-operations.ts";
import { JobLinkedResults } from "./job-linked-results.ts";
import { appendCodingOwnerMessage, createCodingCheckpoint, parseCodingCheckpoint, readyCodingCheckpoint,
  requireCodingReferenceCapacity, settleCodingTool, CodingCapacityError, type CodingCheckpoint } from "./pi-coding-state.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { closeOwnerInteractions } from "./job-owner-interactions.ts";
import { JobEpisodeBudget } from "./job-episode-budget.ts";
import { JobWatch } from "./job-watch.ts";

const scope = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid() });
const target = scope.extend({ commandId: z.uuid() });
const payload = z.union([createJobSchema.extend({ kind: z.literal("create"), memberId: z.uuid() }), jobActionSchema]);
const command = z.strictObject({ payload, receipt: commandReceiptSchema });
const busy = () => new OperationRefused("operation_busy");

/** Applies owner intent only at a committed boundary. No method starts a model,
 * kills a process, or treats lease expiry as physical evidence. */
export class JobCommands {
  private readonly jobs = new JobStore();
  private readonly budgets = new JobEpisodeBudget();
  async pending(db: PoolClient, input: unknown) {
    const value = scope.parse(input); await this.jobs.get(db, value.ownerId, value.jobId);
    const { rows } = await db.query(`SELECT payload,receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2
      AND receipt->'outcome'->>'kind'='admitted'
      ORDER BY CASE payload->>'kind' WHEN 'stop' THEN 0 WHEN 'interrupt' THEN 1 ELSE 2 END,admission_sequence LIMIT 256`, [value.ownerId, value.jobId]);
    return rows.map(row => command.parse(row));
  }
  private async current(db: PoolClient, value: z.infer<typeof target>) {
    const job = await this.jobs.get(db, value.ownerId, value.jobId, true);
    const { rows: [row] } = await db.query(`SELECT payload,receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3`,
      [value.ownerId, value.jobId, value.commandId]);
    if (!row) throw new OperationRefused("not_found");
    const saved = command.parse(row); return { job, ...saved };
  }
  private async settled(db: PoolClient, jobId: string,control:"ordinary"|"retained_control"|"restore_stop"="ordinary") {
    const { rowCount } = await db.query(`SELECT 1 WHERE ($2='ordinary' AND birbcrew_ts.job_has_holding_operation($1)) OR ($2<>'ordinary' AND (
      EXISTS(SELECT 1 FROM birbcrew_ts.job_operations op WHERE op.job_id=$1 AND op.state->>'kind' IN ('reserved','dispatched','uncertain')
        AND NOT(op.state->>'kind'='uncertain' AND op.delivered_at IS NOT NULL AND birbcrew_ts.repository_retained_for_owner(op.job_id,op.generation)))
      OR EXISTS(SELECT 1 FROM birbcrew_ts.job_operations op WHERE op.job_id=$1 AND op.origin_kind='owner_linked'
        AND ((op.state->>'kind'='completed' AND NOT birbcrew_ts.job_result_settled(op))
          OR (op.state->>'kind'='cancelled_unstarted' AND op.delivered_at IS NULL AND ($2<>'restore_stop' OR op.generation IS NOT NULL))))
      ))
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`, [jobId,control]);
    if (rowCount) throw busy();
  }
  private async checkpoint(db: PoolClient, value: z.infer<typeof scope>, episodeId: string) {
    const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
      [value.ownerId, value.jobId, episodeId]);
    if (!row) throw new OperationRefused("recovery_required");
    if (row.checkpoint === null) return null;
    const checkpoint = parseCodingCheckpoint(codingJson.read(row.checkpoint));
    if (checkpoint.jobId !== value.jobId || checkpoint.episodeId !== episodeId) throw new OperationRefused("operation_conflict"); return checkpoint;
  }
  private async saveCheckpoint(db: PoolClient, value: z.infer<typeof scope>, checkpoint: CodingCheckpoint) {
    await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
      [value.ownerId, value.jobId, checkpoint.episodeId, codingJson.stringify(checkpoint)]);
  }
  async initialize(db: PoolClient, input: unknown, model: CodingCheckpoint["model"]) {
    const value = scope.parse(input), job = await this.jobs.get(db, value.ownerId, value.jobId, true);
    const prior = await this.checkpoint(db, value, job.activeEpisode);
    if (prior) {
      if (canonicalDigest(prior.model) !== canonicalDigest(model)) throw new OperationRefused("operation_conflict"); return prior;
    }
    await this.settled(db, value.jobId);
    const next = createCodingCheckpoint({ jobId: value.jobId, episodeId: job.activeEpisode, model });
    await this.saveCheckpoint(db, value, next); return next;
  }
  private async receipt(db: PoolClient, value: z.infer<typeof target>, saved: z.infer<typeof commandReceiptSchema>, eventSequence: number) {
    const next = commandReceiptSchema.parse({ ...saved, outcome: { kind: "applied", eventSequence } });
    await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2`, [value.ownerId, value.commandId, codingJson.stringify(next)]);
    return next;
  }
  private async reject(db: PoolClient, value: z.infer<typeof target>, saved: Awaited<ReturnType<JobCommands["current"]>>,reason:string) {
    const next = commandReceiptSchema.parse({ ...saved.receipt, outcome: { kind: "rejected", reason } });
    await this.jobs.transition(db, value.ownerId, value.jobId, { desired: saved.job.desired, execution: saved.job.execution, work: saved.job.work });
    await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2", [value.ownerId, value.commandId, codingJson.stringify(next)]);
    return next;
  }
  async applyMessage(db: PoolClient, input: unknown) {
    const value = target.parse(input), saved = await this.current(db, value);
    if (saved.receipt.outcome.kind !== "admitted") return saved.receipt;
    if (saved.payload.kind !== "create" && saved.payload.kind !== "message") throw new OperationRefused("operation_conflict");
    if (saved.job.desired === "stopped" || saved.job.execution.kind === "stopped" || ["merged", "closed_unmerged"].includes(saved.job.work)) return this.reject(db, value, saved,"Job terminal");
    const first = (await this.pending(db, { ownerId: value.ownerId, jobId: value.jobId }))[0];
    if (first?.receipt.commandId !== value.commandId || saved.job.execution.kind === "recovery_required") throw busy();
    const {rowCount:queued}=await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND origin_kind='owner_linked' AND state->>'kind'='authorized' AND generation IS NULL",[value.ownerId,value.jobId]);
    await this.settled(db, value.jobId,queued ? "retained_control" : "ordinary");
    if ((await db.query(`SELECT 1 FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND rollover->>'kind'<>'open'
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND purpose->>'kind'='episode_summary' LIMIT 1`,
      [value.ownerId,value.jobId,saved.job.activeEpisode])).rowCount) throw busy();
    const prior = await this.checkpoint(db, value, saved.job.activeEpisode); if (!prior) throw new OperationRefused("recovery_required");
    if (prior.pending?.slots.some(slot => slot.kind === "proposed")) throw busy();
    const { rows: [source] } = await db.query(`SELECT event->>'at' AS at FROM birbcrew_ts.job_events WHERE owner_id=$1 AND job_id=$2
      AND event->'payload'->>'commandId'=$3 ORDER BY sequence LIMIT 1`, [value.ownerId, value.jobId, value.commandId]);
    if (!source) throw new OperationRefused("recovery_required");
    const timestamp = Date.parse(z.iso.datetime().parse(source.at));
    let next:CodingCheckpoint;
    try {
      await this.budgets.admitOwner(db, { ownerId: value.ownerId, jobId: value.jobId });
      next=appendCodingOwnerMessage(prior,{commandId:value.commandId,text:saved.payload.text,timestamp});
      if(queued)requireCodingReferenceCapacity(next);
    } catch(error) {
      if(queued && error instanceof CodingCapacityError)return this.reject(db,value,saved,"Message cannot fit before the authorized operation's outcome. Send it again after that operation settles.");
      throw error;
    }
    await this.saveCheckpoint(db, value, next);
    let execution = saved.job.execution;
    if (execution.kind === "interrupted" && saved.job.desired === "running") {
      const { rows: [interrupt] } = await db.query<{ sequence: number | null }>(`SELECT max(admission_sequence)::float8 AS sequence FROM birbcrew_ts.job_commands WHERE job_id=$1
        AND payload->>'kind'='interrupt' AND receipt->'outcome'->>'kind'='applied'`, [value.jobId]);
      if (interrupt && interrupt.sequence !== null && saved.receipt.admissionSequence > interrupt.sequence) execution = { kind: "idle" };
    }
    let work = saved.job.work;
    if(work==="watching_pr")work="implementing";
    if (work === "waiting_owner") {
      const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL LIMIT 1`, [value.jobId]);
      if (!rowCount) work = "implementing";
    }
    const job = await this.jobs.transition(db, value.ownerId, value.jobId, { desired: saved.job.desired, execution, work });
    const applied=await this.receipt(db, value, saved.receipt, job.latestEventSequence);
    if(saved.payload.kind==="message")await new JobWatch().queueOwnerBatch(db,value);
    return applied;
  }
  /** A restored remote-retention reservation is authenticated operator intent.
   * It can complete at a settled boundary, while unresolved effects still
   * require their ordinary recovery or physical cleanup. */
  async settleRestoreStop(db: PoolClient, input: unknown) {
    const key = scope.parse(input);
    const job = await this.jobs.get(db, key.ownerId, key.jobId, true);
    if (job.desired !== "stopped" || job.execution.kind === "stopped") return false;
    const { rows: [reservation] } = await db.query<{inventory_digest: string}>(`SELECT inventory_digest
      FROM birbcrew_ts.recovery_reserved_jobs reserved WHERE reserved.job_id=$1
      AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind'<>'released')
      AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started'))`, [key.jobId]);
    if (!reservation) return false;
    if (job.execution.kind === "recovery_required" && !(await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments
      WHERE owner_id=$1 AND job_id=$2 AND segment_id=$3 AND state->>'kind'='abandoned'
      UNION ALL SELECT 1 FROM birbcrew_ts.job_operations op
      WHERE op.owner_id=$1 AND op.job_id=$2 AND op.operation_id=$3 AND
        (op.state->>'kind'='completed' AND birbcrew_ts.job_result_settled(op)
          OR op.state->>'kind'='cancelled' AND op.delivered_at IS NOT NULL
          OR op.state->>'kind'='cancelled_unstarted' AND (op.generation IS NULL OR op.delivered_at IS NOT NULL)
          OR op.state->>'kind'='uncertain' AND op.delivered_at IS NOT NULL AND birbcrew_ts.repository_retained_for_owner(op.job_id,op.generation))`,
    [key.ownerId,key.jobId,job.execution.operationId])).rowCount) return false;
    try { await this.settled(db, key.jobId, "restore_stop"); }
    catch (error) {
      if (!(error instanceof OperationRefused) || error.code !== "operation_busy") throw error;
      const {rows:[unsettled]} = await db.query<{operation_id:string}>(`SELECT op.operation_id FROM birbcrew_ts.job_operations op
        WHERE op.job_id=$1 AND op.state->>'kind' IN ('reserved','dispatched','uncertain')
        AND NOT(op.state->>'kind'='uncertain' AND op.delivered_at IS NOT NULL AND birbcrew_ts.repository_retained_for_owner(op.job_id,op.generation))
        ORDER BY op.created_at,op.operation_id LIMIT 1`,[key.jobId]);
      if(unsettled)await this.jobs.transition(db,key.ownerId,key.jobId,{desired:"stopped",work:job.work,
        execution:{kind:"recovery_required",operationId:operationIdSchema.parse(unsettled.operation_id)}});
      return false;
    }
    const original = await this.checkpoint(db, key, job.activeEpisode);
    const approvals = await repositoryApprovalWaits(db,key,original);
    const proposals = original?.pending?.slots.filter(slot => slot.kind==="proposed" && slot.toolName!=="ask_owner" &&
      slot.toolName!=="record_feedback_resolution" && !approvals.some(card=>card.nativeCallId===slot.nativeCallId)) ?? [];
    if(proposals.length && (await db.query(`SELECT 1 FROM birbcrew_ts.job_operations
      WHERE job_id=$1 AND episode_id=$2 AND native_call_id=ANY($3::text[]) LIMIT 1`,
    [key.jobId,job.activeEpisode,proposals.map(slot=>slot.nativeCallId)])).rowCount) return false;
    let closed = await closeOwnerInteractions(db, key, original, "stop");
    if(closed){
      for(const slot of proposals)closed=settleCodingTool(closed,{role:"toolResult",toolCallId:slot.nativeCallId,
        toolName:slot.toolName,timestamp:Date.now(),content:[{type:"text",text:"Installation recovery stopped the job before this request ran."}],isError:true});
      if(closed!==original)await this.saveCheckpoint(db,key,readyCodingCheckpoint(closed));
    }
    const { rows: queued } = await db.query<{operation_id: string;kind:string}>(`SELECT operation_id,state->>'kind' AS kind FROM birbcrew_ts.job_operations
      WHERE owner_id=$1 AND job_id=$2 AND origin_kind='owner_linked' AND generation IS NULL AND delivered_at IS NULL
      AND state->>'kind' IN ('authorized','cancelled_unstarted')
      ORDER BY created_at,operation_id`, [key.ownerId, key.jobId]);
    for (const row of queued) {
      const target = { ...key, operationId: row.operation_id };
      if(row.kind==="authorized")await new JobOperations().cancelLinked(db, { ...target, inventoryDigest: reservation.inventory_digest });
      await new JobLinkedResults().deliver(db, target);
    }
    const stopped=await this.jobs.transition(db, key.ownerId, key.jobId, { desired: "stopped", work: job.work, execution: { kind: "stopped" } });
    await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}',
      CASE WHEN payload->>'kind'='stop' THEN $4::jsonb ELSE $3::jsonb END)
      WHERE owner_id=$1 AND job_id=$2 AND receipt->'outcome'->>'kind'='admitted'`,
    [key.ownerId, key.jobId, codingJson.stringify({ kind: "rejected", reason: "Job stopped during installation recovery" }),
      codingJson.stringify({kind:"applied",eventSequence:stopped.latestEventSequence})]);
    return true;
  }

  async applyControl(db: PoolClient, input: unknown) {
    const value = target.parse(input), saved = await this.current(db, value);
    if (saved.receipt.outcome.kind !== "admitted") return saved.receipt;
    const kind = saved.payload.kind;
    if (kind !== "pause" && kind !== "resume" && kind !== "interrupt" && kind !== "stop") throw new OperationRefused("operation_conflict");
    if (["merged", "closed_unmerged"].includes(saved.job.work) || (kind !== "stop" && (saved.job.desired === "stopped" || saved.job.execution.kind === "stopped"))) return this.reject(db, value, saved,"Job terminal");
    const pending = await this.pending(db, { ownerId: value.ownerId, jobId: value.jobId });
    const first = pending.find(row => ["pause", "resume", "interrupt", "stop"].includes(row.payload.kind));
    if (first?.receipt.commandId !== value.commandId || saved.job.execution.kind === "recovery_required") throw busy();
    if(kind==="stop") {
      const {rows}=await db.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND origin_kind='owner_linked' AND state->>'kind'='authorized'",[value.ownerId,value.jobId]);
      for(const row of rows) {
        const queued={ownerId:value.ownerId,jobId:value.jobId,operationId:row.operation_id};
        await new JobOperations().cancelLinked(db,{...queued,commandId:value.commandId});
        await new JobLinkedResults().deliver(db,queued);
      }
    }
    await this.settled(db, value.jobId,"retained_control");
    let checkpoint = await this.checkpoint(db, value, saved.job.activeEpisode);
    const approvals = await repositoryApprovalWaits(db, value, checkpoint);
    if (checkpoint?.pending?.slots.some(slot => slot.kind === "proposed" && slot.toolName !== "ask_owner" && !approvals.some(card => card.nativeCallId === slot.nativeCallId))) throw busy();
    if (kind === "stop") {
      checkpoint = await closeOwnerInteractions(db, { ownerId: value.ownerId, jobId: value.jobId }, checkpoint, "stop");
    }
    if (checkpoint && !checkpoint.pending?.slots.some(slot => slot.kind === "proposed")) await this.saveCheckpoint(db, value, readyCodingCheckpoint(checkpoint));
    let execution = saved.job.execution;
    switch (kind) {
      case "stop": execution = { kind: "stopped" }; break;
      case "interrupt": execution = { kind: "interrupted" }; break;
      case "pause": if (execution.kind !== "interrupted") execution = { kind: "paused" }; break;
      case "resume": execution = { kind: "idle" }; break;
      default: { const exhaustive: never = kind; return exhaustive; }
    }
    const job = await this.jobs.transition(db, value.ownerId, value.jobId, { desired: kind === "stop" ? "stopped" : saved.job.desired, execution, work: saved.job.work });
    if (kind === "stop" || kind === "interrupt") await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}',$3::jsonb)
      WHERE owner_id=$1 AND job_id=$2 AND command_id<>$4 AND receipt->'outcome'->>'kind'='admitted'
        AND ($5='stop' OR (payload->>'kind' IN ('pause','resume') AND admission_sequence<$6))`,
    [value.ownerId, value.jobId, codingJson.stringify({ kind: "rejected", reason: kind === "stop" ? "Superseded by Stop" : "Superseded by Interrupt" }), value.commandId, kind, saved.receipt.admissionSequence]);
    return this.receipt(db, value, saved.receipt, job.latestEventSequence);
  }
}
