import { completionContainerExit } from "./job-effect-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { z } from "zod";
import type { MemberStore } from "./store.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import type { JobRuntimeClient } from "./job-runtime-client.ts";
import { RuntimeRefused, runtimeAttempt, type RuntimeAttempt } from "./job-runtime-state.ts";
import { codingToolRequest } from "./job-tools.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { captureToolProgress } from "./job-tool-progress.ts";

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
  private readonly runtime: Pick<JobRuntimeClient, "dispatch" | "status" | "acknowledge" | "progress">;
  constructor(input: { store: Pick<MemberStore, "transaction">; runtime: Pick<JobRuntimeClient, "dispatch" | "status" | "acknowledge" | "progress"> }) {
    this.store = input.store; this.runtime = input.runtime;
  }
  async advance(input: unknown): Promise<JobOperation> {
    const value = advanceInput.parse(input);
    const claim = await this.store.transaction(async db => {
      if("kind" in value)return this.journal.claimLinkedStart(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,operationId:value.operationId});
      const saved = await this.journal.reserve(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
        episodeId: value.episodeId, nativeCallId: value.nativeCallId, kind: value.request.kind, input: value.request });
      return this.journal.claimStart(db, { ownerId: value.ownerId, jobId: value.jobId, generation: value.generation,
        operationId: saved.operationId, attemptId: saved.attemptId });
    });
    if (claim.kind === "settled") return claim.operation;
    const saved = claim.operation;
    const request=codingToolRequest.parse(saved.input);
    const attemptTarget = { jobId: value.jobId, generation: value.generation, operationId: saved.operationId, attemptId: saved.attemptId };
    const journalTarget = { ...attemptTarget, ownerId: value.ownerId };
    let observation: RuntimeAttempt;
    try {
      observation = runtimeAttempt.parse(claim.kind === "start"
        ? await this.runtime.dispatch({ ...attemptTarget, request })
        : await this.runtime.status(attemptTarget));
    } catch (error) {
      // A transport failure cannot distinguish a lost request from a lost reply.
      // Neither case grants permission to dispatch this operation again.
      if (error instanceof RuntimeRefused && (error.code === "stale_generation" || error.code === "runtime_conflict")) throw error;
      return this.store.transaction(db => this.journal.markUncertain(db, { ...journalTarget,
        reason: error instanceof RuntimeRefused && error.code === "attempt_not_found" ? "handle_unproven" : "lost_reply" }));
    }
    if (observation.jobId !== saved.jobId || observation.operationId !== saved.operationId || observation.attemptId !== saved.attemptId ||
        observation.generation !== saved.generation || observation.inputDigest !== saved.inputDigest || observation.toolKind !== saved.kind ||
        observation.containerName !== `crew-attempt-${saved.attemptId}`) throw new OperationRefused("operation_conflict");
    const phase = observation.phase;
    switch (phase.kind) {
      case "completed":
        return this.store.transaction(db => this.journal.complete(db, { ...journalTarget, result: phase.result, exit: phase.exit }));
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
  /** Call only after SQL completion has committed. A failed reply is retried by
   * digest against the same operation; the journal remains authoritative. */
  async releaseResult(input: unknown) {
    const value = target.parse(input);
    const saved = await this.store.transaction(async db => {
      const saved = await this.journal.get(db, { ownerId: value.ownerId, operationId: value.operationId });
      if (saved.jobId !== value.jobId) throw new OperationRefused("operation_conflict");
      return this.journal.currentAttempt(db, { ...value, attemptId: saved.attemptId });
    });
    if (saved.state.kind !== "completed" || !completionContainerExit(saved.state)) throw new OperationRefused("recovery_required");
    const resultDigest = canonicalDigest(saved.state.result);
    const receipt = await this.runtime.acknowledge({ jobId: value.jobId, generation: value.generation, operationId: saved.operationId,
      attemptId: saved.attemptId, resultDigest });
    if (receipt.operationId !== saved.operationId || receipt.attemptId !== saved.attemptId || receipt.jobId !== saved.jobId ||
        receipt.phase.kind !== "retired" || receipt.phase.resultDigest !== resultDigest || canonicalDigest(receipt.phase.exit) !== canonicalDigest(completionContainerExit(saved.state))) {
      throw new OperationRefused("operation_conflict");
    }
    await this.store.transaction(db => this.journal.acknowledgeResult(db, { ownerId: value.ownerId, observation: receipt }));
    return receipt;
  }
}
