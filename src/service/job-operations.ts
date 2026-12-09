import { jobWatchScopeBudgetResult } from "./job-watch-budget-contract.ts";
import { brokerAttempt } from "./job-broker-contract.ts";
import { brokerMetadataFactsMatch } from "./job-broker-facts.ts";
import { operationCompletion, effectCompletion, effectRetirement, retirementMatchesCompletion, completionContainerExit } from "./job-effect-contract.ts";
import { containerCompletion, containerExitEvidence, operationResult, workerTermination } from "./job-operation-contract.ts";
import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { jobSchema, jobActionSchema, commandReceiptSchema, codingToolKind, workspaceToolKind, operationIdSchema } from "@birbcrew/client/contract";
import { canonical, canonicalDigest, hasProtoKey } from "./canonical-json.ts";
import { codingCalls, parseCodingCheckpoint, requireCodingReferenceCapacity } from "./pi-coding-state.ts";
import { jobToolCatalogMatches, jobOperationDescriptor, operationFirstStartProtocol, operationBackend, operationCapability, parseCodingProposal } from "./job-tool-catalog.ts";
import { prepareCheckoutSource } from "./job-checkout-source.ts";
import { checkoutOperationPreparation, runtimeCheckoutRequest } from "./job-runtime-checkout-contract.ts";
import { freezeOperationPreparation, freezeSourceInput } from "./job-freeze-contract.ts";
import { qualificationOperationPreparation } from "./job-qualification-contract.ts";
import { runtimeQualificationAttempt } from "./job-runtime-qualification-contract.ts";
import { prepareQualificationSource } from "./job-qualification-source.ts";
import { prepareCandidateSource, candidateCaptureFromSource } from "./job-candidate-source.ts";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { runtimeCheckoutAttempt } from "./job-runtime-contract.ts";
import { operationPreparation, prepareWorkspaceOperation } from "./job-operation-preparation.ts";
import { physicalStartTarget, physicalStartProtocol } from "./job-physical-start-contract.ts";
import { runtimeWorkspaceAttempt, runtimeLinkedOperation, runtimeLinkedScope } from "./job-runtime-state.ts";
import { JobStore } from "./job-store.ts";
import { linkedScopeArtifact } from "./job-recovery-scope-schema.ts";
import { appendToolObservation } from "./job-tool-observation.ts";
import { JobPublication } from "./job-publication.ts";
import { JobCodingCapacity } from "./job-coding-capacity.ts";
import { jobPreparationInput } from "./job-preparation-input.ts";
import { recordWatchResolutionSource } from "./job-watch-resolution-sources.ts";
import { publicationReadbackJournal, publicationReadTerminal, metadataReadRecipeMatchesPermission } from "./job-publication-readback-contract.ts";
import { effectsObservation, effectsObservationMatches } from "./job-effects-contract.ts";
import { operationEffectAcknowledgment } from "./job-operation-effects.ts";
import { jobSourceFinalization } from "./job-source-result-contract.ts";

const uuid = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ownerId = z.string().min(1).max(256);
const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const scope = z.strictObject({ ownerId, jobId: uuid, generation });
const operationInputBytes = 512 * 1024;
export const operationKind = codingToolKind;
const uncertainReason = z.enum(["lost_reply", "handle_unproven", "termination_unproven", "result_unproven"]);
const cancellationReason = z.enum(["owner_control", "owner_recovery", "owner_steering", "owner_question", "owner_approval", "execution_cancelled", "installation_maintenance", "input_limit", "capacity_limit", "publication_state_changed", "repair_limit"]);
const dispatched = z.strictObject({ kind: z.literal("dispatched") });
const uncertain = z.strictObject({ kind: z.literal("uncertain"), reason: uncertainReason });
const completed = operationCompletion;
const state = z.union([
  z.strictObject({ kind: z.literal("reserved") }),
  dispatched, uncertain, completed,
  z.strictObject({ kind: z.literal("cancelled"), reason: cancellationReason }),
]);
const identity = z.strictObject({
  ownerId, jobId: uuid, episodeId: uuid, kind: operationKind,
  operationId: uuid, attemptId: uuid, input: z.json(), inputDigest: digest,
  backend: operationBackend, capability: operationCapability, prepared: operationPreparation.nullable(), preparedDigest: digest.nullable(),
  delivered: z.boolean(),
});
const nativeOperation = identity.extend({ generation, state,
  origin: z.strictObject({ kind: z.literal("native"), nativeCallId: z.string().min(1).max(256) }) });
const linkedOrigin = z.strictObject({ kind: z.literal("owner_linked"), commandId: uuid, predecessorOperationId: uuid,
  scopeArtifactId: uuid, scopeDigest: digest, cleanupDigest: digest });
const linkedOperation = identity.extend({ origin: linkedOrigin });
const assignedOperation = z.union([nativeOperation,linkedOperation.extend({ generation, state: z.union([dispatched, uncertain, completed]) })]);
const operation = z.union([assignedOperation,
  linkedOperation.extend({ generation: z.null(), state: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("authorized") }),
    z.strictObject({ kind: z.literal("cancelled_unstarted"), reason: z.literal("owner_stop"), commandId:uuid, cancelledAt:z.iso.datetime() }),
  ]) }),
]).refine(value => {
  const { descriptor } = jobOperationDescriptor(value.kind);
  return value.backend === descriptor.backend && value.capability === descriptor.capability;
}).refine(value => value.prepared === null ? value.preparedDigest === null : value.prepared.backend === value.backend &&
  value.prepared.kind === value.kind && canonicalDigest(value.prepared) === value.preparedDigest)
  .refine(value => value.state.kind !== "completed" || !("target" in value.state) ||
    (value.state.target.ownerId === value.ownerId && value.state.target.jobId === value.jobId && value.state.target.operationId === value.operationId &&
      value.state.target.attemptId === value.attemptId && value.state.target.generation === value.generation && value.state.target.backend === value.backend &&
      value.state.target.inputDigest === value.inputDigest && value.state.target.preparedDigest === value.preparedDigest));
export type JobOperation = z.infer<typeof operation>;
const reserveInput = scope.extend({ episodeId: uuid, nativeCallId: z.string().min(1).max(256), kind: operationKind, input: z.json(),
  firstStart: physicalStartProtocol.optional() });
function preparedReserve(value: z.infer<typeof reserveInput>) {
  if ((value.kind === "checkout_repository" || value.kind === "freeze_candidate" || value.kind === "qualify_candidate") && value.firstStart !== undefined && value.firstStart !== "sql_nonce_v1") throw new OperationRefused("operation_conflict");
  return { ...value, firstStart: physicalStartProtocol.parse(value.firstStart ?? operationFirstStartProtocol(value.kind)) };
}
const target = scope.extend({ operationId: uuid, attemptId: uuid });
const readbackKey = z.strictObject({ ownerId, jobId: uuid, operationId: uuid });
const authority = z.strictObject({ generation, adoptionId: uuid, phase: z.enum(["active", "quiesced"]), termination: workerTermination.nullable() });
export class OperationRefused extends Error {
  readonly code: "not_found" | "stale_generation" | "operation_conflict" | "operation_busy" | "recovery_required";
  constructor(code: OperationRefused["code"]) { super(code); this.name = "OperationRefused"; this.code = code; }
}

/** Sole coding-operation journal. Every method runs inside the caller's transaction.
 * Commit claimStart before contacting the runtime. Only its fresh `start` decision
 * permits a first dispatch. A retry must reconcile by the saved attempt ID.
 * This class performs no process execution and never proves physical termination. */
export class JobOperations {
  private readonly capacity = new JobCodingCapacity();
  async pushReadback(db: PoolClient, input: unknown) {
    const key = readbackKey.parse(input);
    const { rows: [row] } = await db.query("SELECT push_readback FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3",
      [key.ownerId, key.jobId, key.operationId]);
    if (!row) throw new OperationRefused("not_found");
    return row.push_readback === null ? null : publicationReadbackJournal.parse(row.push_readback);
  }
  /** SQL owns the bounded window, immutable identities, backoff and seals.
   * Advancing never launches a process or acquires a coding execution. */
  async advancePushReadback(db: PoolClient, input: unknown) {
    const key = readbackKey.parse(input);
    const { rows: [row] } = await db.query("SELECT birbcrew_ts.advance_job_push_readback($1::jsonb) AS journal", [JSON.stringify(key)]);
    return publicationReadbackJournal.parse(row?.journal);
  }
  async recordPushReadback(db: PoolClient, input: unknown) {
    const { terminal, ...key } = readbackKey.extend({ terminal: publicationReadTerminal }).parse(input);
    const { rows: [row] } = await db.query("SELECT birbcrew_ts.record_job_push_readback($1::jsonb,$2::jsonb) AS journal",
      [JSON.stringify(key), JSON.stringify(terminal)]);
    return publicationReadbackJournal.parse(row?.journal);
  }
  private async lockJob(db: PoolClient, input: { ownerId: string; jobId: string }) {
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2 FOR UPDATE`, [input.ownerId, input.jobId]);
    if (!rowCount) throw new OperationRefused("not_found");
  }
  private async authority(db: PoolClient, input: z.infer<typeof scope>) {
    await this.lockJob(db, input);
    if (!await jobToolCatalogMatches(db)) throw new OperationRefused("operation_conflict");
    const { rows: [row] } = await db.query(`SELECT generation::float8 AS generation, adoption_id AS "adoptionId", phase, termination
      FROM birbcrew_ts.job_execution_authority WHERE owner_id=$1 AND job_id=$2`, [input.ownerId, input.jobId]);
    if (!row) throw new OperationRefused("stale_generation");
    const current = authority.parse(row);
    if (current.generation !== input.generation || current.phase !== "active") throw new OperationRefused("stale_generation");
    return current;
  }
  async currentGeneration(db: PoolClient, input: unknown) {
    return (await this.authority(db, scope.parse(input))).generation;
  }
  async adopt(db: PoolClient, input: unknown) {
    const value = z.strictObject({ ownerId, jobId: uuid, previousGeneration: generation.or(z.literal(0)), adoptionId: uuid }).parse(input);
    return this.adoptGeneration(db,value,null);
  }
  async adoptLinked(db:PoolClient,input:unknown) {
    const {operationId,...value}=z.strictObject({ownerId,jobId:uuid,previousGeneration:generation,adoptionId:uuid,operationId:uuid}).parse(input);
    await this.lockJob(db,value);
    const {rows:[row]}=await db.query(`SELECT child.backend FROM birbcrew_ts.job_operations child JOIN birbcrew_ts.job_operations parent ON parent.operation_id=child.parent_operation_id
      WHERE child.owner_id=$1 AND child.job_id=$2 AND child.operation_id=$3 AND child.state->>'kind'='authorized' AND child.generation IS NULL
        AND child.linked_permission IS NOT NULL AND parent.linked_successor_id=child.operation_id`,[value.ownerId,value.jobId,operationId]);
    if(!row)throw new OperationRefused("recovery_required");
    if(row.backend==="broker") {
      await db.query("SAVEPOINT publication_pending_admission");
      try {await db.query("SELECT birbcrew_ts.require_job_publication_pending_child($1,$2)",[value.ownerId,operationId]);}
      catch(error) {
        await db.query("ROLLBACK TO SAVEPOINT publication_pending_admission");
        if(error instanceof Error && "code" in error && (error.code==="23514" || error.code==="55000"))throw new OperationRefused("operation_busy");
        throw error;
      } finally {await db.query("RELEASE SAVEPOINT publication_pending_admission");}
    }
    return this.adoptGeneration(db,value,operationId);
  }
  private async adoptGeneration(db:PoolClient,value:{ownerId:string;jobId:string;previousGeneration:number;adoptionId:string},linkedOperationId:string|null) {
    await this.lockJob(db, value);
    const { rows: [row] } = await db.query(`SELECT generation::float8 AS generation, adoption_id AS "adoptionId", phase, termination
      FROM birbcrew_ts.job_execution_authority WHERE owner_id=$1 AND job_id=$2`, [value.ownerId, value.jobId]);
    const previous = row ? authority.parse(row) : null;
    if (previous?.generation === value.previousGeneration + 1 && previous.adoptionId === value.adoptionId && previous.phase === "active") return previous.generation;
    if ((previous?.generation ?? 0) !== value.previousGeneration) throw new OperationRefused("stale_generation");
    if (previous && (previous.phase !== "quiesced" || !previous.termination)) throw new OperationRefused("recovery_required");
    if (previous && (await db.query(`SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=$1 AND generation=$2 AND state->>'kind'<>'released' LIMIT 1`,
      [value.jobId, previous.generation])).rowCount) throw new OperationRefused("recovery_required");
    const next = generation.parse(value.previousGeneration + 1);
    // No time-based stealing. quiesce also checks this, but a successor verifies it again.
    await this.requireSettled(db, value.jobId,linkedOperationId);
    await db.query(`INSERT INTO birbcrew_ts.job_execution_authority(owner_id,job_id,generation,adoption_id,phase)
      VALUES($1,$2,$3,$4,'active') ON CONFLICT(job_id) DO UPDATE
      SET generation=excluded.generation, adoption_id=excluded.adoption_id, phase='active', termination=NULL`,
    [value.ownerId, value.jobId, next, value.adoptionId]);
    return next;
  }
  private async requireSettled(db: PoolClient, jobId: string,linkedOperationId:string|null) {
    const { rowCount } = await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_other_holding_operation($1,$2)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_operations op JOIN birbcrew_ts.job_recovery_cleanups c ON c.job_id=op.job_id AND c.generation=op.generation
        WHERE op.job_id=$1 AND op.state->>'kind'='completed' AND op.delivered_at IS NOT NULL AND NOT birbcrew_ts.job_result_settled(op)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`, [jobId,linkedOperationId]);
    if (rowCount) throw new OperationRefused("recovery_required");
  }
  async quiesce(db: PoolClient, input: unknown) {
    const value = scope.extend({ termination: workerTermination }).parse(input);
    await this.lockJob(db, value);
    const { rows: [row] } = await db.query(`SELECT generation::float8 AS generation, adoption_id AS "adoptionId", phase, termination
      FROM birbcrew_ts.job_execution_authority WHERE owner_id=$1 AND job_id=$2`, [value.ownerId, value.jobId]);
    if (!row) throw new OperationRefused("stale_generation");
    const current = authority.parse(row);
    if (current.generation !== value.generation) throw new OperationRefused("stale_generation");
    if (current.phase === "quiesced") {
      if (canonicalDigest(current.termination) !== canonicalDigest(value.termination)) throw new OperationRefused("operation_conflict");
      return;
    }
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_operations op WHERE op.job_id=$1
      AND op.state->>'kind' IN ('authorized','reserved','dispatched','uncertain')
      AND NOT(op.state->>'kind'='authorized' AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e WHERE e.job_id=op.job_id AND e.generation=$2 AND e.owner_operation_id=op.operation_id))
      AND NOT(op.state->>'kind'='uncertain' AND op.linked_successor_id IS NOT NULL)
      AND NOT(op.state->>'kind'='uncertain' AND op.generation<=$2 AND op.backend IN ('runtime','broker')
        AND ((op.generation=$2 AND birbcrew_ts.repository_stopped_for_owner(op.job_id,op.generation)) OR birbcrew_ts.recovery_cleanup_prepared(op.job_id,$2)))
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`, [value.jobId, value.generation]);
    if (rowCount) throw new OperationRefused("recovery_required");
    await db.query(`UPDATE birbcrew_ts.job_execution_authority SET phase='quiesced',termination=$3 WHERE owner_id=$1 AND job_id=$2`,
      [value.ownerId, value.jobId, JSON.stringify(value.termination)]);
  }
  private async read(db: PoolClient, owner: string, id: string) {
    const { rows: [row] } = await db.query(`SELECT owner_id AS "ownerId",job_id AS "jobId",episode_id AS "episodeId",
      kind,operation_id AS "operationId",attempt_id AS "attemptId",generation::float8 AS generation,input,input_digest AS "inputDigest",state,
      backend,capability,prepared_json::jsonb AS prepared,prepared_digest AS "preparedDigest",
      CASE WHEN origin_kind='native' THEN jsonb_build_object('kind','native','nativeCallId',native_call_id)
      ELSE jsonb_build_object('kind','owner_linked','commandId',owner_command_id,'predecessorOperationId',parent_operation_id,
        'scopeArtifactId',scope_artifact_id,'scopeDigest',scope_digest,'cleanupDigest',cleanup_digest) END AS origin,
      delivered_at IS NOT NULL AS delivered FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND operation_id=$2`, [owner, id]);
    if (!row) throw new OperationRefused("not_found");
    return operation.parse(codingJson.read(row));
  }
  async get(db: PoolClient, input: unknown) {
    const value = z.strictObject({ ownerId, operationId: uuid }).parse(input);
    return this.read(db, value.ownerId, value.operationId);
  }
  async reserve(db: PoolClient, input: unknown, source?: unknown) {
    if (hasProtoKey(input, 64)) throw new OperationRefused("operation_conflict");
    return this.reserveIntent(db, preparedReserve(reserveInput.parse(input)), undefined, source === undefined ? null : jobPreparationInput.parse(source));
  }
  async proposal(db: PoolClient, input: unknown) {
    const value = reserveInput.omit({ firstStart: true }).parse(input);
    await new JobStore().get(db, value.ownerId, value.jobId, true);
    const { rows: [row] } = await db.query(`SELECT operation_id FROM birbcrew_ts.job_operations
      WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND native_call_id=$4 AND kind=$5`,
      [value.ownerId,value.jobId,value.episodeId,value.nativeCallId,value.kind]);
    if (!row) return null;
    const saved = await this.read(db,value.ownerId,z.uuid().parse(row.operation_id));
    if (saved.inputDigest !== canonicalDigest(value.input)) throw new OperationRefused("operation_conflict");
    return saved;
  }
  /** Record a proposed call as never dispatched. This cannot authorize runtime
   * work, even while owner steering blocks every new effect reservation. */
  async cancelProposal(db: PoolClient, input: unknown) {
    if (hasProtoKey(input, 64)) throw new OperationRefused("operation_conflict");
    const { reason, ...value } = reserveInput.extend({ reason: cancellationReason }).parse(input);
    const saved = await this.reserveIntent(db, preparedReserve(value), reason);
    if (saved.state.kind !== "reserved") return saved;
    await this.validateCancellation(db, value, reason, saved.inputDigest);
    return this.cancelBeforeDispatch(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
      operationId: saved.operationId, attemptId: saved.attemptId, reason });
  }
  private async reserveIntent(db: PoolClient, value: ReturnType<typeof preparedReserve>, cancellation?: z.infer<typeof cancellationReason>, data: z.infer<typeof jobPreparationInput> | null = null) {
    if (data && data.kind !== value.kind) throw new OperationRefused("operation_conflict");
    if (Buffer.byteLength(value.nativeCallId) > 256) throw new OperationRefused("operation_conflict");
    const oversized = Buffer.byteLength(JSON.stringify(value.input)) > operationInputBytes;
    if (oversized) cancellation ??= "input_limit";
    try { await this.authority(db, value); }
    catch (error) {
      if (!(error instanceof OperationRefused) || error.code !== "stale_generation" || (cancellation !== "owner_control" && cancellation !== "owner_recovery")) throw error;
      await this.retainedRecoveryAuthority(db, value, cancellation);
    }
    const hash = canonicalDigest(value.input);
    const { rows: [priorRow] } = await db.query(`SELECT operation_id AS "operationId",physical_start_protocol AS "firstStart" FROM birbcrew_ts.job_operations
      WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND native_call_id=$4 AND kind=$5`, [value.ownerId, value.jobId, value.episodeId, value.nativeCallId, value.kind]);
    const prior = z.strictObject({ operationId: uuid, firstStart: physicalStartProtocol }).optional().parse(priorRow);
    if (prior) {
      const saved = nativeOperation.parse(await this.read(db, value.ownerId, prior.operationId));
      if (saved.inputDigest !== hash || prior.firstStart !== value.firstStart) throw new OperationRefused("operation_conflict");
      return saved;
    }
    if (!cancellation) {
      const admission = await this.settlement(db, value);
      if (admission.kind === "reject") throw new OperationRefused("operation_busy");
      if (admission.kind === "cancel") cancellation = "capacity_limit";
    }
    const id = randomUUID(), attempt = randomUUID(), descriptor = jobOperationDescriptor(value.kind);
    if (!cancellation && !(await this.reserveWatchBudget(db, value, id, "tool"))) cancellation = "repair_limit";
    if (cancellation) await this.validateCancellation(db, value, cancellation, hash);
    else {
      await this.requireNoOtherOperation(db, value.jobId);
      await this.requireSafeBoundary(db, value.jobId);
    }
    const publication = new JobPublication();
    const prepared = value.kind === "qualify_candidate" ? (cancellation ? null : { kind: "prepared", prepared: await this.prepareQualification(db,value) } as const) :
      value.kind === "freeze_candidate" ? (cancellation ? null : await this.prepareFreeze(db,value,id,attempt,data?.kind === "freeze_candidate" ? data : null)) :
      value.kind === "checkout_repository" ? (cancellation ? null : { kind: "prepared", prepared: await this.prepareCheckout(db, value) } as const) :
      value.kind === "read_publication_state" || value.kind === "create_draft_pr" || value.kind === "reply_to_pr" || value.kind === "push_commit" || value.kind === "commit_candidate" || value.kind === "read_github_issue" || value.kind === "fetch_repository" ? (cancellation ? null : await publication.prepare(db, { ...value, operationId: id, request: value.input },data?.kind === "push_commit" ? data : undefined)) :
      { kind: "prepared", prepared: prepareWorkspaceOperation(value.kind).prepared } as const;
    if (prepared?.kind === "approval_required") cancellation = "owner_approval";
    if (prepared?.kind === "capacity_required") cancellation = "capacity_limit";
    if (prepared?.kind === "publication_refused") cancellation = "publication_state_changed";
    const preparation = prepared?.kind === "prepared" ? prepared.prepared : null;
    await db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [value.ownerId, value.jobId, value.episodeId, value.nativeCallId, value.kind, id, attempt, value.generation, codingJson.stringify(oversized ? null : value.input), hash,
      JSON.stringify(cancellation ? { kind: "cancelled", reason: cancellation } : { kind: "reserved" }),
      descriptor.descriptor.backend,descriptor.descriptor.capability,preparation === null ? null : canonical(preparation),value.firstStart]);
    if(cancellation==="installation_maintenance")await this.recordMaintenanceInterruption(db,id);
    const saved = nativeOperation.parse(await this.read(db, value.ownerId, id));
    if(preparation?.kind==="push_commit" && preparation.version===3 && data?.kind==="push_commit")
      await recordWatchResolutionSource(db,{operationId:id,prepared:preparation,preparation:data});
    if (prepared?.kind === "approval_required") await publication.openApproval(db, { ...value, operationId: id, scope: prepared.scope },data?.kind === "push_commit" ? data : undefined);
    if (saved.state.kind === "cancelled") await appendToolObservation(db, saved);
    return saved;
  }
  private async reserveWatchBudget(db: PoolClient, value: z.infer<typeof scope>, operationId: string, kind: "tool" | "push") {
    const {rows:[row]} = await db.query("SELECT birbcrew_ts.reserve_job_watch_scope_budget($1,$2,$3,$4,$5) AS result",
      [value.ownerId,value.jobId,value.generation,operationId,kind]);
    const result = jobWatchScopeBudgetResult.parse(codingJson.read(row?.result));
    if (result.kind === "reserved") return true;
    await new JobStore().wake(db,value.ownerId,value.jobId);
    return false;
  }
  private async prepareCheckout(db: PoolClient, value: { ownerId: string; jobId: string; generation: number; input: unknown }) {
    const request = runtimeCheckoutRequest.parse(value.input), descriptor = jobOperationDescriptor("checkout_repository");
    const source = await prepareCheckoutSource(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, fetchOperationId: request.fetchOperationId });
    return checkoutOperationPreparation.parse({ version: 1, backend: "runtime", kind: "checkout_repository", descriptorDigest: descriptor.descriptorDigest, source });
  }
  private async prepareFreeze(db: PoolClient, value: z.infer<typeof reserveInput>, operationId: string, attemptId: string, input: z.infer<typeof freezeSourceInput> | null) {
    const request = publicationToolRequests.freeze_candidate.parse(value.input), descriptor = jobOperationDescriptor("freeze_candidate");
    const source = await prepareCandidateSource(db,{ ownerId: value.ownerId, jobId: value.jobId, generation: value.generation });
    if (!input || canonicalDigest(input.source) !== canonicalDigest(source)) throw new OperationRefused("operation_conflict");
    const capture = candidateCaptureFromSource({ selection: source, source: input.manifest, target: { jobId: value.jobId, generation: value.generation,
      operationId, attemptId, candidateId: randomUUID(), newPaths: request.newPaths } });
    const prepared = freezeOperationPreparation.parse({ version: 1, backend: "allocator", kind: "freeze_candidate", descriptorDigest: descriptor.descriptorDigest,
      source, manifest: input.manifest, capture });
    return Buffer.byteLength(canonical(prepared)) > 16 * 1024 ** 2 ? { kind: "capacity_required" } as const : { kind: "prepared", prepared } as const;
  }
  private async prepareQualification(db: PoolClient, value: z.infer<typeof reserveInput>) {
    const request = publicationToolRequests.qualify_candidate.parse(value.input), descriptor = jobOperationDescriptor("qualify_candidate");
    const source = await prepareQualificationSource(db,{ ownerId: value.ownerId, jobId: value.jobId, generation: value.generation, candidateId: request.candidateId });
    return qualificationOperationPreparation.parse({ version: 1, backend: "runtime", kind: "qualify_candidate", descriptorDigest: descriptor.descriptorDigest,
      reportId: randomUUID(), source });
  }
  private async maintenanceHold(db: PoolClient) {
    const {rows:[row]}=await db.query("SELECT hold_id FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' FOR SHARE");
    if(!row)throw new OperationRefused("operation_conflict");
    return uuid.parse(row.hold_id);
  }
  private async recordMaintenanceInterruption(db: PoolClient, operationId: string) {
    const holdId=await this.maintenanceHold(db);
    await db.query("INSERT INTO birbcrew_ts.maintenance_operation_interruptions(operation_id,hold_id) VALUES($1,$2)",[operationId,holdId]);
  }
  private async validateCancellation(db: PoolClient, value: Omit<z.infer<typeof reserveInput>,"firstStart">, reason: z.infer<typeof cancellationReason>, hash: string) {
    if(reason==="installation_maintenance")await this.maintenanceHold(db);
    if (reason === "repair_limit" && !(await db.query(`SELECT 1 FROM birbcrew_ts.job_executions e
      JOIN birbcrew_ts.job_watch_cycles c ON c.cycle_id=e.watch_cycle_id WHERE e.owner_id=$1 AND e.job_id=$2 AND e.generation=$3
      AND c.state NOT IN ('queued','running')`,[value.ownerId,value.jobId,value.generation])).rowCount) throw new OperationRefused("operation_conflict");
    if (reason === "publication_state_changed" && !["read_publication_state","create_draft_pr","reply_to_pr"].includes(value.kind)) throw new OperationRefused("operation_conflict");
    if (reason === "input_limit" && Buffer.byteLength(JSON.stringify(value.input)) <= operationInputBytes) throw new OperationRefused("operation_conflict");
    const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
      [value.ownerId, value.jobId, value.episodeId]);
    if (!row?.checkpoint) throw new OperationRefused("operation_conflict");
    const checkpoint = parseCodingCheckpoint(codingJson.read(row.checkpoint)), calls = checkpoint.pending ? codingCalls(checkpoint.pending.proposal) : [];
    const index = calls.findIndex(call => call.id === value.nativeCallId), call = calls[index];
    const slot = checkpoint.pending?.slots.find(slot => slot.nativeCallId === value.nativeCallId);
    if (checkpoint.jobId !== value.jobId || checkpoint.episodeId !== value.episodeId || !call || slot?.kind !== "proposed") throw new OperationRefused("operation_conflict");
    const proposal = parseCodingProposal({ name: call.name, arguments: call.arguments });
    if (proposal.kind !== value.kind || canonicalDigest(proposal) !== hash ||
        (reason === "capacity_limit" && (await this.capacity.plan(db, value, checkpoint)).kind !== "cancel") ||
        (reason === "owner_question" && !calls.slice(0, index).some(call => call.name === "ask_owner") && !(await db.query(`SELECT 1 FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND closed_at IS NULL AND approval_scope IS NOT NULL AND native_call_id=ANY($4::text[])`, [value.ownerId,value.jobId,value.episodeId,calls.slice(0,index).map(call=>call.id)])).rowCount)) throw new OperationRefused("operation_conflict");
  }
  private async settlement(db: PoolClient, value: { ownerId: string; jobId: string; episodeId: string }) {
    const { rows: [row] } = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3", [value.ownerId,value.jobId,value.episodeId]);
    return row?.checkpoint ? this.capacity.plan(db, value, codingJson.read(row.checkpoint)) : { kind: "admit" } as const;
  }
  private async requireNoOtherOperation(db: PoolClient, jobId: string) {
    const { rowCount } = await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1) LIMIT 1`, [jobId]);
    if (rowCount) throw new OperationRefused("operation_busy");
  }
  private async requireSafeBoundary(db: PoolClient, jobId: string) {
    // authority holds the same job lock used by command admission. Check here,
    // before either reservation or first dispatch, rather than in a coordinator.
    const { rows: [row] } = await db.query(`SELECT state FROM birbcrew_ts.coding_jobs WHERE job_id=$1`, [jobId]);
    const job = jobSchema.parse(row?.state);
    if (job.desired !== "running" || ["waiting_owner", "watching_pr", "merged", "closed_unmerged"].includes(job.work) ||
        ["stopping", "paused", "interrupted", "stopped", "recovery_required"].includes(job.execution.kind)) throw new OperationRefused("operation_busy");
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started')
      UNION ALL SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND payload->>'kind'<>'create'
        AND receipt->'outcome'->>'kind'='admitted' LIMIT 1`, [jobId]);
    if (rowCount) throw new OperationRefused("operation_busy");
    return job;
  }
  private async forAttempt(db: PoolClient, value: z.infer<typeof target>) {
    try { await this.authority(db, value); }
    catch (error) {
      if (!(error instanceof OperationRefused) || error.code !== "stale_generation") throw error;
      const historical = await this.read(db, value.ownerId, value.operationId);
      if (historical.generation !== value.generation) throw error;
      if (historical.state.kind === "uncertain") await this.retainedRecoveryAuthority(db, value);
      else if (["completed", "cancelled"].includes(historical.state.kind)) await this.recoveryAuthority(db, value);
      else throw error;
    }
    const saved = await this.read(db, value.ownerId, value.operationId);
    if (saved.jobId !== value.jobId || saved.attemptId !== value.attemptId) throw new OperationRefused("operation_conflict");
    if(saved.origin.kind==="owner_linked") {
      if(saved.generation===null)throw new OperationRefused("recovery_required");
      if(saved.generation!==value.generation || !(await db.query(`SELECT 1 FROM birbcrew_ts.job_executions
        WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND owner_operation_id=$4`,[value.ownerId,value.jobId,value.generation,saved.operationId])).rowCount)throw new OperationRefused("operation_conflict");
    }
    return assignedOperation.parse(saved);
  }
  async currentAttempt(db: PoolClient, input: unknown) {
    return this.forAttempt(db, target.parse(input));
  }
  private async retainedRecoveryAuthority(db: PoolClient, value: z.infer<typeof scope>, cancellation: "owner_control"|"owner_recovery"|null=null) {
    await this.recoveryAuthority(db, value);
    const { rows: [row] } = await db.query(`SELECT birbcrew_ts.repository_retained_for_owner($1,$2) OR ($3='owner_recovery' AND EXISTS(
      SELECT 1 FROM birbcrew_ts.job_operations operation JOIN birbcrew_ts.job_watch_cycles cycle ON cycle.cycle_id=operation.watch_cycle_id
      JOIN birbcrew_ts.job_commands command ON command.owner_id=operation.owner_id AND command.job_id=operation.job_id
        AND command.payload->>'operationId'=operation.operation_id::text
      WHERE operation.owner_id=$4 AND operation.job_id=$1 AND operation.generation=$2 AND operation.state->>'kind'='completed'
        AND cycle.state='recovery_required' AND command.payload->>'kind'='resolveRecovery'
        AND command.payload->>'disposition'='adopt_verified_result' AND command.receipt->'outcome'->>'kind'='applied')) AS permitted`,
    [value.jobId,value.generation,cancellation,value.ownerId]);
    if (row?.permitted !== true) throw new OperationRefused("recovery_required");
  }
  private async recoveryAuthority(db: PoolClient, value: z.infer<typeof scope>) {
    const { rows: [row] } = await db.query(`SELECT generation::float8 AS generation,phase FROM birbcrew_ts.job_execution_authority WHERE owner_id=$1 AND job_id=$2`, [value.ownerId, value.jobId]);
    if (!row || row.generation !== value.generation) throw new OperationRefused("stale_generation");
    if (row.phase === "active") return;
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_executions e JOIN birbcrew_ts.job_recovery_cleanups c
      ON c.owner_id=e.owner_id AND c.job_id=e.job_id AND c.generation=e.generation AND c.worker_id=e.worker_id
      WHERE e.owner_id=$1 AND e.job_id=$2 AND e.generation=$3 AND e.state->>'kind'='released' AND e.state->'cleanup'=c.record`,
    [value.ownerId, value.jobId, value.generation]);
    if (!rowCount) throw new OperationRefused("recovery_required");
  }
  /** Read-only reconciliation can inspect a released recovery claim. It never
   * passes this authority to ordinary first-dispatch or completion methods. */
  async recoveryAttempt(db: PoolClient, input: unknown) {
    const value = target.parse(input); await this.lockJob(db, value);
    const saved = assignedOperation.parse(await this.read(db, value.ownerId, value.operationId));
    if (saved.jobId !== value.jobId || saved.generation !== value.generation || saved.attemptId !== value.attemptId) throw new OperationRefused("operation_conflict");
    const { rows: [row] } = await db.query("SELECT state FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2", [value.ownerId, value.jobId]);
    const job = jobSchema.parse(row.state);
    if (job.execution.kind !== "recovery_required" || job.execution.operationId !== saved.operationId) throw new OperationRefused("operation_conflict");
    await this.recoveryAuthority(db, value); return saved;
  }
  /** Called only inside the fresh-card owner resolution transaction. The result
   * comes from saved private readback, never from the command or model text. */
  async adoptRecoveryResult(db: PoolClient, input: unknown) {
    const { commandId, ...value } = target.extend({ commandId: uuid }).parse(input), saved = await this.recoveryAttempt(db, value);
    const { rows: [command] } = await db.query("SELECT payload,receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3", [value.ownerId, value.jobId, commandId]);
    const action = jobActionSchema.parse(command?.payload), receipt = commandReceiptSchema.parse(command?.receipt);
    if (action.kind !== "resolveRecovery" || action.disposition !== "adopt_verified_result" || action.operationId !== saved.operationId ||
        receipt.outcome.kind !== "admitted" || saved.delivered || !["uncertain", "dispatched"].includes(saved.state.kind)) throw new OperationRefused("operation_conflict");
    const { rows: [row] } = await db.query("SELECT observation FROM birbcrew_ts.job_recovery_results WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3", [value.ownerId, value.jobId, value.operationId]);
    const raw = codingJson.read(row?.observation), effect = effectCompletion.safeParse(raw);
    await db.query("SELECT birbcrew_ts.prepare_job_source_finalization($1,$2)", [saved.operationId, commandId]);
    if (effect.success) {
      if (canonicalDigest(effect.data.target) !== canonicalDigest(physicalStartTarget.strip().parse(saved))) throw new OperationRefused("operation_conflict");
      // Older saved readback can lack full worker facts. Adopting preserves
      // that exact bounded evidence; it cannot invent a publication receipt.
      if (effect.data.version !== 2 || effect.data.evidence.backend !== "broker" || effect.data.evidence.worker) this.validateCompletionEvidence(saved,effect.data);
      return this.setState(db,saved,effect.data);
    }
    const observed = runtimeWorkspaceAttempt.extend({ phase: containerCompletion }).parse(raw);
    if (observed.jobId !== saved.jobId || observed.generation !== saved.generation || observed.operationId !== saved.operationId || observed.attemptId !== saved.attemptId ||
        observed.inputDigest !== saved.inputDigest || observed.toolKind !== saved.kind || observed.containerName !== `crew-attempt-${saved.attemptId}`) throw new OperationRefused("operation_conflict");
    return this.setState(db, saved, { kind: "completed", result: observed.phase.result, exit: observed.phase.exit });
  }
  /** Records one generation-free owner intent. This grants neither a first
   * dispatch decision nor an exemption for the earlier unknown operation. */
  async authorizeLinked(db: PoolClient, input: unknown) {
    const value=z.strictObject({ownerId,jobId:uuid,commandId:uuid,scopeArtifactId:uuid,scopeDigest:digest}).parse(input);
    await this.lockJob(db,value);
    const {rows:[prior]}=await db.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND owner_command_id=$3",[value.ownerId,value.jobId,value.commandId]);
    if(prior) {
      const saved=await this.read(db,value.ownerId,prior.operation_id);
      if(saved.origin.kind!=="owner_linked" || saved.origin.scopeArtifactId!==value.scopeArtifactId || saved.origin.scopeDigest!==value.scopeDigest)throw new OperationRefused("operation_conflict");
      return saved;
    }
    const {rows:[command]}=await db.query("SELECT payload,receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3",[value.ownerId,value.jobId,value.commandId]);
    const action=jobActionSchema.parse(command?.payload),receipt=commandReceiptSchema.parse(command?.receipt);
    if(action.kind!=="resolveRecovery" || action.disposition!=="authorize_linked_operation" || receipt.outcome.kind!=="applied" ||
      action.scopeArtifactId!==value.scopeArtifactId || action.scopeDigest!==value.scopeDigest || receipt.payloadDigest!==canonicalDigest(action))throw new OperationRefused("operation_conflict");
    const {rows:[artifact]}=await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3",[value.ownerId,value.jobId,value.scopeArtifactId]);
    const body=linkedScopeArtifact.parse(codingJson.read(artifact?.body));
    if(body.version!==1 || body.ownerId!==value.ownerId || body.jobId!==value.jobId || body.predecessorOperationId!==action.operationId || canonicalDigest(body)!==value.scopeDigest)throw new OperationRefused("operation_conflict");
    const parent=await this.read(db,value.ownerId,body.predecessorOperationId);
    const {rows:[jobRow]}=await db.query("SELECT state FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2",[value.ownerId,value.jobId]);
    const job=jobSchema.parse(jobRow.state);
    if(job.desired==="stopped" || job.execution.kind!=="recovery_required" || job.execution.operationId!==parent.operationId || parent.jobId!==value.jobId ||
      parent.generation===null || parent.generation!==body.physicalScope.generation || parent.attemptId!==body.physicalScope.attemptId ||
      parent.state.kind!=="uncertain" || parent.delivered || parent.inputDigest!==body.inputDigest || canonicalDigest(parent.input)!==body.inputDigest || parent.kind!==body.request.kind)throw new OperationRefused("operation_conflict");
    const {rowCount:released}=await db.query(`SELECT 1 FROM birbcrew_ts.job_recovery_cleanups c JOIN birbcrew_ts.job_executions e
      ON e.owner_id=c.owner_id AND e.job_id=c.job_id AND e.generation=c.generation AND e.worker_id=c.worker_id AND e.state->'cleanup'=c.record
      JOIN birbcrew_ts.job_execution_authority a ON a.job_id=e.job_id AND a.generation=e.generation AND a.phase='quiesced'
      WHERE c.owner_id=$1 AND c.job_id=$2 AND c.record->>'cleanupDigest'=$3 AND e.state->>'kind'='released'
        AND c.generation>=$4 AND c.record->>'installationId'=$5`,[value.ownerId,value.jobId,body.cleanupDigest,parent.generation,body.physicalScope.installationId]);
    if(!released)throw new OperationRefused("recovery_required");
    if((await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND parent_operation_id=$3",[value.ownerId,value.jobId,parent.operationId])).rowCount)throw new OperationRefused("operation_conflict");
    const id=randomUUID(),attempt=randomUUID(),descriptor=jobOperationDescriptor(parent.kind),preparation=prepareWorkspaceOperation(workspaceToolKind.parse(parent.kind));
    await db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,kind,operation_id,attempt_id,generation,input,input_digest,state,
      origin_kind,owner_command_id,parent_operation_id,scope_artifact_id,scope_digest,cleanup_digest,backend,capability,prepared_json)
      VALUES($1,$2,$3,$4,$5,$6,NULL,$7,$8,'{"kind":"authorized"}','owner_linked',$9,$10,$11,$12,$13,$14,$15,$16)`,
    [value.ownerId,value.jobId,parent.episodeId,parent.kind,id,attempt,codingJson.stringify(body.request),body.inputDigest,value.commandId,parent.operationId,value.scopeArtifactId,value.scopeDigest,body.cleanupDigest,
      descriptor.descriptor.backend,descriptor.descriptor.capability,canonical(preparation.prepared)]);
    return this.read(db,value.ownerId,id);
  }
  /** Prepare one named private request without changing holding capacity. */
  async linkedPermissionRequest(db:PoolClient,input:unknown) {
    const value=z.strictObject({ownerId,jobId:uuid,operationId:uuid,installationId:uuid}).parse(input);
    await this.lockJob(db,value);
    const saved=await this.read(db,value.ownerId,value.operationId);
    if(saved.jobId!==value.jobId || saved.origin.kind!=="owner_linked" || saved.state.kind!=="authorized")throw new OperationRefused("operation_conflict");
    const {rows:[job]}=await db.query("SELECT state FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2",[value.ownerId,value.jobId]);
    if(jobSchema.parse(job.state).desired==="stopped")throw new OperationRefused("operation_busy");
    const {rows:[artifact]}=await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3",[value.ownerId,value.jobId,saved.origin.scopeArtifactId]);
    const body=linkedScopeArtifact.parse(codingJson.read(artifact?.body)),parent=await this.read(db,value.ownerId,saved.origin.predecessorOperationId);
    if(body.version!==1 || canonicalDigest(body)!==saved.origin.scopeDigest || body.physicalScope.installationId!==value.installationId || parent.generation===null ||
      parent.state.kind!=="uncertain" || !parent.delivered || parent.inputDigest!==saved.inputDigest)throw new OperationRefused("operation_conflict");
    return {scope:body.physicalScope,permission:runtimeLinkedOperation.parse({jobId:value.jobId,generation:parent.generation,
      operationId:parent.operationId,attemptId:parent.attemptId,commandId:saved.origin.commandId,newOperationId:saved.operationId,
      newAttemptId:saved.attemptId,inputDigest:saved.inputDigest,terminationDigest:body.physicalScope.terminationDigest})};
  }
  /** Save exact private readbacks, then exempt only their named predecessor.
   * The authorized child still blocks ordinary generation/model admission. */
  async saveLinkedPermission(db:PoolClient,input:unknown) {
    const {permission,scope:observed,...key}=z.strictObject({ownerId,jobId:uuid,operationId:uuid,installationId:uuid,
      permission:runtimeLinkedOperation,scope:runtimeLinkedScope}).parse(input);
    const expected=await this.linkedPermissionRequest(db,key);
    if(canonicalDigest(permission)!==canonicalDigest(expected.permission) || canonicalDigest(observed)!==canonicalDigest(expected.scope))throw new OperationRefused("operation_conflict");
    const {rows:[row]}=await db.query("SELECT linked_permission FROM birbcrew_ts.job_operations WHERE operation_id=$1",[key.operationId]);
    const receipt={permission,scope:observed};
    if(row.linked_permission && canonicalDigest(row.linked_permission)!==canonicalDigest(receipt))throw new OperationRefused("operation_conflict");
    await db.query("UPDATE birbcrew_ts.job_operations SET linked_permission=$2 WHERE operation_id=$1",[key.operationId,JSON.stringify(receipt)]);
    await db.query("UPDATE birbcrew_ts.job_operations SET linked_successor_id=$2 WHERE operation_id=$1",[permission.operationId,key.operationId]);
    return receipt;
  }
  async cancelLinked(db:PoolClient,input:unknown) {
    const value=z.strictObject({ownerId,jobId:uuid,operationId:uuid,commandId:uuid}).parse(input);await this.lockJob(db,value);
    const saved=await this.read(db,value.ownerId,value.operationId);
    if(saved.jobId!==value.jobId || saved.origin.kind!=="owner_linked" || saved.generation!==null)throw new OperationRefused("operation_conflict");
    if(saved.state.kind==="cancelled_unstarted") {
      if(saved.state.commandId!==value.commandId)throw new OperationRefused("operation_conflict");return saved;
    }
    const {rows:[command]}=await db.query("SELECT payload,receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3",[value.ownerId,value.jobId,value.commandId]);
    const action=jobActionSchema.parse(command?.payload),receipt=commandReceiptSchema.parse(command?.receipt);
    const {rows:[row]}=await db.query("SELECT state FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2",[value.ownerId,value.jobId]);
    if(saved.state.kind!=="authorized" || action.kind!=="stop" || !["admitted","applied"].includes(receipt.outcome.kind) ||
      receipt.payloadDigest!==canonicalDigest(action) || jobSchema.parse(row.state).desired!=="stopped")throw new OperationRefused("operation_conflict");
    await db.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1",[saved.operationId,JSON.stringify({kind:"cancelled_unstarted",reason:"owner_stop",commandId:value.commandId,cancelledAt:new Date().toISOString()})]);
    const cancelled=await this.read(db,value.ownerId,value.operationId);
    await appendToolObservation(db,cancelled);
    return cancelled;
  }
  async deliveredLinked(db:PoolClient,input:unknown) {
    const value=z.strictObject({ownerId,jobId:uuid,operationId:uuid}).parse(input);await this.lockJob(db,value);
    const saved=await this.read(db,value.ownerId,value.operationId);
    if(saved.jobId!==value.jobId || saved.origin.kind!=="owner_linked")throw new OperationRefused("operation_conflict");
    if(saved.generation!==null)return this.delivered(db,{...value,generation:saved.generation,attemptId:saved.attemptId});
    if(saved.state.kind!=="cancelled_unstarted")throw new OperationRefused("operation_conflict");
    await db.query("UPDATE birbcrew_ts.job_operations SET delivered_at=COALESCE(delivered_at,clock_timestamp()) WHERE operation_id=$1",[saved.operationId]);
    return this.read(db,value.ownerId,value.operationId);
  }
  /** An immutable, fully acknowledged result remains readable after adoption.
   * Semantic readbacks still require their separate physical reader cleanup. */
  async finalizedResult(db: PoolClient, input: unknown) {
    const value = scope.extend({ operationId: uuid }).parse(input), saved = await this.read(db, value.ownerId, value.operationId);
    if (saved.jobId !== value.jobId || saved.generation !== value.generation) throw new OperationRefused("operation_conflict");
    const { rows: [row] } = await db.query(`SELECT r.source_evidence,r.source_finalization,birbcrew_ts.job_source_finalized(o) AS finalized,
      birbcrew_ts.job_result_requires_source(o) AS source_required
      FROM birbcrew_ts.job_operations o LEFT JOIN birbcrew_ts.job_recovery_results r USING(operation_id) WHERE o.operation_id=$1`, [saved.operationId]);
    if (row?.source_evidence !== null && row?.source_evidence !== undefined) {
      if (!row.finalized) return { kind: "source_held" as const };
      return { kind: "source_finalized" as const, finalization: jobSourceFinalization.parse(row.source_finalization) };
    }
    if (row.source_required === true) {
      const semantic = await this.sourceAcknowledged(db, value);
      if (semantic) return semantic;
    }
    const observation = await this.acknowledgedResult(db, value);
    if (observation) return { kind: "physically_retired" as const, observation };
    return row.source_required === true ? { kind: "source_held" as const } : { kind: "physical_pending" as const };
  }
  private async sourceAcknowledged(db: PoolClient, input: unknown) {
    const value = scope.extend({ operationId: uuid }).parse(input);
    const saved = await this.read(db, value.ownerId, value.operationId);
    const refuse = () => new OperationRefused("operation_conflict");
    if (saved.jobId !== value.jobId || saved.generation !== value.generation) throw refuse();
    if (saved.state.kind !== "completed" || !("version" in saved.state) || saved.state.version === 2) return null;
    const { rows: [row] } = await db.query("SELECT runtime_result_receipt,effect_result_receipt FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND operation_id=$2", [value.ownerId, value.operationId]);
    if (!row.effect_result_receipt) return null;
    if (row.runtime_result_receipt) throw refuse();
    const receipt = effectRetirement.parse(codingJson.read(row.effect_result_receipt));
    if (receipt.version === 2 || !retirementMatchesCompletion(effectCompletion.parse(saved.state), receipt)) throw refuse();
    return { kind: "source_acknowledged" as const, retirement: receipt };
  }
  private async acknowledgedResult(db: PoolClient, input: unknown) {
    const value = scope.extend({ operationId: uuid }).parse(input);
    const saved = await this.read(db, value.ownerId, value.operationId);
    const refuse = () => new OperationRefused("operation_conflict");
    if (saved.jobId !== value.jobId || saved.generation !== value.generation) throw refuse();
    if (saved.state.kind !== "completed" || "version" in saved.state && saved.state.version !== 2) return null;
    const { rows: [row] } = await db.query("SELECT runtime_result_receipt,effect_result_receipt FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND operation_id=$2", [value.ownerId, value.operationId]);
    if (!row.runtime_result_receipt && !row.effect_result_receipt) return null;
    if (row.runtime_result_receipt && row.effect_result_receipt) throw refuse();
    let observed: z.infer<typeof effectsObservation>;
    if (row.runtime_result_receipt) {
      const receipt = runtimeWorkspaceAttempt.parse(row.runtime_result_receipt), exit = completionContainerExit(saved.state);
      if (receipt.phase.kind !== "retired" || receipt.containerName !== `crew-attempt-${saved.attemptId}` ||
          !exit || canonicalDigest(receipt.phase.exit) !== canonicalDigest(exit)) throw refuse();
      observed = effectsObservation.parse({ backend: "runtime", attempt: receipt });
    } else {
      const receipt = effectRetirement.parse(codingJson.read(row.effect_result_receipt));
      if (receipt.version !== 2 || !retirementMatchesCompletion(effectCompletion.parse(saved.state), receipt)) throw refuse();
      observed = effectsObservation.parse({ backend: receipt.retired.backend, attempt: receipt.retired.receipt });
    }
    if (!effectsObservationMatches(operationEffectAcknowledgment(saved), observed) ||
        observed.backend === "runtime" && observed.attempt.toolKind !== saved.kind) throw refuse();
    return observed;
  }
  async acknowledgeResult(db: PoolClient, input: unknown) {
    const value = z.strictObject({ ownerId, observation: runtimeWorkspaceAttempt }).parse(input), observed = value.observation;
    const saved = await this.forAttempt(db, { ownerId: value.ownerId, jobId: observed.jobId, generation: observed.generation, operationId: observed.operationId, attemptId: observed.attemptId });
    if (saved.state.kind !== "completed" || !completionContainerExit(saved.state) || observed.phase.kind !== "retired" || saved.inputDigest !== observed.inputDigest || saved.kind !== observed.toolKind ||
        observed.containerName !== `crew-attempt-${saved.attemptId}` || observed.phase.resultDigest !== canonicalDigest(saved.state.result) ||
        canonicalDigest(observed.phase.exit) !== canonicalDigest(completionContainerExit(saved.state))) throw new OperationRefused("operation_conflict");
    const { rows: [row] } = await db.query("SELECT runtime_result_receipt,effect_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [saved.operationId]);
    if (row.effect_result_receipt) {
      const acknowledgment = effectRetirement.parse(codingJson.read(row.effect_result_receipt));
      if (acknowledgment.retired.backend !== "runtime" || canonicalDigest(acknowledgment.retired.receipt) !== canonicalDigest(observed)) throw new OperationRefused("operation_conflict");
      return observed;
    }
    if (row.runtime_result_receipt && canonicalDigest(row.runtime_result_receipt) !== canonicalDigest(observed)) throw new OperationRefused("operation_conflict");
    await db.query("UPDATE birbcrew_ts.job_operations SET runtime_result_receipt=$2 WHERE operation_id=$1", [saved.operationId, JSON.stringify(observed)]);
    return observed;
  }
  async acknowledgeEffectResult(db: PoolClient, input: unknown) {
    const value = z.strictObject({ ownerId, observation: effectRetirement }).parse(input), observed = value.observation;
    if (value.ownerId !== observed.target.ownerId) throw new OperationRefused("operation_conflict");
    const saved = await this.read(db, value.ownerId, observed.target.operationId), completion = effectCompletion.safeParse(saved.state);
    if (completion.success && completion.data.version === 2) await this.forAttempt(db, observed.target);
    if (!completion.success || !retirementMatchesCompletion(completion.data, observed) ||
      (observed.retired.backend === "runtime" && observed.retired.receipt.toolKind !== saved.kind)) throw new OperationRefused("operation_conflict");
    const { rows: [row] } = await db.query("SELECT runtime_result_receipt,effect_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [saved.operationId]);
    if (row.runtime_result_receipt) {
      if (observed.retired.backend !== "runtime" || canonicalDigest(row.runtime_result_receipt) !== canonicalDigest(observed.retired.receipt)) throw new OperationRefused("operation_conflict");
      return observed;
    }
    if (row.effect_result_receipt) {
      if (canonicalDigest(codingJson.read(row.effect_result_receipt)) !== canonicalDigest(observed)) throw new OperationRefused("operation_conflict");
      if (completion.data.version !== 2) return observed; // Full semantic history is independent of current-generation admission.
    }
    if (completion.data.version !== 2) await this.forAttempt(db, observed.target);
    await db.query("UPDATE birbcrew_ts.job_operations SET effect_result_receipt=$2 WHERE operation_id=$1", [saved.operationId, codingJson.stringify(observed)]);
    return observed;
  }
  async claimStart(db: PoolClient, input: unknown) {
    const { firstStart, ...value } = target.extend({ firstStart: physicalStartProtocol.default("legacy_runtime") }).parse(input); let saved = await this.forAttempt(db, value);
    if(saved.origin.kind!=="native")throw new OperationRefused("operation_conflict");
    if (saved.state.kind === "completed" || saved.state.kind === "cancelled") return { kind: "settled", operation: saved } as const;
    if (saved.state.kind !== "reserved") return { kind: "reconcile", operation: saved } as const;
    if (saved.generation !== value.generation) throw new OperationRefused("stale_generation");
    await this.requireStartProtocol(db,saved.operationId,firstStart);
    await this.requireSafeBoundary(db, value.jobId);
    const admission = await this.settlement(db, saved);
    if (admission.kind === "reject") throw new OperationRefused("operation_busy");
    if (admission.kind === "cancel") {
      await this.validateCancellation(db, { ownerId: saved.ownerId, jobId: saved.jobId, generation: saved.generation,
        episodeId: saved.episodeId, nativeCallId: saved.origin.nativeCallId, kind: saved.kind, input: saved.input }, "capacity_limit", saved.inputDigest);
      return { kind: "settled", operation: await this.cancelBeforeDispatch(db, { ...value, reason: "capacity_limit" }) } as const;
    }
    if (!(await this.reserveWatchBudget(db,value,saved.operationId,"tool"))) {
      return { kind: "settled", operation: await this.cancelBeforeDispatch(db,{...value,reason:"repair_limit"}) } as const;
    }
    saved = assignedOperation.parse(await this.prepareNeverStarted(db,saved));
    if (saved.kind === "push_commit" && !(await this.reserveWatchBudget(db,value,saved.operationId,"push"))) {
      return { kind: "settled", operation: await this.cancelBeforeDispatch(db,{...value,reason:"repair_limit"}) } as const;
    }
    const next = await this.setState(db, saved, { kind: "dispatched" });
    return { kind: "start", operation: next, containerName: `crew-attempt-${saved.attemptId}` } as const;
  }
  async claimLinkedStart(db:PoolClient,input:unknown) {
    const value=scope.extend({operationId:uuid}).parse(input);await this.authority(db,value);
    let saved=await this.read(db,value.ownerId,value.operationId);
    if(saved.jobId!==value.jobId || saved.origin.kind!=="owner_linked")throw new OperationRefused("operation_conflict");
    const {rowCount}=await db.query(`SELECT 1 FROM birbcrew_ts.job_executions e JOIN birbcrew_ts.job_execution_slots s
      ON s.job_id=e.job_id AND s.generation=e.generation AND s.worker_id=e.worker_id AND NOT s.termination_proven
      JOIN birbcrew_ts.job_operations child ON child.operation_id=e.owner_operation_id
      JOIN birbcrew_ts.job_operations parent ON parent.operation_id=child.parent_operation_id
      WHERE e.owner_id=$1 AND e.job_id=$2 AND e.generation=$3 AND e.owner_operation_id=$4 AND e.state->>'kind'='active'
        AND child.linked_permission IS NOT NULL AND parent.linked_successor_id=child.operation_id`,[value.ownerId,value.jobId,value.generation,value.operationId]);
    if(!rowCount)throw new OperationRefused("recovery_required");
    if(saved.generation!==null) {
      if(saved.generation!==value.generation)throw new OperationRefused("stale_generation");
      const assigned=assignedOperation.parse(saved);
      return {kind:assigned.state.kind==="completed" ? "settled" : "reconcile",operation:assigned} as const;
    }
    if(saved.state.kind!=="authorized")throw new OperationRefused("operation_busy");
    await this.requireStartProtocol(db,saved.operationId,operationFirstStartProtocol(saved.kind));
    const job=await this.requireSafeBoundary(db,value.jobId);
    const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[saved.ownerId,saved.jobId,saved.episodeId]);
    requireCodingReferenceCapacity(codingJson.read(episode?.checkpoint));
    if(saved.backend==="broker")await db.query(`SELECT birbcrew_ts.require_job_publication_named_preparation(operation,$3)
      FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND operation_id=$2`,[saved.ownerId,saved.operationId,value.generation]);
    else saved=await this.prepareNeverStarted(db,saved);
    await db.query("UPDATE birbcrew_ts.job_operations SET generation=$2,state=$3 WHERE operation_id=$1",[saved.operationId,value.generation,JSON.stringify({kind:"dispatched"})]);
    await new JobStore().transition(db,value.ownerId,value.jobId,{desired:job.desired,work:"implementing",
      execution:{kind:"running",operationId:operationIdSchema.parse(saved.operationId),generation:value.generation}});
    const assigned=assignedOperation.parse(await this.read(db,value.ownerId,value.operationId));
    await appendToolObservation(db, assigned);
    return {kind:"start",operation:assigned,containerName:`crew-attempt-${saved.attemptId}`} as const;
  }
  private async prepareNeverStarted(db: PoolClient, saved: JobOperation) {
    if (saved.kind === "push_commit") {
      if (saved.prepared?.backend !== "broker" || saved.prepared.version !== 3) throw new OperationRefused("operation_conflict");
      await new JobPublication().validatePush(db,{...saved,generation:generation.parse(saved.generation),request:saved.input,prepared:saved.prepared});
      return saved;
    }
    if (saved.kind === "checkout_repository") {
      if (!saved.prepared || canonicalDigest(await this.prepareCheckout(db, { ...saved, generation: generation.parse(saved.generation) })) !== saved.preparedDigest) throw new OperationRefused("operation_conflict");
      return saved;
    }
    if (saved.kind === "freeze_candidate") {
      if (saved.prepared?.kind !== "freeze_candidate" || canonicalDigest(await prepareCandidateSource(db, {
        ownerId: saved.ownerId, jobId: saved.jobId, generation: generation.parse(saved.generation),
      })) !== canonicalDigest(saved.prepared.source)) throw new OperationRefused("operation_conflict");
      return saved;
    }
    if (saved.kind === "qualify_candidate") {
      const request = publicationToolRequests.qualify_candidate.parse(saved.input);
      if (saved.prepared?.kind !== "qualify_candidate" || canonicalDigest(await prepareQualificationSource(db,{
        ownerId: saved.ownerId, jobId: saved.jobId, generation: generation.parse(saved.generation), candidateId: request.candidateId,
      })) !== canonicalDigest(saved.prepared.source)) throw new OperationRefused("operation_conflict");
      return saved;
    }
    if (saved.kind === "commit_candidate") {
      if (saved.prepared?.backend !== "broker" || saved.prepared.kind !== "commit_candidate" || saved.prepared.version !== 2) throw new OperationRefused("operation_conflict");
      await new JobPublication().validateCommit(db,{ ...saved, generation: generation.parse(saved.generation), request: saved.input, prepared: saved.prepared });
      return saved;
    }
    if (saved.kind === "read_github_issue" || saved.kind === "fetch_repository" || saved.kind === "read_publication_state" || saved.kind === "create_draft_pr" || saved.kind === "reply_to_pr") {
      if (!saved.prepared || saved.prepared.backend !== "broker") throw new OperationRefused("operation_conflict");
      const current = await new JobPublication().prepare(db, { ...saved, generation: generation.parse(saved.generation), request: saved.input });
      if (current.kind !== "prepared" || canonicalDigest(current.prepared) !== saved.preparedDigest) throw new OperationRefused("operation_conflict");
      return saved;
    }
    const expected = prepareWorkspaceOperation(saved.kind);
    if (saved.prepared !== null) {
      if (saved.preparedDigest !== expected.preparedDigest) throw new OperationRefused("operation_conflict");
      return saved;
    }
    if (saved.state.kind !== "reserved" && saved.state.kind !== "authorized") throw new OperationRefused("operation_conflict");
    await db.query("UPDATE birbcrew_ts.job_operations SET prepared_json=$2 WHERE operation_id=$1",[saved.operationId,canonical(expected.prepared)]);
    return this.read(db,saved.ownerId,saved.operationId);
  }
  private async requireStartProtocol(db: PoolClient,operationId: string,protocol: z.infer<typeof physicalStartProtocol>) {
    if (!(await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE operation_id=$1 AND physical_start_protocol=$2",[operationId,protocol])).rowCount) throw new OperationRefused("operation_conflict");
  }
  async markUncertain(db: PoolClient, input: unknown) {
    const value = target.extend({ reason: uncertainReason }).parse(input), saved = await this.forAttempt(db, value);
    if (saved.state.kind === "completed" || saved.state.kind === "cancelled") return saved;
    if (saved.state.kind === "uncertain" && saved.delivered) return saved;
    if (saved.state.kind === "reserved") throw new OperationRefused("operation_conflict");
    return this.setState(db, saved, { kind: "uncertain", reason: value.reason });
  }
  async complete(db: PoolClient, input: unknown) {
    const value = target.extend({ result: operationResult, exit: containerExitEvidence }).parse(input), saved = await this.forAttempt(db, value);
    if (saved.kind === "checkout_repository" || saved.kind === "freeze_candidate" || saved.kind === "qualify_candidate") throw new OperationRefused("operation_conflict");
    const next = containerCompletion.parse({ kind: "completed", result: value.result, exit: value.exit });
    return this.finish(db, saved, next);
  }
  async completeEvidence(db: PoolClient, input: unknown) {
    const next = effectCompletion.parse(input), saved = await this.forAttempt(db, next.target);
    if (next.target.backend !== saved.backend || next.target.inputDigest !== saved.inputDigest || next.target.preparedDigest !== saved.preparedDigest) throw new OperationRefused("operation_conflict");
    this.validateCompletionEvidence(saved,next);
    return this.finish(db, saved, next);
  }
  validateCompletionEvidence(saved: JobOperation, next: z.infer<typeof effectCompletion>) {
    if (next.version !== 2) {
      const { original, read } = next.evidence, permission = read.permission, prepared = saved.prepared;
      if (prepared?.backend !== "broker" ||
          (next.version === 3 ? saved.kind !== "push_commit" || prepared.version !== 3 || permission.version !== 1 ||
            canonicalDigest(permission.plan) !== canonicalDigest(prepared.recipe.plan) :
            prepared.version !== 4 || prepared.kind === "read_publication_state" || saved.kind !== prepared.kind || permission.version !== 2 ||
              !metadataReadRecipeMatchesPermission(permission,prepared.recipe) || !brokerMetadataFactsMatch({recipe:prepared.recipe,facts:next.evidence.read.observation.facts})) ||
          permission.bindingRevision !== prepared.bindingRevision ||
          permission.authorizationDigest !== prepared.authorizationDigest || permission.workspaceLeaseDigest !== prepared.workspaceLeaseDigest)
        throw new OperationRefused("operation_conflict");
      brokerAttempt.parse({ ...next.target, prepared, phase: { kind: "uncertain", reason: "result_unproven",
        launch: { kind: "spent", handle: original.handle, start: original.start }, death: original.death,
        ...(original.exit.kind === "unobserved" ? {} : { closeObservation: original.exit }) } });
      return;
    }
    if (saved.kind === "qualify_candidate") {
      const evidence = next.evidence;
      if (saved.prepared?.kind !== "qualify_candidate" || evidence.backend !== "runtime" || !("kind" in evidence) ||
          evidence.kind !== "qualification_run" && evidence.kind !== "qualification_not_run") throw new OperationRefused("operation_conflict");
      const common = { ...next.target, request: saved.input, prepared: saved.prepared, toolKind: saved.kind, nonce: evidence.start.nonce, containerName: `crew-attempt-${saved.attemptId}` };
      runtimeQualificationAttempt.parse(evidence.kind === "qualification_run" ? { ...common, version: 4,
        phase: { kind: "completed", start: evidence.start, report: evidence.report, result: next.result } } :
        { ...common, version: 5, actor: evidence.settlement.actor, witness: evidence.report.witness,
          phase: { kind: "completed", start: evidence.start, report: evidence.report, settlement: evidence.settlement, result: next.result } });
      return;
    }
    if (saved.kind === "freeze_candidate") {
      if (saved.prepared?.kind !== "freeze_candidate" || next.evidence.backend !== "allocator" || !("kind" in next.evidence)) throw new OperationRefused("operation_conflict");
      const { capture } = saved.prepared, { receipt } = next.evidence;
      if (receipt.candidateId !== capture.candidateId || receipt.bindingRevision !== capture.bindingRevision || receipt.requestDigest !== canonicalDigest(capture) ||
          receipt.installationId !== saved.prepared.source.installation.installationId || receipt.selectionDigest !== canonicalDigest({
            tracked: [...capture.tracked].sort(), newPaths: [...capture.newPaths].sort(), parentTreeDigest: capture.parentTreeDigest, parentGitTree: capture.parentGitTree,
          })) throw new OperationRefused("operation_conflict");
      return;
    }
    if (saved.kind === "checkout_repository") {
      if (next.evidence.backend !== "runtime" || !("kind" in next.evidence) || next.evidence.kind !== "checkout_repository") throw new OperationRefused("operation_conflict");
      const { backend: _, kind: _kind, ...phase } = next.evidence;
      runtimeCheckoutAttempt.parse({ ...next.target, request: saved.input, prepared: saved.prepared, version: 3, toolKind: saved.kind,
        nonce: next.evidence.start.nonce, containerName: `crew-attempt-${saved.attemptId}`, phase: { ...phase, kind: "completed", result: next.result } });
      return;
    }
    if (next.evidence.backend === "runtime" && "kind" in next.evidence) throw new OperationRefused("operation_conflict");
    if (next.evidence.backend !== "broker") return;
    if (!next.evidence.worker) throw new OperationRefused("operation_conflict");
    const { backend: _, ...facts } = next.evidence;
    brokerAttempt.parse({ ...next.target, prepared: saved.prepared, phase: { ...facts, kind: "completed", result: next.result } });
  }
  private async finish(db: PoolClient, saved: z.infer<typeof assignedOperation>, next: z.infer<typeof operationCompletion>) {
    if (saved.state.kind === "completed") {
      if (canonical(saved.state) !== canonical(next)) throw new OperationRefused("operation_conflict");
      return saved;
    }
    // Delivered uncertainty is an explicit retained owner disposition. A late
    // activity reply cannot rewrite its native delivery or original receipt.
    if (saved.state.kind === "uncertain" && saved.delivered) return saved;
    const { rows: [job] } = await db.query("SELECT state FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2", [saved.ownerId, saved.jobId]);
    if (jobSchema.parse(job.state).execution.kind === "recovery_required") return saved;
    if (saved.state.kind !== "dispatched" && saved.state.kind !== "uncertain") throw new OperationRefused("operation_conflict");
    return this.setState(db, saved, next);
  }
  async cancelBeforeDispatch(db: PoolClient, input: unknown) {
    const value = target.extend({ reason: cancellationReason }).parse(input), saved = await this.forAttempt(db, value);
    if (saved.state.kind === "cancelled" && saved.state.reason === value.reason) return saved;
    if (saved.state.kind !== "reserved") throw new OperationRefused("recovery_required");
    if(value.reason==="installation_maintenance"){
      await this.recordMaintenanceInterruption(db,saved.operationId);
    }
    return this.setState(db, saved, { kind: "cancelled", reason: value.reason });
  }
  async delivered(db: PoolClient, input: unknown) {
    const value = target.parse(input), saved = await this.forAttempt(db, value);
    if (saved.state.kind !== "completed" && saved.state.kind !== "cancelled") {
      const { rows: [row] } = await db.query("SELECT birbcrew_ts.repository_retained_for_owner($1,$2) AS permitted", [saved.jobId, saved.generation]);
      if (saved.state.kind !== "uncertain" || !codingToolKind.safeParse(saved.kind).success || row?.permitted !== true) throw new OperationRefused("recovery_required");
    }
    await db.query(`UPDATE birbcrew_ts.job_operations SET delivered_at=COALESCE(delivered_at,clock_timestamp()) WHERE operation_id=$1`, [saved.operationId]);
    if (!saved.delivered && saved.state.kind === "uncertain") await appendToolObservation(db, saved);
    return { ...saved, delivered: true };
  }
  private async setState(db: PoolClient, saved: z.infer<typeof assignedOperation>, next: z.infer<typeof state>) {
    await db.query(`UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1`, [saved.operationId, codingJson.stringify(next)]);
    const updated = assignedOperation.parse({ ...saved, state: next });
    if (saved.state.kind !== next.kind) await appendToolObservation(db, updated);
    return updated;
  }
}
