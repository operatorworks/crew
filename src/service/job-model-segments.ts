import { workerTermination } from "./job-operation-contract.ts";
import { watchModelRefusal } from "./job-watch-limit.ts";
import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { contentText } from "@earendil-works/pi-ai";
import { operationIdSchema, utf8Text } from "@birbcrew/client/contract";
import { JobExecutions } from "./job-executions.ts";
import { JobStore } from "./job-store.ts";
import { OperationRefused } from "./job-operations.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { parseCodingCheckpoint, readyCodingCheckpoint } from "./pi-coding-state.ts";
import { segmentUsage } from "./usage-capture.ts";
import { JobCodingCapacity } from "./job-coding-capacity.ts";
import { codingContextRefusal } from "./pi-coding-context.ts";
import { codingSummaryInput } from "./pi-coding-summary-state.ts";
import { codingSummarySource, codingSummaryRequest } from "./job-episode-summary-source.ts";
import { JobEpisodeBudget } from "./job-episode-budget.ts";

const scope = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid(), generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid() });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const target = scope.extend({ segmentId: z.uuid() });
const reason = z.enum(["interrupted", "stopped", "worker_lost", "failed", "owner_steering", "paused"]);
const state = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reserved") }),
  z.strictObject({ kind: z.literal("started") }),
  z.strictObject({ kind: z.literal("completed"), checkpointDigest: digest, text: utf8Text(65536), usage: segmentUsage, termination: workerTermination }),
  z.strictObject({ kind: z.literal("rejected"), reason: z.enum(["checkpoint_capacity", "answer_context_capacity"]), checkpointDigest: digest,
    artifactId: z.uuid(), usage: segmentUsage, termination: workerTermination }),
  z.strictObject({ kind: z.literal("input_rejected"), reason: z.literal("context_capacity"), providerRequests: z.literal(0),
    budget: codingContextRefusal, termination: workerTermination }),
  watchModelRefusal.extend({kind:z.literal("watch_rejected"),providerRequests:z.literal(0),termination:workerTermination}),
  z.strictObject({ kind: z.literal("summary_completed"), text: utf8Text(32768).min(1), responseDigest: digest, usage: segmentUsage, termination: workerTermination }),
  z.strictObject({ kind: z.literal("summary_rejected"), reason: z.literal("invalid_summary"), artifactId: z.uuid(), responseDigest: digest, usage: segmentUsage, termination: workerTermination }),
  z.strictObject({ kind: z.literal("abandoned"), reason, wasStarted: z.boolean(), usage: segmentUsage.options[1], termination: workerTermination }),
]);
const purpose = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("coding") }),
  z.strictObject({ kind: z.literal("episode_summary"), request: codingSummaryInput })]);
const segment = target.extend({ episodeId: z.uuid(), sessionId: z.uuid(), inputDigest: digest, modelDigest: digest, purpose, state })
  .refine(value => value.state.kind === "reserved" || value.state.kind === "started" || value.state.termination.workerId === value.workerId)
  .refine(value => value.purpose.kind !== "episode_summary" || (value.purpose.request.jobId === value.jobId && value.purpose.request.episodeId === value.episodeId &&
    value.purpose.request.sessionId === value.sessionId && canonicalDigest(value.purpose.request) === value.inputDigest && canonicalDigest(value.purpose.request.model) === value.modelDigest))
  .refine(value => ["summary_completed", "summary_rejected"].includes(value.state.kind) ? value.purpose.kind === "episode_summary" :
    !["completed", "rejected"].includes(value.state.kind) || value.purpose.kind === "coding");
export type JobModelSegment = z.infer<typeof segment>;
const columns = `owner_id AS "ownerId",job_id AS "jobId",generation::float8 AS generation,worker_id AS "workerId",episode_id AS "episodeId",
  segment_id AS "segmentId",session_id AS "sessionId",input_digest AS "inputDigest",model_digest AS "modelDigest",purpose,state`;

/** Native inference history, separate from the sole repository-operation journal.
 * One execution owns one model cycle. Commit its first-start decision before
 * launching Pi; a retry reconciles that cycle and never asks the provider again. */
export class JobModelSegments {
  private readonly executions = new JobExecutions();
  private readonly jobs = new JobStore();
  private readonly budgets = new JobEpisodeBudget();
  private readonly capacity = new JobCodingCapacity();
  private async authority(db: PoolClient, value: z.infer<typeof scope>) {
    const execution=await this.executions.heartbeat(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId });
    if(execution.origin.kind!=="model" && execution.origin.kind!=="watch_repair")throw new OperationRefused("operation_busy");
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
  private async eligible(db: PoolClient, value: z.infer<typeof scope>, summary = false) {
    const job = await this.jobs.get(db, value.ownerId, value.jobId);
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted'
      AND (NOT $2::boolean OR payload->>'kind' NOT IN ('create','message'))
      UNION ALL SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1) LIMIT 1`, [value.jobId, summary]);
    if (rowCount || job.desired !== "running" || ["waiting_owner", "watching_pr", "merged", "closed_unmerged"].includes(job.work) ||
        ["stopping", "paused", "interrupted", "stopped", "recovery_required"].includes(job.execution.kind)) throw new OperationRefused("operation_busy");
    return job;
  }
  async reserve(db: PoolClient, input: unknown) {
    const value = scope.extend({ episodeId: z.uuid() }).parse(input); await this.authority(db, value);
    const { rows: [prior] } = await db.query(`SELECT ${columns} FROM birbcrew_ts.job_model_segments WHERE worker_id=$1`, [value.workerId]);
    if (prior) {
      const saved = segment.parse(codingJson.read(prior));
      if (saved.ownerId !== value.ownerId || saved.jobId !== value.jobId || saved.generation !== value.generation || saved.episodeId !== value.episodeId || saved.purpose.kind !== "coding") throw new OperationRefused("operation_conflict");
      return saved;
    }
    const job = await this.eligible(db, value);
    if (job.activeEpisode !== value.episodeId) throw new OperationRefused("operation_conflict");
    if ((await db.query(`SELECT 1 FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND rollover->>'kind'<>'open'
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND purpose->>'kind'='episode_summary' LIMIT 1`,
      [value.ownerId,value.jobId,value.episodeId])).rowCount) throw new OperationRefused("operation_busy");
    const prepared = readyCodingCheckpoint(await this.checkpoint(db, value));
    if ((await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3
      AND input_digest=$4 AND state->>'kind' IN ('rejected','input_rejected','watch_rejected') LIMIT 1`, [value.ownerId,value.jobId,value.episodeId,canonicalDigest(prepared)])).rowCount) throw new OperationRefused("operation_busy");
    const last = prepared.messages.findLast(message => message.role !== "system");
    const watchInput=last?.role==="custom" && last.customType==="crew.pr-feedback.v1";
    const watchIndex=prepared.messages.findLastIndex(message=>message.role==="custom" && message.customType==="crew.pr-feedback.v1");
    const watchReference=prepared.messages[watchIndex];
    const watchBound=watchReference?.role==="custom" && watchReference.customType==="crew.pr-feedback.v1" &&
      !prepared.messages.slice(watchIndex+1).some(message=>message.role==="user");
    if(watchBound){
      const claim=await this.executions.get(db,{ownerId:value.ownerId,jobId:value.jobId});
      if(claim?.workerId!==value.workerId || claim.origin.kind!=="watch_repair" || claim.origin.watchId!==watchReference.details.report.watchId ||
        claim.origin.cycleId!==watchReference.details.report.cycleId)throw new OperationRefused("operation_conflict");
    }
    if (last?.role === "custom" && last.customType === "crew.episode-summary.v1") throw new OperationRefused("operation_busy");
    if ((!prepared.messages.some(message => message.role === "user") && !watchBound) || prepared.segmentIds.length >= 128) throw new OperationRefused("recovery_required");
    if (last?.role !== "user" && last?.role !== "toolResult" && !(last?.role === "custom" && last.customType === "crew.linked-effect-result.v1") && !watchInput) throw new OperationRefused("operation_busy");
    await this.budgets.admitModel(db, { ownerId: value.ownerId, jobId: value.jobId });
    const saved = segment.parse({ ...value, segmentId: randomUUID(), sessionId: prepared.sessionId, inputDigest: canonicalDigest(prepared), modelDigest: canonicalDigest(prepared.model), purpose: { kind: "coding" }, state: { kind: "reserved" } });
    await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$3 WHERE owner_id=$1 AND episode_id=$2`, [value.ownerId, value.episodeId, codingJson.stringify(prepared)]);
    await db.query(`INSERT INTO birbcrew_ts.job_model_segments(owner_id,job_id,generation,worker_id,episode_id,segment_id,session_id,input_digest,model_digest,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [saved.ownerId, saved.jobId, saved.generation, saved.workerId, saved.episodeId, saved.segmentId, saved.sessionId, saved.inputDigest, saved.modelDigest, codingJson.stringify(saved.state)]);
    return saved;
  }
  private async summarySource(db: PoolClient, ownerId: string, sourceId: string) {
    const { rows: [row] } = await db.query("SELECT job_id,body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND artifact_id=$2", [ownerId,sourceId]);
    if (!row) throw new OperationRefused("not_found");
    const source = codingSummarySource.parse(codingJson.read(row.body));
    if (source.checkpoint.jobId !== row.job_id) throw new OperationRefused("operation_conflict"); return source;
  }
  private async matchesInput(db: PoolClient, saved: JobModelSegment) {
    const checkpoint = await this.checkpoint(db, saved);
    if (saved.purpose.kind === "coding") return canonicalDigest(checkpoint) === saved.inputDigest;
    const source = await this.summarySource(db, saved.ownerId, saved.purpose.request.sourceId);
    const { rows: [row] } = await db.query("SELECT manifest FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND episode_id=$2", [saved.ownerId,saved.episodeId]);
    return canonicalDigest(source) === saved.purpose.request.sourceDigest && canonicalDigest(source.checkpoint) === canonicalDigest(checkpoint) &&
      canonicalDigest(source.manifest) === canonicalDigest(codingJson.read(row?.manifest));
  }
  async reserveSummary(db: PoolClient, input: unknown) {
    const value = scope.extend({ episodeId: z.uuid(), sourceId: z.uuid() }).parse(input); await this.authority(db, value);
    const { rows: [prior] } = await db.query(`SELECT ${columns} FROM birbcrew_ts.job_model_segments WHERE worker_id=$1`, [value.workerId]);
    if (prior) {
      const saved = segment.parse(codingJson.read(prior));
      if (saved.ownerId !== value.ownerId || saved.jobId !== value.jobId || saved.generation !== value.generation || saved.episodeId !== value.episodeId ||
          saved.purpose.kind !== "episode_summary" || saved.purpose.request.sourceId !== value.sourceId) throw new OperationRefused("operation_conflict"); return saved;
    }
    const job = await this.eligible(db, value, true);
    if (job.activeEpisode !== value.episodeId) throw new OperationRefused("operation_conflict");
    if ((await db.query(`SELECT 1 FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL
      UNION ALL SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=$1 AND (
        (state->>'kind'='completed' AND (delivered_at IS NULL OR NOT birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt))) OR
        (state->>'kind'='cancelled_unstarted' AND delivered_at IS NULL))
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND episode_id=$2 AND purpose->>'kind'='episode_summary' LIMIT 1`, [value.jobId,value.episodeId])).rowCount) throw new OperationRefused("operation_busy");
    const current = await this.checkpoint(db, value);
    if (current.pending?.slots.some(slot => slot.kind === "proposed")) throw new OperationRefused("operation_busy");
    const prepared = readyCodingCheckpoint(current), source = await this.summarySource(db, value.ownerId, value.sourceId);
    const request = codingSummaryRequest({ sourceId: value.sourceId, source, sessionId: randomUUID() });
    const saved = segment.parse({ ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, workerId: value.workerId, episodeId: value.episodeId,
      segmentId: randomUUID(), sessionId: request.sessionId, inputDigest: canonicalDigest(request), modelDigest: canonicalDigest(prepared.model),
      purpose: { kind: "episode_summary", request }, state: { kind: "reserved" } });
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$3 WHERE owner_id=$1 AND episode_id=$2", [value.ownerId,value.episodeId,codingJson.stringify(prepared)]);
    if (!await this.matchesInput(db, saved)) throw new OperationRefused("operation_conflict");
    await db.query(`INSERT INTO birbcrew_ts.job_model_segments(owner_id,job_id,generation,worker_id,episode_id,segment_id,session_id,input_digest,model_digest,purpose,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [saved.ownerId,saved.jobId,saved.generation,saved.workerId,saved.episodeId,saved.segmentId,
        saved.sessionId,saved.inputDigest,saved.modelDigest,codingJson.stringify(saved.purpose),codingJson.stringify(saved.state)]);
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
    await this.eligible(db, value, saved.purpose.kind === "episode_summary");
    if (!await this.matchesInput(db, saved)) throw new OperationRefused("operation_conflict");
    const job = await this.jobs.get(db, value.ownerId, value.jobId);
    await this.jobs.transition(db, value.ownerId, value.jobId, { desired: job.desired, work: "implementing",
      execution: { kind: "running", operationId: operationIdSchema.parse(saved.segmentId), generation: value.generation } });
    return { kind: "start", segment: await this.setState(db, saved, { kind: "started" }) } as const;
  }
  async recordText(db: PoolClient, input: unknown) {
    const value = target.extend({ text: utf8Text(65536).min(1) }).parse(input);
    const saved = await this.current(db, value), job = await this.jobs.get(db, value.ownerId, value.jobId);
    if (saved.purpose.kind !== "coding" || saved.state.kind !== "started" || job.execution.kind !== "running" || job.execution.operationId !== saved.segmentId ||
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
    if (saved.purpose.kind !== "coding") throw new OperationRefused("operation_conflict");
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
    const capacity = await this.capacity.plan(db, { ownerId: value.ownerId, jobId: value.jobId }, next);
    if (capacity.kind === "reject") {
      const artifactId = randomUUID();
      await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",
        [value.ownerId,value.jobId,artifactId,codingJson.stringify({ kind: "model_capacity_evidence", version: 1,
          segmentId: saved.segmentId, inputDigest: saved.inputDigest, checkpointDigest, response })]);
      const rejected = await this.setState(db, saved, { kind: "rejected", reason: capacity.reason === "answer_context" ? "answer_context_capacity" : "checkpoint_capacity", checkpointDigest,
        artifactId, usage: value.usage, termination: value.termination });
      const { rows: [stream] } = await db.query<{ text: string }>("DELETE FROM birbcrew_ts.job_model_streams WHERE segment_id=$1 RETURNING text", [saved.segmentId]);
      if (stream) await this.jobs.append(db, saved.ownerId, saved.jobId, "model", { kind: "message_abandoned", messageId: `model:${saved.segmentId}`, text: stream.text });
      await this.jobs.append(db, saved.ownerId, saved.jobId, "system", { kind: "message", commandId: null, messageId: `model-capacity:${saved.segmentId}`,
        text: capacity.reason === "answer_context" ? "This question cannot reserve enough space for a full answer. No tools from the proposal ran. Send the information as a message to continue." :
          "The model's proposal cannot fit its results in this episode. No tools from that proposal ran. Send a follow-up asking for a smaller batch to continue." });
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
    if (saved.state.kind !== "started" || !await this.matchesInput(db, saved)) throw new OperationRefused("operation_conflict");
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
  async refuseWatchInput(db:PoolClient,input:unknown){
    const value=target.extend({...watchModelRefusal.shape,termination:workerTermination}).parse(input),saved=await this.current(db,value);
    if(value.termination.workerId!==saved.workerId)throw new OperationRefused("operation_conflict");
    const rejected=state.parse({kind:"watch_rejected",cycleId:value.cycleId,reason:value.reason,providerRequests:0,termination:value.termination});
    if(saved.state.kind==="watch_rejected"){
      if(canonicalDigest(saved.state)!==canonicalDigest(rejected))throw new OperationRefused("operation_conflict");return saved;
    }
    const claim=await this.executions.get(db,{ownerId:value.ownerId,jobId:value.jobId});
    if(saved.state.kind!=="started" || !await this.matchesInput(db,saved) || claim?.workerId!==saved.workerId ||
      claim.origin.kind!=="watch_repair" || claim.origin.cycleId!==value.cycleId ||
      (await db.query("SELECT 1 FROM birbcrew_ts.job_model_streams WHERE segment_id=$1",[saved.segmentId])).rowCount)throw new OperationRefused("operation_conflict");
    const updated=await this.setState(db,saved,rejected),job=await this.jobs.get(db,value.ownerId,value.jobId);
    await this.jobs.append(db,value.ownerId,value.jobId,"system",{kind:"message",messageId:`watch-model-limit:${saved.segmentId}`,commandId:null,
      text:value.reason==="token_limit"?"Automatic repair reached its model budget before another request was sent.":
        value.reason==="timed_out"?"Automatic repair reached its time limit before another model request was sent.":"Automatic repair yielded before another model request was sent."});
    if(job.desired==="running" && !["merged","closed_unmerged"].includes(job.work))await this.jobs.transition(db,value.ownerId,value.jobId,{desired:job.desired,execution:job.execution,work:"blocked"});
    return updated;
  }
  async completeSummary(db: PoolClient, input: unknown) {
    const value = target.extend({ accepted: z.boolean(), sourceId: z.uuid(), sourceDigest: digest, responseDigest: digest,
      text: z.string().max(65536).refine(text => text.isWellFormed() && Buffer.byteLength(text) <= 65536), usage: segmentUsage, termination: workerTermination }).parse(input);
    const saved = await this.current(db, value);
    if (saved.purpose.kind !== "episode_summary" || saved.purpose.request.sourceId !== value.sourceId || saved.purpose.request.sourceDigest !== value.sourceDigest ||
        value.termination.workerId !== saved.workerId || (value.accepted && value.usage.model !== null && value.usage.model !== saved.purpose.request.model.id)) throw new OperationRefused("operation_conflict");
    if (saved.state.kind === "summary_completed" || saved.state.kind === "summary_rejected") {
      if ((saved.state.kind === "summary_completed") !== value.accepted || saved.state.responseDigest !== value.responseDigest ||
          (saved.state.kind === "summary_completed" && saved.state.text !== value.text) || canonicalDigest(saved.state.usage) !== canonicalDigest(value.usage) ||
          canonicalDigest(saved.state.termination) !== canonicalDigest(value.termination)) throw new OperationRefused("operation_conflict"); return saved;
    }
    if (saved.state.kind !== "started" || !await this.matchesInput(db, saved)) throw new OperationRefused("operation_conflict");
    const job = await this.jobs.get(db, value.ownerId, value.jobId, true);
    if (job.desired === "stopped" || ["stopping", "interrupted", "stopped", "recovery_required"].includes(job.execution.kind) ||
        (await db.query(`SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted'
          AND payload->>'kind' IN ('stop','interrupt') LIMIT 1`, [value.jobId])).rowCount) throw new OperationRefused("operation_busy");
    if (value.accepted) return this.setState(db, saved, state.parse({ kind: "summary_completed", text: value.text, responseDigest: value.responseDigest,
      usage: value.usage, termination: value.termination }));
    const artifactId = randomUUID();
    await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)", [value.ownerId,value.jobId,artifactId,
      codingJson.stringify({ kind: "invalid_episode_summary", sourceId: value.sourceId, sourceDigest: value.sourceDigest, responseDigest: value.responseDigest, text: value.text, usage: value.usage })]);
    const result = await this.setState(db, saved, { kind: "summary_rejected", reason: "invalid_summary", artifactId,
      responseDigest: value.responseDigest, usage: value.usage, termination: value.termination });
    await this.jobs.append(db, value.ownerId, value.jobId, "system", { kind: "message", commandId: null, messageId: `summary-failed:${saved.segmentId}`,
      text: "The conversation summary could not be completed. History is preserved, and no further summary request will be sent automatically." });
    await this.jobs.transition(db, value.ownerId, value.jobId, { desired: job.desired, execution: job.execution, work: "blocked" });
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
