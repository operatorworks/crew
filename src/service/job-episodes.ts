import { operationCompletion } from "./job-effect-contract.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { contentText } from "@earendil-works/pi-ai";
import { jobSchema } from "@birbcrew/client/contract";
import type { PiProfile } from "./pi.ts";
import { defaultInstructions } from "./pi-state.ts";
import { JobStore } from "./job-store.ts";
import { JobExecutions } from "./job-executions.ts";
import { JobModelSegments } from "./job-model-segments.ts";
import { OperationRefused } from "./job-operations.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { createCodingCheckpoint, appendCodingOwnerMessage, parseCodingCheckpoint, readyCodingCheckpoint, CodingCapacityError } from "./pi-coding-state.ts";
import { JobOwnerEvidence, OwnerEvidenceConflict } from "./job-owner-evidence.ts";
import { JobEpisodeBudget } from "./job-episode-budget.ts";
import { codingSummarySource } from "./job-episode-summary-source.ts";
import { runtimeWorkspaceSnapshotReceipt } from "./job-workspace-snapshot-contract.ts";
import { createCodingEpisodeReference } from "./pi-coding-episode-reference.ts";
import { episodeKey, episodeExecution, episodeContext, episodeRollover, episodeRootManifest, episodeOpenManifest, episodeManifest,
  episodeSourceFacts, episodeEffectSourceFacts, episodePendingFact, episodeEffectOperationFact, type EpisodeRollover } from "./job-episode-state.ts";

const busy = () => new OperationRefused("operation_busy");
const conflict = () => new OperationRefused("operation_conflict");

/** Owns source membership and successor activation. The existing inference
 * journal owns the single summary request, usage and physical worker receipt. */
export class JobEpisodes {
  private readonly jobs = new JobStore();
  private readonly executions = new JobExecutions();
  private readonly models = new JobModelSegments();
  private readonly budgets = new JobEpisodeBudget();
  private async read(db: PoolClient, input: z.infer<typeof episodeKey>) {
    const key = episodeKey.parse({ ownerId: input.ownerId, jobId: input.jobId }), job = await this.jobs.get(db, key.ownerId, key.jobId, true);
    const { rows: [row] } = await db.query(`SELECT e.checkpoint,e.manifest,e.rollover,e.predecessor,j.profile,j.instructions,j.memory_snapshot,j.last_admission::float8 AS revision
      FROM birbcrew_ts.job_episodes e JOIN birbcrew_ts.coding_jobs j USING(owner_id,job_id)
      WHERE e.owner_id=$1 AND e.job_id=$2 AND e.episode_id=$3`, [key.ownerId,key.jobId,job.activeEpisode]);
    if (!row) throw conflict();
    const checkpoint = row.checkpoint === null ? null : parseCodingCheckpoint(codingJson.read(row.checkpoint));
    if (checkpoint && (checkpoint.jobId !== key.jobId || checkpoint.episodeId !== job.activeEpisode)) throw conflict();
    return { key, job, row, checkpoint, rollover: episodeRollover.parse(codingJson.read(row.rollover)) };
  }
  async state(db: PoolClient, input: unknown) { const saved = await this.read(db, episodeKey.parse(input)); return saved.rollover; }
  async prepareWatch(db:PoolClient,input:unknown){
    const value=episodeKey.extend({publicationOperationId:z.uuid()}).parse(input),saved=await this.read(db,value);
    if(saved.rollover.kind!=="open")return {kind:"preparing" as const};
    const manifest=z.union([episodeRootManifest,episodeOpenManifest]).parse(codingJson.read(saved.row.manifest));
    const {rows:[row]}=await db.query(`SELECT event.sequence::float8 AS publication,
      COALESCE((SELECT max(owner.sequence) FROM birbcrew_ts.job_events owner WHERE owner.owner_id=$1 AND owner.job_id=$2
        AND owner.event->>'provenance'='owner' AND owner.event->'payload'->>'kind'='message'),0)::float8 AS owner
      FROM birbcrew_ts.job_operations operation JOIN birbcrew_ts.job_events event ON event.owner_id=operation.owner_id AND event.job_id=operation.job_id
        AND event.event->'payload'->>'operationId'=operation.operation_id::text AND event.event->'payload'->>'kind'='tool' AND event.event->'payload'->>'phase'='result'
      WHERE operation.owner_id=$1 AND operation.job_id=$2 AND operation.operation_id=$3 AND operation.kind='create_draft_pr'
        AND operation.state->>'kind'='completed' AND birbcrew_ts.job_metadata_acknowledged(operation)
      ORDER BY event.sequence DESC LIMIT 1`,[value.ownerId,value.jobId,value.publicationOperationId]);
    if(!row)throw conflict();
    const through=z.strictObject({publication:z.int().positive(),owner:z.int().nonnegative()}).parse(row);
    if(manifest.version===2 && manifest.sourceAfter>=Math.max(through.publication,through.owner))return {kind:"ready" as const};
    const last=saved.checkpoint?.messages.findLast(message=>message.role!=="system");
    if(last?.role!=="assistant" || last.stopReason!=="stop")throw busy();
    if(saved.job.work==="watching_pr")await this.jobs.transition(db,value.ownerId,value.jobId,{desired:saved.job.desired,execution:saved.job.execution,work:"implementing"});
    await this.request(db,{ownerId:value.ownerId,jobId:value.jobId,reason:"context"});
    return {kind:"preparing" as const};
  }
  async prepare(db: PoolClient, input: unknown) {
    const key = episodeKey.parse(input), saved = await this.read(db, key);
    if (saved.rollover.kind !== "open" || !saved.checkpoint || saved.checkpoint.pending?.slots.some(slot => slot.kind === "proposed") ||
        saved.job.desired !== "running" || ["paused","interrupted","stopping","stopped","recovery_required"].includes(saved.job.execution.kind) ||
        ["waiting_owner","watching_pr","merged","closed_unmerged"].includes(saved.job.work)) return saved.rollover;
    const execution = await this.executions.get(db, key); if (execution && execution.state.kind !== "released") return saved.rollover;
    const checkpoint = readyCodingCheckpoint(saved.checkpoint), last = checkpoint.messages.findLast(message => message.role !== "system");
    const continuing = last?.role === "user" || last?.role === "toolResult" || (last?.role === "custom" && last.customType === "crew.linked-effect-result.v1");
    const budget = await this.budgets.read(db, key);
    let reason: "admission" | "checkpoint" | "context" | null = continuing && !budget.modelFits ? "admission" : null;
    const { rows: [pending] } = await db.query("SELECT command_id,payload FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND receipt->'outcome'->>'kind'='admitted' AND payload->>'kind' IN ('create','message') ORDER BY admission_sequence LIMIT 1", [key.ownerId,key.jobId]);
    if (pending) {
      if (!budget.ownerFits) reason = "admission";
      else try { appendCodingOwnerMessage(checkpoint, { commandId: pending.command_id, text: z.object({ text: z.string() }).parse(pending.payload).text, timestamp: Date.now() }); }
      catch (error) { if (!(error instanceof CodingCapacityError)) throw error; reason = "checkpoint"; }
    }
    if (continuing) {
      const { rows: [rejected] } = await db.query("SELECT state->>'kind' AS kind,state->>'reason' AS reason FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND input_digest=$4 AND state->>'kind' IN ('input_rejected','rejected') LIMIT 1", [key.ownerId,key.jobId,saved.job.activeEpisode,canonicalDigest(checkpoint)]);
      if (rejected?.reason === "answer_context_capacity" && !pending) return saved.rollover;
      if (!reason && rejected && checkpoint.messages.some(message => message.role === "assistant" || message.role === "toolResult")) reason = rejected.kind === "input_rejected" ? "context" : "checkpoint";
    }
    return reason ? this.request(db, { ...key, reason }) : saved.rollover;
  }
  async summary(db: PoolClient, input: unknown) {
    const saved = await this.read(db, episodeKey.parse(input));
    const { rows: [row] } = await db.query("SELECT segment_id FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND purpose->>'kind'='episode_summary'", [saved.key.ownerId,saved.key.jobId,saved.job.activeEpisode]);
    return row ? this.models.get(db, { ownerId: saved.key.ownerId, segmentId: row.segment_id }) : null;
  }
  async blockCapture(db: PoolClient, input: unknown) {
    const scope = episodeExecution.parse(input); await this.executions.heartbeat(db, scope);
    const saved = await this.read(db, scope), current = saved.rollover;
    if (current.kind !== "source_pending") throw conflict();
    const { capture: _, kind: __, ...identity } = current;
    const blocked = episodeRollover.parse({ ...identity, kind: "source_blocked", failureRevision: saved.row.revision, failure: "source_unavailable" });
    await db.query("UPDATE birbcrew_ts.job_episodes SET rollover=$3 WHERE owner_id=$1 AND episode_id=$2", [scope.ownerId,saved.job.activeEpisode,codingJson.stringify(blocked)]);
    await this.jobs.transition(db, scope.ownerId, scope.jobId, { desired: saved.job.desired, execution: saved.job.execution, work: "blocked" });
    await this.jobs.append(db, scope.ownerId, scope.jobId, "system", { kind: "message", commandId: null, messageId: `episode-source-failed:${current.sourceId}:${saved.row.revision}`,
      text: "The conversation could not continue because its workspace snapshot was unavailable. History is preserved. Send a message or resume to retry the snapshot." });
    return blocked;
  }
  async retryCapture(db: PoolClient, input: unknown) {
    const saved = await this.read(db, episodeKey.parse(input)), current = saved.rollover;
    if (current.kind !== "source_blocked" || current.failure !== "source_unavailable" || saved.row.revision <= current.failureRevision ||
        saved.job.desired !== "running" || ["paused","interrupted","stopping","stopped","recovery_required"].includes(saved.job.execution.kind)) return current;
    if(!(await db.query(`SELECT 1 FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND admission_sequence>$3
      AND payload->>'kind' IN ('message','resume') AND receipt->'outcome'->>'kind' IN ('admitted','applied') LIMIT 1`,
      [saved.key.ownerId,saved.key.jobId,current.failureRevision])).rowCount)return current;
    const { kind: _, failure: __, failureRevision: ___, ...identity } = current;
    const pending = episodeRollover.parse({ ...identity, kind: "source_pending", capture: { kind: "unassigned" } });
    await db.query("UPDATE birbcrew_ts.job_episodes SET rollover=$3 WHERE owner_id=$1 AND episode_id=$2", [saved.key.ownerId,saved.job.activeEpisode,codingJson.stringify(pending)]);
    await this.jobs.transition(db, saved.key.ownerId, saved.key.jobId, { desired: saved.job.desired, execution: saved.job.execution, work: "implementing" });
    return pending;
  }
  private async context(db: PoolClient, key: z.infer<typeof episodeKey>) {
    const { rows: [row] } = await db.query("SELECT snapshot_id,body FROM birbcrew_ts.job_context_snapshots WHERE owner_id=$1 AND job_id=$2", [key.ownerId,key.jobId]);
    if (!row) throw busy();
    const body = episodeContext.parse(JSON.parse(z.string().max(2097152).parse(row.body)));
    if (canonicalDigest(body) !== row.snapshot_id) throw conflict(); return { id: z.string().parse(row.snapshot_id), body };
  }
  async pinProfile(db: PoolClient, input: unknown, profile: PiProfile): Promise<PiProfile> {
    const saved = await this.read(db, episodeKey.parse(input)), model = profile.model;
    const snapshot = episodeContext.parse({ version: 1, instructions: profile.instructions ?? defaultInstructions,
      policy: { model: { api: model.api, provider: model.provider, id: model.id }, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
        maxRequestBytes: model.inputLimits?.maxRequestBytes ?? null },
      jobSnapshotDigest: canonicalDigest({ profile: saved.row.profile, instructions: saved.row.instructions, memory: codingJson.read(saved.row.memory_snapshot) }), sdkVersion: VERSION });
    if (saved.checkpoint && canonicalDigest(saved.checkpoint.model) !== canonicalDigest(snapshot.policy.model)) throw conflict();
    const bytes = JSON.stringify(snapshot); if (Buffer.byteLength(bytes) > 2097152) throw conflict();
    await db.query("INSERT INTO birbcrew_ts.job_context_snapshots(owner_id,job_id,snapshot_id,body) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,job_id) DO NOTHING",
      [saved.key.ownerId,saved.key.jobId,canonicalDigest(snapshot),bytes]);
    const original = await this.context(db, saved.key);
    if (canonicalDigest(original.body.policy) !== canonicalDigest(snapshot.policy) || original.body.jobSnapshotDigest !== snapshot.jobSnapshotDigest || original.body.sdkVersion !== VERSION) throw conflict();
    return { ...profile, instructions: original.body.instructions ?? undefined };
  }
  private async settled(db: PoolClient, saved: Awaited<ReturnType<JobEpisodes["read"]>>, execution?: z.infer<typeof episodeExecution>) {
    if (saved.job.desired !== "running" || ["paused","interrupted","stopping","stopped","recovery_required"].includes(saved.job.execution.kind) ||
        ["merged","closed_unmerged","watching_pr"].includes(saved.job.work) || !saved.checkpoint || saved.checkpoint.pending?.slots.some(slot => slot.kind === "proposed")) throw busy();
    const claim = await this.executions.get(db, saved.key);
    if (claim && claim.state.kind !== "released" && (!execution || claim.generation !== execution.generation || claim.workerId !== execution.workerId || !["model","watch_repair"].includes(claim.origin.kind))) throw busy();
    if ((await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started')
      UNION ALL SELECT 1 FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL
      UNION ALL SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=$1 AND (
        (state->>'kind'='completed' AND NOT birbcrew_ts.job_result_settled(job_operations)) OR
        (state->>'kind' IN ('cancelled','cancelled_unstarted') AND delivered_at IS NULL))
      UNION ALL SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted'
        AND payload->>'kind' IN ('stop','interrupt','pause','resume') LIMIT 1`, [saved.key.jobId])).rowCount) throw busy();
  }
  private async owners(db: PoolClient, saved: Awaited<ReturnType<JobEpisodes["read"]>>) {
    if (!saved.checkpoint) throw conflict();
    const ids = saved.checkpoint.ownerReceipts.map(receipt => receipt.commandId);
    let owners: Awaited<ReturnType<JobOwnerEvidence["episode"]>>;
    try { owners = await new JobOwnerEvidence().episode(db, { ...saved.key, episodeId: saved.job.activeEpisode, ownerCommandIds: ids }); }
    catch (error) { if (error instanceof OwnerEvidenceConflict) throw conflict(); throw error; }
    const users = saved.checkpoint.messages.filter(message => message.role === "user");
    if (users.length !== saved.checkpoint.ownerReceipts.length) throw conflict();
    for (const [index,receipt] of saved.checkpoint.ownerReceipts.entries()) {
      if (canonicalDigest(contentText(users[index].content)) !== receipt.digest) throw conflict();
      if (!owners.some(owner => owner.commandId === receipt.commandId && owner.textDigest === receipt.digest)) throw conflict();
    }
    const answers = [...saved.checkpoint.messages.filter(message => message.role === "toolResult"),
      ...(saved.checkpoint.pending?.slots.flatMap(slot => slot.kind === "settled" ? [slot.result] : []) ?? [])];
    for (const owner of owners) if (owner.kind === "answer" && !ids.includes(owner.commandId) && !answers.some(answer => answer.toolName === "ask_owner" &&
      answer.toolCallId === owner.nativeCallId && !answer.isError && answer.content[0].text === owner.text)) throw conflict();
    return owners;
  }
  async request(db: PoolClient, input: unknown) {
    const value = episodeKey.extend({ reason: z.enum(["admission","checkpoint","context"]) }).parse(input), saved = await this.read(db, value);
    if (saved.rollover.kind !== "open") return saved.rollover;
    await this.settled(db, saved); if (!saved.checkpoint) throw conflict();
    const checkpoint = readyCodingCheckpoint(saved.checkpoint), context = await this.context(db, saved.key);
    const manifest = z.union([episodeRootManifest,episodeOpenManifest]).parse(codingJson.read(saved.row.manifest));
    const { rows } = await db.query("SELECT command_id,admission_sequence::float8 AS sequence,payload FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND receipt->'outcome'->>'kind'='admitted' ORDER BY admission_sequence LIMIT 257", [value.ownerId,value.jobId]);
    const pending = rows.map(row => episodePendingFact.parse({ commandId: row.command_id, admissionSequence: row.sequence, payloadDigest: canonicalDigest(codingJson.read(row.payload)) }));
    const hasOwnerMessage = rows.some(row => z.object({ kind: z.string() }).parse(row.payload).kind === "message" || z.object({ kind: z.string() }).parse(row.payload).kind === "create");
    const last = checkpoint.messages.findLast(message => message.role !== "system"), owners = await this.owners(db, saved), latestOwner = owners.at(-1);
    const continuing = !hasOwnerMessage && (last?.role === "user" || last?.role === "toolResult" || (last?.role === "custom" && last.customType === "crew.linked-effect-result.v1"));
    const continuation = continuing && latestOwner ? { kind: "owner", commandId: latestOwner.commandId, textDigest: latestOwner.textDigest,
      receiptDigest: latestOwner.receiptDigest, sourceEventSequence: latestOwner.sourceEventSequence, question: latestOwner.question } : { kind: "none" };
    const rollover = episodeRollover.parse({ kind: "source_pending", sourceId: randomUUID(), successorId: randomUUID(), checkpointDigest: canonicalDigest(checkpoint),
      sourceAfter: manifest.version === 2 ? manifest.sourceAfter : 0, sourceThrough: saved.job.latestEventSequence, contextId: context.id, continuation,
      pending, reason: value.reason, previousSummary: manifest.version === 2 ? manifest.previousSummary : { kind: "none" }, capture: { kind: "unassigned" } });
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$3,rollover=$4 WHERE owner_id=$1 AND episode_id=$2", [value.ownerId,saved.job.activeEpisode,
      codingJson.stringify(checkpoint),codingJson.stringify(rollover)]);
    return rollover;
  }
  async assignCapture(db: PoolClient, input: unknown) {
    const execution = episodeExecution.parse(input); await this.executions.heartbeat(db, execution);
    const saved = await this.read(db, execution); await this.settled(db, saved, execution);
    if (saved.rollover.kind === "source_captured") return saved.rollover;
    if (saved.rollover.kind !== "source_pending") throw busy();
    if (saved.rollover.capture.kind === "scoped" && saved.rollover.capture.generation === execution.generation && saved.rollover.capture.workerId === execution.workerId) return saved.rollover;
    const next = episodeRollover.parse({ ...saved.rollover, capture: { kind: "scoped", captureId: randomUUID(), generation: execution.generation, workerId: execution.workerId } });
    await db.query("UPDATE birbcrew_ts.job_episodes SET rollover=$3 WHERE owner_id=$1 AND episode_id=$2", [execution.ownerId,saved.job.activeEpisode,codingJson.stringify(next)]); return next;
  }
  private async operations(db: PoolClient, saved: Awaited<ReturnType<JobEpisodes["read"]>>) {
    const { rows } = await db.query(`SELECT o.operation_id,o.attempt_id,o.episode_id,o.generation::float8 AS generation,o.kind,o.origin_kind,o.native_call_id,
      o.parent_operation_id,o.owner_command_id,o.scope_artifact_id,o.scope_digest,o.cleanup_digest,o.input_digest,o.state,o.runtime_result_receipt,o.effect_result_receipt,o.backend,o.prepared_digest,
      o.linked_successor_id,r.source_finalization,COALESCE(n.artifact_id,o.linked_outcome_artifact_id) AS artifact_id
      FROM birbcrew_ts.job_operations o LEFT JOIN birbcrew_ts.job_native_results n USING(operation_id)
      LEFT JOIN birbcrew_ts.job_recovery_results r USING(operation_id)
      WHERE o.owner_id=$1 AND o.job_id=$2 AND (o.episode_id=$3 OR o.state->>'kind'='uncertain') ORDER BY o.operation_id LIMIT 4097`,
    [saved.key.ownerId,saved.key.jobId,saved.job.activeEpisode]);
    return rows.map(row => {
      const state = z.union([operationCompletion, z.object({ kind: z.enum(["cancelled","cancelled_unstarted","uncertain"]), reason: z.string() })]).parse(codingJson.read(row.state));
      const outcome = state.kind === "completed" ? { kind: state.kind, isError: state.result.isError, resultDigest: canonicalDigest(state.result), resultArtifactId: row.artifact_id,
        acknowledgmentDigest: row.effect_result_receipt !== null ? canonicalDigest(codingJson.read(row.effect_result_receipt)) :
          row.runtime_result_receipt === null ? null : canonicalDigest(codingJson.read(row.runtime_result_receipt)),
        ...(row.source_finalization ? { sourceFinalization: { kind: row.source_finalization.kind, commandId: row.source_finalization.commandId,
          evidenceDigest: row.source_finalization.evidenceDigest, completionDigest: row.source_finalization.completionDigest } } : {}),
        evidenceDigest: canonicalDigest("exit" in state ? state.exit : state.evidence), evidenceVersion: "exit" in state ? 1 : 2 } :
        state.kind === "uncertain" ? { kind: state.kind, reason: state.reason, linkedSuccessorId: row.linked_successor_id } : { kind: state.kind, reason: state.reason };
      return episodeEffectOperationFact.parse({ version: 2, backend: row.backend, preparedDigest: row.prepared_digest,
        operationId: row.operation_id, attemptId: row.attempt_id, episodeId: row.episode_id, generation: row.generation,
        kind: row.kind, origin: row.origin_kind === "native" ? { kind: "native", nativeCallId: row.native_call_id } : { kind: "owner_linked", predecessorId: row.parent_operation_id,
          commandId: row.owner_command_id, scopeArtifactId: row.scope_artifact_id, scopeDigest: row.scope_digest, cleanupDigest: row.cleanup_digest },
        inputDigest: row.input_digest, state: outcome, stateDigest: canonicalDigest(codingJson.read(row.state)) });
    });
  }
  async capture(db: PoolClient, input: unknown) {
    const { observation, installationId, ...execution } = episodeExecution.extend({ observation: runtimeWorkspaceSnapshotReceipt, installationId: z.uuid() }).parse(input);
    await this.executions.heartbeat(db, execution); const saved = await this.read(db, execution); await this.settled(db, saved, execution);
    if (observation.jobId !== execution.jobId || observation.generation !== execution.generation || observation.installationId !== installationId) throw conflict();
    if (saved.rollover.kind === "source_captured") {
      const manifest = episodeManifest.parse(codingJson.read(saved.row.manifest));
      if (canonicalDigest(manifest.workspace) !== canonicalDigest(observation)) throw conflict(); return saved.rollover;
    }
    const current = saved.rollover;
    if (current.kind !== "source_pending" || current.capture.kind !== "scoped" || current.capture.captureId !== observation.captureId ||
        current.capture.generation !== execution.generation || current.capture.workerId !== execution.workerId || observation.jobId !== execution.jobId ||
        observation.generation !== execution.generation || observation.installationId !== installationId || !saved.checkpoint ||
        canonicalDigest(saved.checkpoint) !== current.checkpointDigest) throw conflict();
    const context = await this.context(db, execution); if (context.id !== current.contextId) throw conflict();
    const owners = await this.owners(db, saved), operations = await this.operations(db, saved);
    if (owners.some(owner => owner.appliedSequence > current.sourceThrough || owner.sourceEventSequence > current.sourceThrough)) throw conflict();
    const facts = episodeEffectSourceFacts.parse({ context: context.body, owners, operations, pending: current.pending });
    const { capture: _, kind: __, ...identity } = current;
    const { pending: ___, ...manifestIdentity } = identity;
    const manifest = episodeManifest.parse({ ...manifestIdentity, version: 3, kind: "episode_continuation_source", jobId: execution.jobId, episodeId: saved.job.activeEpisode,
      snapshot: { contextId: context.id, instructionsDigest: canonicalDigest(context.body.instructions), memoryDigest: canonicalDigest(codingJson.read(saved.row.memory_snapshot)), profileId: saved.row.profile, policy: context.body.policy },
      ownerSet: { digest: canonicalDigest(owners), count: owners.length }, operationSet: { digest: canonicalDigest(operations), count: operations.length,
        completed: operations.filter(operation => operation.state.kind === "completed").length, errors: operations.filter(operation => operation.state.kind === "completed" && operation.state.isError).length,
        cancelled: operations.filter(operation => operation.state.kind === "cancelled" || operation.state.kind === "cancelled_unstarted").length,
        retainedUnknown: operations.filter(operation => operation.state.kind === "uncertain").length }, pendingSet: { digest: canonicalDigest(current.pending), count: current.pending.length }, workspace: observation,
      branch: saved.job.branch === null ? { kind: "unavailable" } : { kind: "recorded", value: saved.job.branch }, pullRequest: saved.job.pullRequest === null ? { kind: "unavailable" } : { kind: "recorded", value: saved.job.pullRequest } });
    const source = codingSummarySource.parse({ kind: "episode_summary_source", version: 3, checkpoint: saved.checkpoint, manifest, facts });
    await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",
      [execution.ownerId,execution.jobId,current.sourceId,codingJson.stringify(source)]);
    const rollover = episodeRollover.parse({ ...identity, kind: "source_captured", sourceDigest: canonicalDigest(source) });
    await db.query("UPDATE birbcrew_ts.job_episodes SET manifest=$3,rollover=$4 WHERE owner_id=$1 AND episode_id=$2",
      [execution.ownerId,saved.job.activeEpisode,codingJson.stringify(manifest),codingJson.stringify(rollover)]); return rollover;
  }
  async activate(db: PoolClient, input: unknown) {
    const value = episodeKey.extend({ episodeId: z.uuid() }).parse(input), saved = await this.read(db, value);
    if (saved.job.activeEpisode !== value.episodeId) {
      const { rows: [prior] } = await db.query("SELECT rollover FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3", [value.ownerId,value.jobId,value.episodeId]);
      if (!prior) throw conflict();
      const source = episodeRollover.parse(codingJson.read(prior.rollover));
      if (source.kind !== "source_captured" || source.successorId !== saved.job.activeEpisode || saved.row.predecessor !== value.episodeId || !saved.checkpoint) throw conflict();
      return saved.checkpoint;
    }
    await this.settled(db, saved); const current = saved.rollover;
    if (current.kind !== "source_captured" || !saved.checkpoint) throw busy();
    const { rows: [row] } = await db.query("SELECT segment_id FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND purpose->>'kind'='episode_summary'", [value.ownerId,value.jobId,value.episodeId]);
    if (!row) throw busy(); const summary = await this.models.get(db, { ownerId: value.ownerId, segmentId: row.segment_id });
    if (summary.purpose.kind !== "episode_summary" || summary.state.kind !== "summary_completed" || summary.purpose.request.sourceId !== current.sourceId || summary.purpose.request.sourceDigest !== current.sourceDigest) throw busy();
    const claim = await this.executions.get(db, saved.key);
    if (!claim || claim.state.kind !== "released" || claim.workerId !== summary.workerId || claim.generation !== summary.generation || !["model","watch_repair"].includes(claim.origin.kind) ||
        canonicalDigest(claim.state.termination) !== canonicalDigest(summary.state.termination)) throw busy();
    const { rows: [artifact] } = await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3", [value.ownerId,value.jobId,current.sourceId]);
    const source = codingSummarySource.parse(codingJson.read(artifact?.body));
    if (source.version === 1 || canonicalDigest(source) !== current.sourceDigest || canonicalDigest(source.checkpoint) !== current.checkpointDigest ||
        canonicalDigest(saved.checkpoint) !== current.checkpointDigest || canonicalDigest(source.manifest) !== canonicalDigest(codingJson.read(saved.row.manifest))) throw conflict();
    const facts = source.version === 2 ? episodeSourceFacts.parse(source.facts) : episodeEffectSourceFacts.parse(source.facts);
    const manifest = episodeManifest.parse(source.manifest), context = await this.context(db, saved.key);
    if (manifest.version !== source.version) throw conflict();
    if (manifest.jobId !== value.jobId || manifest.episodeId !== value.episodeId || manifest.sourceId !== current.sourceId || manifest.successorId !== current.successorId ||
        manifest.ownerSet.digest !== canonicalDigest(facts.owners) || manifest.operationSet.digest !== canonicalDigest(facts.operations) ||
        manifest.pendingSet.digest !== canonicalDigest(facts.pending) || canonicalDigest(facts.context) !== context.id || context.id !== manifest.contextId) throw conflict();
    const at = Date.now(), summaryDigest = canonicalDigest(summary.state.text);
    const reference = createCodingEpisodeReference({ jobId: value.jobId, episodeId: current.successorId, predecessorEpisodeId: value.episodeId,
      sourceId: current.sourceId, sourceDigest: current.sourceDigest, manifestDigest: canonicalDigest(manifest), summarySegmentId: summary.segmentId,
      continuationQuestion: current.continuation.kind === "owner" ? current.continuation.question : null, timestamp: at, text: summary.state.text });
    let checkpoint = parseCodingCheckpoint({ ...createCodingCheckpoint({ jobId: value.jobId, episodeId: current.successorId, model: saved.checkpoint.model }), messages: [reference] });
    if (current.continuation.kind === "owner") {
      const continuation = current.continuation, owner = facts.owners.find(owner => owner.commandId === continuation.commandId);
      if (!owner || owner.textDigest !== continuation.textDigest || owner.receiptDigest !== continuation.receiptDigest || owner.sourceEventSequence !== continuation.sourceEventSequence) throw conflict();
      const receipt = await this.jobs.receipt(db, value.ownerId, value.jobId, owner.commandId);
      if (receipt.outcome.kind !== "applied" || canonicalDigest(receipt) !== owner.receiptDigest) throw conflict();
      checkpoint = appendCodingOwnerMessage(checkpoint, { commandId: owner.commandId, text: owner.text, timestamp: at });
    }
    const open = episodeOpenManifest.parse({ version: 2, kind: "episode_open", sourceAfter: current.sourceThrough,
      previousSummary: { kind: "summary", episodeId: value.episodeId, sourceId: current.sourceId, sourceDigest: current.sourceDigest, segmentId: summary.segmentId, summaryDigest } });
    await db.query("INSERT INTO birbcrew_ts.job_episodes(owner_id,job_id,episode_id,predecessor,manifest,checkpoint) VALUES($1,$2,$3,$4,$5,$6)",
      [value.ownerId,value.jobId,current.successorId,value.episodeId,codingJson.stringify(open),codingJson.stringify(checkpoint)]);
    const next = jobSchema.parse({ ...saved.job, activeEpisode: current.successorId });
    await db.query("UPDATE birbcrew_ts.coding_jobs SET state=$3 WHERE owner_id=$1 AND job_id=$2", [value.ownerId,value.jobId,JSON.stringify(next)]);
    await this.jobs.transition(db, value.ownerId, value.jobId, { desired: next.desired, execution: { kind: "idle" }, work: "implementing" });
    await this.jobs.wake(db, value.ownerId, value.jobId); return checkpoint;
  }
}
