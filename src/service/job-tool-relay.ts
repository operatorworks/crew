import { operationInspection, historyOperationReplyMatches, type JobHistory } from "./job-restored-history-contract.ts";
import { operationFirstStartProtocol } from "./job-tool-catalog.ts";
import { completionContainerExit } from "./job-effect-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { z } from "zod";
import type { MemberStore } from "./store.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import type { JobEffects } from "./job-effects.ts";
import { operationEffectTarget, operationEffectDispatch, operationEffectAcknowledgment, operationEffectCompletion, operationEffectRetirement } from "./job-operation-effects.ts";
import { effectsObservation } from "./job-effects-contract.ts";
import type { JobRuntimeClient } from "./job-runtime-client.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { codingToolRequest } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { captureToolProgress } from "./job-tool-progress.ts";
import { prepareCandidateSource } from "./job-candidate-source.ts";
import { jobPreparationInput } from "./job-preparation-input.ts";
import { preparePublicationSource } from "./job-publication-source.ts";
import { pushReadPermissionTarget } from "./job-publication-readback-contract.ts";
import { JobWatch } from "./job-watch.ts";

const scope = effectScope.extend({ ownerId: z.string().min(1).max(256) });
const proposal = scope.extend({ episodeId: z.uuid(), nativeCallId: z.string().min(1).max(256), request: codingToolRequest });
const target = scope.extend({ operationId: z.uuid() });
const advanceInput=z.union([proposal,target.extend({kind:z.literal("owner_linked")})]);

/** The committed SQL start decision is the only path to dispatch. Every later
 * invocation asks about the same attempt, including after a lost dispatch reply.
 * Runtime results remain retained until a separate, post-commit acknowledgment. */
export class JobToolRelay {
  private readonly journal = new JobOperations();
  private readonly store: Pick<MemberStore, "transaction">;
  private readonly effects: Pick<JobEffects, "dispatch" | "status" | "acknowledge" | "readCandidateSource" | "readPublicationSource" | "readRetire">;
  private readonly history: JobHistory;
  private readonly runtime: Pick<JobRuntimeClient, "progress">;
  constructor(input: { history: JobHistory; store: Pick<MemberStore, "transaction">; effects: Pick<JobEffects, "dispatch" | "status" | "acknowledge" | "readCandidateSource" | "readPublicationSource" | "readRetire">; runtime: Pick<JobRuntimeClient, "progress"> }) {
    this.history = input.history; this.store = input.store; this.runtime = input.runtime; this.effects = input.effects;
  }
  async advance(input: unknown): Promise<JobOperation> {
    const value = advanceInput.parse(input);
    let preparation: z.infer<typeof jobPreparationInput> | undefined;
    if (!("kind" in value) && value.request.kind === "freeze_candidate") {
      const selected = await this.store.transaction(async db => {
        if (await this.journal.proposal(db,{ ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
          episodeId: value.episodeId, nativeCallId: value.nativeCallId, kind: value.request.kind, input: value.request })) return null;
        return prepareCandidateSource(db,{ ownerId: value.ownerId, jobId: value.jobId, generation: value.generation });
      });
      if (selected) preparation = { kind:"freeze_candidate", source: selected, manifest: await this.effects.readCandidateSource(selected) };
    }
    if (!("kind" in value) && value.request.kind === "push_commit") {
      const request = value.request;
      const selected = await this.store.transaction(async db => {
        if (await this.journal.proposal(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,
          episodeId:value.episodeId,nativeCallId:value.nativeCallId,kind:request.kind,input:request})) return null;
        return preparePublicationSource(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,commitId:request.commitId});
      });
      if (selected) preparation = await this.effects.readPublicationSource(selected);
    }
    const claim = await this.store.transaction(async db => {
      if("kind" in value)return this.journal.claimLinkedStart(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,operationId:value.operationId});
      const saved = await this.journal.reserve(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
        episodeId: value.episodeId, nativeCallId: value.nativeCallId, kind: value.request.kind, input: value.request, firstStart: operationFirstStartProtocol(value.request.kind) }, preparation);
      if((saved.kind==="push_commit" || saved.kind==="reply_to_pr") &&
        (await new JobWatch().publicationBoundary(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,operationId:saved.operationId})).kind==="waiting_read") {
        return {kind:"waiting_read" as const,operation:saved};
      }
      return this.journal.claimStart(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
        operationId: saved.operationId, attemptId: saved.attemptId, firstStart: operationFirstStartProtocol(value.request.kind) });
    });
    if (claim.kind === "settled" || claim.kind === "waiting_read") return claim.operation;
    const saved = claim.operation;
    const attemptTarget = { jobId: value.jobId, generation: value.generation, operationId: saved.operationId, attemptId: saved.attemptId };
    const journalTarget = { ...attemptTarget, ownerId: value.ownerId };
    let observed: z.infer<typeof effectsObservation>;
    try {
      observed = effectsObservation.parse(claim.kind === "start"
        ? await this.effects.dispatch(operationEffectDispatch(saved))
        : await this.effects.status(operationEffectTarget(saved)));
    } catch (error) {
      // A transport failure cannot distinguish a lost request from a lost reply.
      // Neither case grants permission to dispatch this operation again.
      if (error instanceof RuntimeRefused && (error.code === "stale_generation" || error.code === "runtime_conflict")) throw error;
      return this.store.transaction(db => this.journal.markUncertain(db, { ...journalTarget,
        reason: error instanceof RuntimeRefused && error.code === "attempt_not_found" ? "handle_unproven" : "lost_reply" }));
    }
    const completion = operationEffectCompletion(saved, observed);
    if (completion) return this.store.transaction(db => "version" in completion ? this.journal.completeEvidence(db, completion) :
      this.journal.complete(db, { ...journalTarget, result: completion.result, exit: completion.exit }));
    if (observed.backend !== "runtime") {
      const phase = observed.attempt.phase;
      return this.store.transaction(db => phase.kind === "uncertain" || phase.kind === "retired"
        ? this.journal.markUncertain(db, { ...journalTarget, reason: "result_unproven" })
        : this.journal.get(db, { ownerId: value.ownerId, operationId: saved.operationId }));
    }
    const observation = observed.attempt;
    const phase = observation.phase;
    switch (phase.kind) {
      case "completed": throw new OperationRefused("operation_conflict");
      case "uncertain":
        return this.store.transaction(db => this.journal.markUncertain(db, { ...journalTarget,
          reason: phase.reason === "termination_unproven" ? "termination_unproven" : "result_unproven" }));
      case "retired":
      case "cancelled":
        return this.store.transaction(db => this.journal.markUncertain(db, { ...journalTarget, reason: "result_unproven" }));
      case "intent":
      case "prepared":
      case "finishing":
        return this.store.transaction(db => this.journal.get(db, { ownerId: value.ownerId, operationId: saved.operationId }));
      case "starting":
      case "running":
        await captureToolProgress({ store: this.store, runtime: this.runtime, operation: saved });
        return this.store.transaction(db => this.journal.get(db, { ownerId: value.ownerId, operationId: saved.operationId }));
      default: {
        const exhaustive: never = phase;
        return exhaustive;
      }
    }
  }
  async inspect(operation: JobOperation): Promise<z.infer<typeof operationInspection>> {
    const target = operationEffectTarget(operation);
    if (target.backend !== "allocator") {
      const result = await this.history.operation(target);
      if (!historyOperationReplyMatches(target, result)) throw new OperationRefused("recovery_required");
      if (result.kind === "restored") return operationInspection.parse(result);
    }
    return { kind: "current", observation: await this.effects.status(target) };
  }
  /** Call only after SQL completion has committed. A failed reply is retried by
   * digest against the same operation; the journal remains authoritative. */
  async releaseResult(input: unknown) {
    const value = target.parse(input);
    const cached = await this.store.transaction(db => this.journal.finalizedResult(db, value));
    switch (cached.kind) {
      case "source_finalized":
      case "source_acknowledged": return cached;
      case "physically_retired": return cached.observation;
      case "source_held": throw new OperationRefused("recovery_required");
      case "physical_pending": break;
      default: { const exhaustive: never = cached; return exhaustive; }
    }
    const saved = await this.store.transaction(async db => {
      const saved = await this.journal.get(db, { ownerId: value.ownerId, operationId: value.operationId });
      if (saved.jobId !== value.jobId) throw new OperationRefused("operation_conflict");
      return this.journal.currentAttempt(db, { ...value, attemptId: saved.attemptId });
    });
    if (saved.state.kind !== "completed") throw new OperationRefused("recovery_required");
    const observed = await this.effects.acknowledge(operationEffectAcknowledgment(saved));
    if (!("version" in saved.state)) {
      if (observed.backend !== "runtime" || observed.attempt.toolKind === "qualify_candidate") throw new OperationRefused("operation_conflict");
      const receipt = observed.attempt, exit = completionContainerExit(saved.state);
      if (receipt.phase.kind !== "retired" || receipt.phase.resultDigest !== canonicalDigest(saved.state.result) || canonicalDigest(receipt.phase.exit) !== canonicalDigest(exit)) throw new OperationRefused("operation_conflict");
      await this.store.transaction(db => this.journal.acknowledgeResult(db, { ownerId: value.ownerId, observation: receipt }));
      return observed;
    }
    const receipt = operationEffectRetirement(saved, observed);
    await this.store.transaction(db => this.journal.acknowledgeEffectResult(db, { ownerId: value.ownerId, observation: receipt }));
    if (saved.state.version !== 2) {
      const result = await this.effects.readRetire(pushReadPermissionTarget(saved.state.evidence.read.permission));
      if (result.kind !== "removed") throw new OperationRefused("recovery_required");
    }
    return observed;
  }
}
