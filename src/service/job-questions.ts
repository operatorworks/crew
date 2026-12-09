import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { questionCardSchema, jobCardSchema, jobActionSchema, commandReceiptSchema, utf8Text } from "@birbcrew/client/contract";
import { JobStore } from "./job-store.ts";
import { OperationRefused } from "./job-operations.ts";
import { codingCalls, parseCodingCheckpoint, settleCodingTool } from "./pi-coding-state.ts";
import { parseCodingProposal } from "./job-tool-catalog.ts";
import { codingCapacityCancellation } from "./pi-coding-capacity.ts";
import { JobCodingCapacity } from "./job-coding-capacity.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { JobWatch } from "./job-watch.ts";

const scope = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid() });
const source = scope.extend({ episodeId: z.uuid(), nativeCallId: utf8Text(256).min(1) });
const target = scope.extend({ commandId: z.uuid() });
const savedCard = z.strictObject({ cardId: z.uuid(), version: z.int().positive(), body: questionCardSchema,
  episodeId: z.uuid(), nativeCallId: z.string(), closed: z.boolean() }).refine(value => value.cardId === value.body.cardId &&
    value.version === value.body.version && value.nativeCallId === value.body.nativeCallId);

/** Native owner interactions carry no repository authority. The episode/native
 * binding survives open/answer reply loss and prevents reused call IDs aliasing. */
export class JobQuestions {
  private readonly jobs = new JobStore();
  private readonly capacity = new JobCodingCapacity();
  private async settled(db: PoolClient, jobId: string) {
    const { rowCount } = await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`, [jobId]);
    if (rowCount) throw new OperationRefused("operation_busy");
  }
  private async checkpoint(db: PoolClient, value: z.infer<typeof scope>, episodeId: string) {
    const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`, [value.ownerId, value.jobId, episodeId]);
    if (!row?.checkpoint) throw new OperationRefused("recovery_required");
    const checkpoint = parseCodingCheckpoint(codingJson.read(row.checkpoint));
    if (checkpoint.jobId !== value.jobId || checkpoint.episodeId !== episodeId) throw new OperationRefused("operation_conflict"); return checkpoint;
  }
  async cancelUnfitBatch(db: PoolClient, input: unknown) {
    const value = scope.parse(input), job = await this.jobs.get(db, value.ownerId, value.jobId, true);
    let checkpoint = await this.checkpoint(db, value, job.activeEpisode);
    const pending = checkpoint.pending;
    if (!pending || (await this.capacity.plan(db, value, checkpoint)).kind !== "cancel") return;
    await this.settled(db, value.jobId);
    if ((await db.query("SELECT 1 FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL LIMIT 1", [value.jobId])).rowCount) throw new OperationRefused("operation_busy");
    for (const slot of checkpoint.pending?.slots ?? []) if (slot.kind === "proposed" && slot.toolName === "ask_owner") {
      checkpoint = settleCodingTool(checkpoint, { role: "toolResult", toolCallId: slot.nativeCallId, toolName: slot.toolName,
        timestamp: Date.now(), isError: true, content: [{ type: "text", text: codingCapacityCancellation }] });
    }
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",
      [value.ownerId,value.jobId,job.activeEpisode,codingJson.stringify(checkpoint)]);
    const messageId = `batch-capacity:${job.activeEpisode}:${canonicalDigest(pending.proposal)}`;
    if (!(await db.query(`SELECT 1 FROM birbcrew_ts.job_events WHERE owner_id=$1 AND job_id=$2
      AND event->'payload'->>'kind'='message' AND event->'payload'->>'messageId'=$3 LIMIT 1`, [value.ownerId,value.jobId,messageId])).rowCount) {
      await this.jobs.append(db, value.ownerId, value.jobId, "system", { kind: "message", messageId, commandId: null,
        text: "Remaining proposals were not dispatched because the batch could not reserve enough space for its results. A smaller batch is needed." });
    }
  }
  async open(db: PoolClient, input: unknown) {
    const value = source.parse(input), job = await this.jobs.get(db, value.ownerId, value.jobId, true);
    const { rows: [prior] } = await db.query(`SELECT card_id AS "cardId",version,body,episode_id AS "episodeId",native_call_id AS "nativeCallId",closed_at IS NOT NULL AS closed
      FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND native_call_id=$4`, [value.ownerId, value.jobId, value.episodeId, value.nativeCallId]);
    if (prior) return savedCard.parse(prior);
    if (job.activeEpisode !== value.episodeId || job.desired === "stopped" || job.execution.kind === "recovery_required" || ["merged", "closed_unmerged"].includes(job.work)) throw new OperationRefused("operation_busy");
    await this.settled(db, value.jobId);
    const checkpoint = await this.checkpoint(db, value, value.episodeId);
    if ((await this.capacity.plan(db, value, checkpoint)).kind !== "admit") throw new OperationRefused("operation_busy");
    const call = checkpoint.pending && codingCalls(checkpoint.pending.proposal).find(call => call.id === value.nativeCallId);
    const slot = checkpoint.pending?.slots.find(slot => slot.nativeCallId === value.nativeCallId);
    if (!call || slot?.kind !== "proposed" || call.name !== "ask_owner") throw new OperationRefused("operation_conflict");
    if (checkpoint.pending?.slots.some(slot => slot.kind === "proposed" && slot.toolName !== "ask_owner")) throw new OperationRefused("operation_busy");
    const proposal = parseCodingProposal({ name: call.name, arguments: call.arguments });
    if (proposal.kind !== "ask_owner") throw new OperationRefused("operation_conflict");
    const { rows: [count] } = await db.query(`SELECT count(*)::int AS n FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL`, [value.jobId]);
    if (count.n >= 32) throw new OperationRefused("operation_busy");
    const card = questionCardSchema.parse({ kind: "question", cardId: randomUUID(), version: 1, operationId: randomUUID(), nativeCallId: value.nativeCallId,
      question: proposal.question, createdAt: new Date().toISOString(), expiresAt: null });
    const watches=new JobWatch(),boundary=await watches.interactionBoundary(db,value);
    if(boundary.kind==="stopping")return null;
    if(boundary.kind==="active"){
      const current=await watches.currentCycle(db,{ownerId:value.ownerId,jobId:value.jobId});
      if(!current || current.cycle.cycleId!==boundary.cycleId)throw new OperationRefused("operation_conflict");
      const target={ownerId:value.ownerId,jobId:value.jobId,watchId:current.watch.watchId,cycleId:boundary.cycleId};
      const budget=await watches.reserveBudget(db,{...target,reservationId:card.operationId,kind:"tool",amount:1});
      if(budget.kind!=="reserved"){
        const reason=budget.kind==="exhausted" && (budget.reason==="tool_limit" || budget.reason==="timed_out")?budget.reason:"cancelled";
        await watches.cycleBoundary(db,{...target,kind:"stop",reason});return null;
      }
    }
    await db.query(`INSERT INTO birbcrew_ts.job_cards(owner_id,job_id,card_id,version,body,episode_id,native_call_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [value.ownerId, value.jobId, card.cardId, card.version, codingJson.stringify(card), value.episodeId, value.nativeCallId]);
    await this.jobs.append(db, value.ownerId, value.jobId, "model", { kind: "card", card });
    if (job.work !== "waiting_owner") await this.jobs.transition(db, value.ownerId, value.jobId, { desired: job.desired, execution: job.execution, work: "waiting_owner" });
    return savedCard.parse({ cardId: card.cardId, version: card.version, body: card, episodeId: value.episodeId, nativeCallId: value.nativeCallId, closed: false });
  }
  async answer(db: PoolClient, input: unknown) {
    const value = target.parse(input), job = await this.jobs.get(db, value.ownerId, value.jobId, true);
    const receipt = await this.jobs.receipt(db, value.ownerId, value.jobId, value.commandId);
    if (receipt.outcome.kind !== "admitted") return receipt;
    const { rows: [command] } = await db.query(`SELECT payload FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND command_id=$2`, [value.ownerId, value.commandId]);
    const action = jobActionSchema.parse(command?.payload);
    if (action.kind !== "answer") throw new OperationRefused("operation_conflict");
    const reject = async (reason: string) => {
      const next = commandReceiptSchema.parse({ ...receipt, outcome: { kind: "rejected", reason } });
      await this.jobs.transition(db, value.ownerId, value.jobId, { desired: job.desired, execution: job.execution, work: job.work });
      await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2`, [value.ownerId, value.commandId, codingJson.stringify(next)]); return next;
    };
    if (job.desired === "stopped" || ["merged", "closed_unmerged"].includes(job.work)) return reject("Job terminal");
    if (job.execution.kind === "recovery_required") throw new OperationRefused("operation_busy");
    const { rows: [row] } = await db.query(`SELECT card_id AS "cardId",version,body,episode_id AS "episodeId",native_call_id AS "nativeCallId",closed_at IS NOT NULL AS closed
      FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND card_id=$3`, [value.ownerId, value.jobId, action.cardId]);
    if (!row) return reject("Card not found");
    if (jobCardSchema.parse(row.body).kind !== "question") return reject("Card does not accept answers");
    const card = savedCard.parse(row);
    if (card.closed) return reject("Card closed");
    if (card.version !== action.version || card.episodeId !== job.activeEpisode) return reject("Card version changed");
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND admission_sequence<$2 AND receipt->'outcome'->>'kind'='admitted'
      AND payload->>'kind'='answer' AND payload->>'cardId'=$3 AND payload->>'version'=$4 LIMIT 1`, [value.jobId, receipt.admissionSequence, action.cardId, String(action.version)]);
    if (rowCount) throw new OperationRefused("operation_busy");
    await this.settled(db, value.jobId);
    if((await new JobWatch().interactionBoundary(db,{ownerId:value.ownerId,jobId:value.jobId,episodeId:card.episodeId,nativeCallId:card.nativeCallId})).kind==="stopping")return reject("Repair cycle ended");
    let expired = false;
    if (card.body.expiresAt !== null) {
      const { rows: [deadline] } = await db.query(`SELECT $1::timestamptz<=clock_timestamp() AS expired`, [card.body.expiresAt]);
      expired = z.boolean().parse(deadline.expired);
    }
    const checkpoint = await this.checkpoint(db, value, card.episodeId);
    const call = checkpoint.pending && codingCalls(checkpoint.pending.proposal).find(call => call.id === card.nativeCallId);
    if (!call || call.name !== "ask_owner") throw new OperationRefused("operation_conflict");
    const proposal = parseCodingProposal({ name: call.name, arguments: call.arguments });
    if (proposal.kind !== "ask_owner" || proposal.question !== card.body.question) throw new OperationRefused("operation_conflict");
    const { rows: [event] } = await db.query(`SELECT event->>'at' AS at FROM birbcrew_ts.job_events WHERE owner_id=$1 AND job_id=$2 AND event->'payload'->>'commandId'=$3 ORDER BY sequence LIMIT 1`, [value.ownerId, value.jobId, value.commandId]);
    if (!event) throw new OperationRefused("recovery_required");
    const next = settleCodingTool(checkpoint, { role: "toolResult", toolName: "ask_owner", toolCallId: card.nativeCallId,
      timestamp: Date.parse(z.iso.datetime().parse(event.at)), content: [{ type: "text", text: expired ? "Owner question expired before an answer was accepted." : action.text }], isError: expired });
    await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`, [value.ownerId, value.jobId, card.episodeId, codingJson.stringify(next)]);
    await db.query(`UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3`, [value.ownerId, value.jobId, card.cardId]);
    await this.jobs.append(db, value.ownerId, value.jobId, expired ? "system" : "owner", { kind: "card_closed", cardId: card.body.cardId, version: card.version, resolution: expired ? "expired" : "answered" });
    const { rows: [remaining] } = await db.query(`SELECT count(*)::int AS n FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL`, [value.jobId]);
    const state = await this.jobs.transition(db, value.ownerId, value.jobId, { desired: job.desired, execution: job.execution, work: expired || remaining.n ? "waiting_owner" : "implementing" });
    const applied = commandReceiptSchema.parse({ ...receipt, outcome: expired ? { kind: "rejected", reason: "Card expired" } : { kind: "applied", eventSequence: state.latestEventSequence } });
    await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2`, [value.ownerId, value.commandId, codingJson.stringify(applied)]);
    return applied;
  }
}
