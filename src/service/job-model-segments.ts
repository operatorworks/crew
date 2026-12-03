import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { contentText } from "@earendil-works/pi-ai";
import { operationIdSchema, utf8Text } from "@birbcrew/client/contract";
import { JobExecutions } from "./job-executions.ts";
import { JobStore } from "./job-store.ts";
import { OperationRefused, workerTermination } from "./job-operations.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { parseCodingCheckpoint, readyCodingCheckpoint } from "./pi-coding-state.ts";
import { segmentUsage } from "./usage-capture.ts";
import { planCodingSettlement } from "./pi-coding-capacity.ts";
import { codingContextRefusal } from "./pi-coding-context.ts";

const scope = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid(), generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid() });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const target = scope.extend({ segmentId: z.uuid() });
const reason = z.enum(["interrupted", "stopped", "worker_lost", "failed", "owner_steering", "paused"]);
const state = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reserved") }),
  z.strictObject({ kind: z.literal("started") }),
  z.strictObject({ kind: z.literal("completed"), checkpointDigest: digest, text: utf8Text(65536), usage: segmentUsage, termination: workerTermination }),
  z.strictObject({ kind: z.literal("rejected"), reason: z.literal("checkpoint_capacity"), checkpointDigest: digest,
    artifactId: z.uuid(), usage: segmentUsage, termination: workerTermination }),
  z.strictObject({ kind: z.literal("input_rejected"), reason: z.literal("context_capacity"), providerRequests: z.literal(0),
    budget: codingContextRefusal, termination: workerTermination }),
  z.strictObject({ kind: z.literal("abandoned"), reason, wasStarted: z.boolean(), usage: segmentUsage.options[1], termination: workerTermination }),
]);
const segment = target.extend({ episodeId: z.uuid(), sessionId: z.uuid(), inputDigest: digest, modelDigest: digest, state })
  .refine(value => value.state.kind === "reserved" || value.state.kind === "started" || value.state.termination.workerId === value.workerId);
export type JobModelSegment = z.infer<typeof segment>;
const columns = `owner_id AS "ownerId",job_id AS "jobId",generation::float8 AS generation,worker_id AS "workerId",episode_id AS "episodeId",
  segment_id AS "segmentId",session_id AS "sessionId",input_digest AS "inputDigest",model_digest AS "modelDigest",state`;

/** Native inference history, separate from the sole repository-operation journal.
 * One execution owns one model cycle. Commit its first-start decision before
 * launching Pi; a retry reconciles that cycle and never asks the provider again. */
export class JobModelSegments {
  private readonly executions = new JobExecutions();
  private readonly jobs = new JobStore();
  private async authority(db: PoolClient, value: z.infer<typeof scope>) {
    const execution=await this.executions.heartbeat(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId });
    if(execution.origin.kind!=="model")throw new OperationRefused("operation_busy");
    return execution;
  }
  async get(db: PoolClient, input: unknown) {
    const value = z.strictObject({ ownerId: z.string(), segmentId: z.uuid() }).parse(input);
    const { rows: [row] } = await db.query(`SELECT ${columns} FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND segment_id=$2`, [value.ownerId, value.segmentId]);
    if (!row) throw new OperationRefused("not_found"); return segment.parse(codingJson.read(row));
  }
  private async checkpoint(db: PoolClient, value: { ownerId: string; jobId: string; episodeId: string }) {
    const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`, [value.ownerId, value.jobId, value.episodeId]);
    if (!row?.checkpoint) throw new OperationRefused("recovery_required");
    const saved = parseCodingCheckpoint(codingJson.read(row.checkpoint));
    if (saved.jobId !== value.jobId || saved.episodeId !== value.episodeId) throw new OperationRefused("operation_conflict"); return saved;
  }
  private async eligible(db: PoolClient, value: z.infer<typeof scope>) {
    const job = await this.jobs.get(db, value.ownerId, value.jobId);
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted'
      UNION ALL SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1) LIMIT 1`, [value.jobId]);
    if (rowCount || job.desired !== "running" || ["waiting_owner", "watching_pr", "merged", "closed_unmerged"].includes(job.work) ||
        ["stopping", "paused", "interrupted", "stopped", "recovery_required"].includes(job.execution.kind)) throw new OperationRefused("operation_busy");
    return job;
  }
  async reserve(db: PoolClient, input: unknown) {
    const value = scope.extend({ episodeId: z.uuid() }).parse(input); await this.authority(db, value);
    const { rows: [prior] } = await db.query(`SELECT ${columns} FROM birbcrew_ts.job_model_segments WHERE worker_id=$1`, [value.workerId]);
    if (prior) {
      const saved = segment.parse(codingJson.read(prior));
      if (saved.ownerId !== value.ownerId || saved.jobId !== value.jobId || saved.generation !== value.generation || saved.episodeId !== value.episodeId) throw new OperationRefused("operation_conflict");
      return saved;
    }
    const job = await this.eligible(db, value);
    if (job.activeEpisode !== value.episodeId) throw new OperationRefused("operation_conflict");
    const prepared = readyCodingCheckpoint(await this.checkpoint(db, value));
    if ((await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3
      AND input_digest=$4 AND state->>'kind' IN ('rejected','input_rejected') LIMIT 1`, [value.ownerId,value.jobId,value.episodeId,canonicalDigest(prepared)])).rowCount) throw new OperationRefused("operation_busy");
    if (!prepared.messages.some(message => message.role === "user") || prepared.segmentIds.length >= 128) throw new OperationRefused("recovery_required");
    const last = prepared.messages.findLast(message => message.role !== "system");
    if (last?.role !== "user" && last?.role !== "toolResult" && last?.role !== "custom") throw new OperationRefused("operation_busy");
    const saved = segment.parse({ ...value, segmentId: randomUUID(), sessionId: prepared.sessionId, inputDigest: canonicalDigest(prepared), modelDigest: canonicalDigest(prepared.model), state: { kind: "reserved" } });
    await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$3 WHERE owner_id=$1 AND episode_id=$2`, [value.ownerId, value.episodeId, codingJson.stringify(prepared)]);
    await db.query(`INSERT INTO birbcrew_ts.job_model_segments(owner_id,job_id,generation,worker_id,episode_id,segment_id,session_id,input_digest,model_digest,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [saved.ownerId, saved.jobId, saved.generation, saved.workerId, saved.episodeId, saved.segmentId, saved.sessionId, saved.inputDigest, saved.modelDigest, codingJson.stringify(saved.state)]);
    return saved;
  }
  private async current(db: PoolClient, value: z.infer<typeof target>) {
    await this.authority(db, value);
    const saved = await this.get(db, { ownerId: value.ownerId, segmentId: value.segmentId });
    if (saved.jobId !== value.jobId || saved.generation !== value.generation || saved.workerId !== value.workerId) throw new OperationRefused("operation_conflict"); return saved;
  }
  async claimStart(db: PoolClient, input: unknown) {
    const value = target.parse(input), saved = await this.current(db, value);
    if (saved.state.kind !== "reserved" && saved.state.kind !== "started") return { kind: "settled", segment: saved } as const;
    if (saved.state.kind === "started") return { kind: "reconcile", segment: saved } as const;
    await this.eligible(db, value);
    if (canonicalDigest(await this.checkpoint(db, saved)) !== saved.inputDigest) throw new OperationRefused("operation_conflict");
    const job = await this.jobs.get(db, value.ownerId, value.jobId);
    await this.jobs.transition(db, value.ownerId, value.jobId, { desired: job.desired, work: "implementing",
      execution: { kind: "running", operationId: operationIdSchema.parse(saved.segmentId), generation: value.generation } });
    return { kind: "start", segment: await this.setState(db, saved, { kind: "started" }) } as const;
  }
  async recordText(db: PoolClient, input: unknown) {
    const value = target.extend({ text: utf8Text(65536).min(1) }).parse(input);
    const saved = await this.current(db, value), job = await this.jobs.get(db, value.ownerId, value.jobId);
    if (saved.state.kind !== "started" || job.execution.kind !== "running" || job.execution.operationId !== saved.segmentId ||
        job.execution.generation !== value.generation) return null;
    const { rows: [prior] } = await db.query<{ text: string }>("SELECT text FROM birbcrew_ts.job_model_streams WHERE segment_id=$1", [saved.segmentId]);
    if (prior?.text === value.text) return null;
    if (prior && !value.text.startsWith(prior.text)) throw new OperationRefused("operation_conflict");
    const next = await this.jobs.observe(db, value.ownerId, value.jobId);
    await db.query(`INSERT INTO birbcrew_ts.job_model_streams(owner_id,job_id,segment_id,text,sequence) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(segment_id) DO UPDATE SET text=EXCLUDED.text,sequence=EXCLUDED.sequence`,
      [value.ownerId,value.jobId,saved.segmentId,value.text,next.latestEventSequence]);
    return next.latestEventSequence;
  }
  async complete(db: PoolClient, input: unknown) {
    const value = target.extend({ checkpoint: z.unknown(), text: utf8Text(65536), usage: segmentUsage, termination: workerTermination }).parse(input);
    const saved = await this.current(db, value), next = parseCodingCheckpoint(value.checkpoint), checkpointDigest = canonicalDigest(next);
    const completed = state.parse({ kind: "completed", checkpointDigest, text: value.text, usage: value.usage, termination: value.termination });
    if (value.termination.workerId !== saved.workerId) throw new OperationRefused("operation_conflict");
    if (saved.state.kind === "completed") {
      if (canonicalDigest(saved.state) !== canonicalDigest(completed)) throw new OperationRefused("operation_conflict"); return saved;
    }
    if (saved.state.kind === "rejected") {
      if (saved.state.checkpointDigest !== checkpointDigest || canonicalDigest(saved.state.usage) !== canonicalDigest(value.usage) ||
          canonicalDigest(saved.state.termination) !== canonicalDigest(value.termination)) throw new OperationRefused("operation_conflict");
      return saved;
    }
    if (saved.state.kind !== "started") throw new OperationRefused("operation_conflict");
    const { rows: [partial] } = await db.query<{ text: string }>("SELECT text FROM birbcrew_ts.job_model_streams WHERE segment_id=$1", [saved.segmentId]);
    if (partial && !value.text.startsWith(partial.text)) throw new OperationRefused("operation_conflict");
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND payload->>'kind' IN ('interrupt','stop')
      AND receipt->'outcome'->>'kind'='admitted' LIMIT 1`, [value.jobId]);
    const job = await this.jobs.get(db, value.ownerId, value.jobId);
    if (rowCount || job.desired === "stopped" || ["stopping", "interrupted", "stopped", "recovery_required"].includes(job.execution.kind) ||
        ["merged", "closed_unmerged"].includes(job.work)) throw new OperationRefused("operation_busy");
    const prior = await this.checkpoint(db, saved), response = next.pending?.proposal ?? next.messages.at(-1);
    const appended = next.messages.slice(prior.messages.length), systems = next.pending ? appended : appended.slice(0, -1);
    if (canonicalDigest(prior) !== saved.inputDigest || next.jobId !== saved.jobId || next.episodeId !== saved.episodeId || next.sessionId !== saved.sessionId ||
        canonicalDigest(next.model) !== saved.modelDigest || !isDeepStrictEqual(next.ownerReceipts, prior.ownerReceipts) ||
        !isDeepStrictEqual(next.segmentIds, [...prior.segmentIds, saved.segmentId]) || !isDeepStrictEqual(next.messages.slice(0, prior.messages.length), prior.messages) ||
        systems.some(message => message.role !== "system") || !response || response.role !== "assistant" || contentText(response.content, "") !== value.text ||
        (!next.pending && (!value.text || response.stopReason !== "stop")) || next.pending?.slots.some(slot => slot.kind !== "proposed") ||
        (value.usage.model !== null && value.usage.model !== prior.model.id)) throw new OperationRefused("operation_conflict");
    if (planCodingSettlement(next).kind === "reject") {
      const artifactId = randomUUID();
      await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",
        [value.ownerId,value.jobId,artifactId,codingJson.stringify({ kind: "model_capacity_evidence", version: 1,
          segmentId: saved.segmentId, inputDigest: saved.inputDigest, checkpointDigest, response })]);
      const rejected = await this.setState(db, saved, { kind: "rejected", reason: "checkpoint_capacity", checkpointDigest,
        artifactId, usage: value.usage, termination: value.termination });
      const { rows: [stream] } = await db.query<{ text: string }>("DELETE FROM birbcrew_ts.job_model_streams WHERE segment_id=$1 RETURNING text", [saved.segmentId]);
      if (stream) await this.jobs.append(db, saved.ownerId, saved.jobId, "model", { kind: "message_abandoned", messageId: `model:${saved.segmentId}`, text: stream.text });
      await this.jobs.append(db, saved.ownerId, saved.jobId, "system", { kind: "message", commandId: null, messageId: `model-capacity:${saved.segmentId}`,
        text: "The model's proposal cannot fit its results in this episode. No tools from that proposal ran. Send a follow-up asking for a smaller batch to continue." });
      await this.jobs.transition(db, saved.ownerId, saved.jobId, { desired: job.desired, execution: job.execution, work: "blocked" });
      return rejected;
    }
    await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$3 WHERE owner_id=$1 AND episode_id=$2`, [value.ownerId, saved.episodeId, codingJson.stringify(next)]);
    const result = await this.setState(db, saved, completed);
    if (value.text) await this.jobs.append(db, saved.ownerId, saved.jobId, "model", { kind: "message", messageId: `model:${saved.segmentId}`, commandId: null, text: value.text });
    await db.query("DELETE FROM birbcrew_ts.job_model_streams WHERE segment_id=$1", [saved.segmentId]);
    return result;
  }
  async refuseInput(db: PoolClient, input: unknown) {
    const value = target.extend({ budget: codingContextRefusal, termination: workerTermination }).parse(input), saved = await this.current(db, value);
    if (value.termination.workerId !== saved.workerId) throw new OperationRefused("operation_conflict");
    const rejected = state.parse({ kind: "input_rejected", reason: "context_capacity", providerRequests: 0, budget: value.budget, termination: value.termination });
    if (saved.state.kind === "input_rejected") {
      if (canonicalDigest(saved.state) !== canonicalDigest(rejected)) throw new OperationRefused("operation_conflict"); return saved;
    }
    if (saved.state.kind !== "started" || canonicalDigest(await this.checkpoint(db, saved)) !== saved.inputDigest) throw new OperationRefused("operation_conflict");
    if ((await db.query("SELECT 1 FROM birbcrew_ts.job_model_streams WHERE segment_id=$1", [saved.segmentId])).rowCount) throw new OperationRefused("operation_conflict");
    const job = await this.jobs.get(db, saved.ownerId, saved.jobId);
    if (job.desired === "stopped" || ["stopping", "interrupted", "stopped", "recovery_required"].includes(job.execution.kind) ||
        (await db.query(`SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND payload->>'kind' IN ('stop','interrupt')
          AND receipt->'outcome'->>'kind'='admitted' LIMIT 1`, [saved.jobId])).rowCount) throw new OperationRefused("operation_busy");
    const result = await this.setState(db, saved, rejected);
    await this.jobs.append(db, saved.ownerId, saved.jobId, "system", { kind: "message", commandId: null, messageId: `model-input-capacity:${saved.segmentId}`,
      text: "The current prompt exceeds the selected model's context budget. No model request was sent. The conversation history is preserved." });
    await this.jobs.transition(db, saved.ownerId, saved.jobId, { desired: job.desired, execution: job.execution, work: "blocked" });
    return result;
  }
  async abandon(db: PoolClient, input: unknown) {
    const value = target.extend({ reason, termination: workerTermination }).parse(input), saved = await this.current(db, value);
    if (value.termination.workerId !== saved.workerId) throw new OperationRefused("operation_conflict");
    if (saved.state.kind !== "reserved" && saved.state.kind !== "started" && saved.state.kind !== "abandoned") throw new OperationRefused("operation_conflict");
    if (saved.state.kind === "abandoned") {
      if (saved.state.reason !== value.reason || canonicalDigest(saved.state.termination) !== canonicalDigest(value.termination)) throw new OperationRefused("operation_conflict"); return saved;
    }
    if (saved.state.kind === "started" && (value.reason === "owner_steering" || value.reason === "paused")) throw new OperationRefused("operation_conflict");
    const checkpoint = await this.checkpoint(db, saved);
    const result = await this.setState(db, saved, { kind: "abandoned", reason: value.reason, wasStarted: saved.state.kind === "started", usage: { state: "unknown", model: checkpoint.model.id }, termination: value.termination });
    const { rows: [partial] } = await db.query<{ text: string }>("DELETE FROM birbcrew_ts.job_model_streams WHERE segment_id=$1 RETURNING text", [saved.segmentId]);
    if (partial) await this.jobs.append(db, saved.ownerId, saved.jobId, "model", { kind: "message_abandoned", messageId: `model:${saved.segmentId}`, text: partial.text });
    return result;
  }
  private async setState(db: PoolClient, saved: JobModelSegment, next: JobModelSegment["state"]) {
    const updated = segment.parse({ ...saved, state: next });
    await db.query(`UPDATE birbcrew_ts.job_model_segments SET state=$2 WHERE segment_id=$1`, [saved.segmentId, codingJson.stringify(updated.state)]);
    return updated;
  }
}
