import type { PoolClient } from "pg";
import { z } from "zod";
import { commandReceiptSchema, createJobSchema, jobActionSchema, jobCardSchema } from "@birbcrew/client/contract";
import { JobStore } from "./job-store.ts";
import { OperationRefused } from "./job-operations.ts";
import { appendCodingOwnerMessage, createCodingCheckpoint, parseCodingCheckpoint, readyCodingCheckpoint, settleCodingTool,
  type CodingCheckpoint } from "./pi-coding-state.ts";
import { canonicalDigest } from "./canonical-json.ts";

const scope = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid() });
const target = scope.extend({ commandId: z.uuid() });
const payload = z.union([createJobSchema.extend({ kind: z.literal("create"), memberId: z.uuid() }), jobActionSchema]);
const command = z.strictObject({ payload, receipt: commandReceiptSchema });
const busy = () => new OperationRefused("operation_busy");

/** Applies owner intent only at a committed boundary. No method starts a model,
 * kills a process, or treats lease expiry as physical evidence. */
export class JobCommands {
  private readonly jobs = new JobStore();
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
  private async settled(db: PoolClient, jobId: string) {
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=$1 AND state->>'kind' IN ('reserved','dispatched','uncertain')
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`, [jobId]);
    if (rowCount) throw busy();
  }
  private async checkpoint(db: PoolClient, value: z.infer<typeof scope>, episodeId: string) {
    const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
      [value.ownerId, value.jobId, episodeId]);
    if (!row) throw new OperationRefused("recovery_required");
    if (row.checkpoint === null) return null;
    const checkpoint = parseCodingCheckpoint(row.checkpoint);
    if (checkpoint.jobId !== value.jobId || checkpoint.episodeId !== episodeId) throw new OperationRefused("operation_conflict"); return checkpoint;
  }
  private async saveCheckpoint(db: PoolClient, value: z.infer<typeof scope>, checkpoint: CodingCheckpoint) {
    await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
      [value.ownerId, value.jobId, checkpoint.episodeId, JSON.stringify(checkpoint)]);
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
    await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2`, [value.ownerId, value.commandId, JSON.stringify(next)]);
    return next;
  }
  private async rejectTerminal(db: PoolClient, value: z.infer<typeof target>, saved: Awaited<ReturnType<JobCommands["current"]>>) {
    const next = commandReceiptSchema.parse({ ...saved.receipt, outcome: { kind: "rejected", reason: "Job terminal" } });
    await this.jobs.transition(db, value.ownerId, value.jobId, { desired: saved.job.desired, execution: saved.job.execution, work: saved.job.work });
    await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2", [value.ownerId, value.commandId, JSON.stringify(next)]);
    return next;
  }
  async applyMessage(db: PoolClient, input: unknown) {
    const value = target.parse(input), saved = await this.current(db, value);
    if (saved.receipt.outcome.kind !== "admitted") return saved.receipt;
    if (saved.payload.kind !== "create" && saved.payload.kind !== "message") throw new OperationRefused("operation_conflict");
    if (saved.job.desired === "stopped" || saved.job.execution.kind === "stopped" || ["merged", "closed_unmerged"].includes(saved.job.work)) return this.rejectTerminal(db, value, saved);
    const first = (await this.pending(db, { ownerId: value.ownerId, jobId: value.jobId }))[0];
    if (first?.receipt.commandId !== value.commandId || saved.job.execution.kind === "recovery_required") throw busy();
    await this.settled(db, value.jobId);
    const prior = await this.checkpoint(db, value, saved.job.activeEpisode); if (!prior) throw new OperationRefused("recovery_required");
    if (prior.pending?.slots.some(slot => slot.kind === "proposed")) throw busy();
    const { rows: [source] } = await db.query(`SELECT event->>'at' AS at FROM birbcrew_ts.job_events WHERE owner_id=$1 AND job_id=$2
      AND event->'payload'->>'commandId'=$3 ORDER BY sequence LIMIT 1`, [value.ownerId, value.jobId, value.commandId]);
    if (!source) throw new OperationRefused("recovery_required");
    const timestamp = Date.parse(z.iso.datetime().parse(source.at));
    const next = appendCodingOwnerMessage(prior, { commandId: value.commandId, text: saved.payload.text, timestamp });
    await this.saveCheckpoint(db, value, next);
    let execution = saved.job.execution;
    if (execution.kind === "interrupted" && saved.job.desired === "running") {
      const { rows: [interrupt] } = await db.query<{ sequence: number | null }>(`SELECT max(admission_sequence)::float8 AS sequence FROM birbcrew_ts.job_commands WHERE job_id=$1
        AND payload->>'kind'='interrupt' AND receipt->'outcome'->>'kind'='applied'`, [value.jobId]);
      if (interrupt && interrupt.sequence !== null && saved.receipt.admissionSequence > interrupt.sequence) execution = { kind: "idle" };
    }
    let work = saved.job.work;
    if (work === "waiting_owner") {
      const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL LIMIT 1`, [value.jobId]);
      if (!rowCount) work = "implementing";
    }
    const job = await this.jobs.transition(db, value.ownerId, value.jobId, { desired: saved.job.desired, execution, work });
    return this.receipt(db, value, saved.receipt, job.latestEventSequence);
  }
  async applyControl(db: PoolClient, input: unknown) {
    const value = target.parse(input), saved = await this.current(db, value);
    if (saved.receipt.outcome.kind !== "admitted") return saved.receipt;
    const kind = saved.payload.kind;
    if (kind !== "pause" && kind !== "resume" && kind !== "interrupt" && kind !== "stop") throw new OperationRefused("operation_conflict");
    if (["merged", "closed_unmerged"].includes(saved.job.work) || (kind !== "stop" && (saved.job.desired === "stopped" || saved.job.execution.kind === "stopped"))) return this.rejectTerminal(db, value, saved);
    const pending = await this.pending(db, { ownerId: value.ownerId, jobId: value.jobId });
    const first = pending.find(row => ["pause", "resume", "interrupt", "stop"].includes(row.payload.kind));
    if (first?.receipt.commandId !== value.commandId || saved.job.execution.kind === "recovery_required") throw busy();
    await this.settled(db, value.jobId);
    let checkpoint = await this.checkpoint(db, value, saved.job.activeEpisode);
    if (checkpoint?.pending?.slots.some(slot => slot.kind === "proposed" && slot.toolName !== "ask_owner")) throw busy();
    if (kind === "stop") {
      for (const slot of checkpoint?.pending?.slots ?? []) {
        if (slot.kind !== "proposed") continue;
        checkpoint = settleCodingTool(checkpoint, { role: "toolResult", toolCallId: slot.nativeCallId, toolName: slot.toolName, timestamp: Date.now(),
          content: [{ type: "text", text: "Job stopped before the owner answered." }], isError: true });
      }
      const { rows } = await db.query(`SELECT card_id,version,body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL ORDER BY card_id FOR UPDATE`, [value.ownerId, value.jobId]);
      for (const row of rows) {
        const card = jobCardSchema.parse(row.body);
        if (card.cardId !== row.card_id || card.version !== row.version) throw new OperationRefused("operation_conflict");
        await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3 AND version=$4",
          [value.ownerId, value.jobId, card.cardId, card.version]);
        await this.jobs.append(db, value.ownerId, value.jobId, "system", { kind: "card_closed", cardId: card.cardId, version: card.version, resolution: "stopped" });
      }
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
    [value.ownerId, value.jobId, JSON.stringify({ kind: "rejected", reason: kind === "stop" ? "Superseded by Stop" : "Superseded by Interrupt" }), value.commandId, kind, saved.receipt.admissionSequence]);
    return this.receipt(db, value, saved.receipt, job.latestEventSequence);
  }
}
