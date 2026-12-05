import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import type { JobOperation } from "./job-operations.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { effectsDispatch, effectsTarget, effectsAcknowledgment, effectsObservation, effectsObservationMatches } from "./job-effects-contract.ts";
import { effectCompletion, effectRetirement } from "./job-effect-contract.ts";
import { containerCompletion } from "./job-operation-contract.ts";
import { codingToolRequest } from "@birbcrew/client/contract";
import { freezeOperationDispatch, freezeOperationPreparation, freezePhysicalCapture } from "./job-freeze-contract.ts";
import { candidateCaptureReplyMatches } from "./job-candidate-lifecycle.ts";

export function operationEffectTarget(operation: JobOperation) {
  const { ownerId, jobId, generation, operationId, attemptId, inputDigest, preparedDigest, backend } = operation;
  const target = { ownerId, jobId, generation, operationId, attemptId, inputDigest, preparedDigest, backend };
  switch (backend) {
    case "runtime": return effectsTarget.parse({ backend, input: preparedDigest === null ?
      { version: "legacy_runtime", ownerId, jobId, generation, operationId, attemptId, inputDigest } : target });
    case "broker": return effectsTarget.parse({ backend, input: target });
    case "allocator": {
      const capture = freezeOperationPreparation.parse(operation.prepared).capture;
      if (capture.jobId !== jobId || capture.generation !== generation || capture.operationId !== operationId || capture.attemptId !== attemptId) throw new Error("operation_effect_conflict");
      return effectsTarget.parse({ backend, input: { jobId, generation, operationId, attemptId, candidateId: capture.candidateId, requestDigest: canonicalDigest(capture) } });
    }
    default: { const exhaustive: never = backend; return exhaustive; }
  }
}
export function operationEffectDispatch(operation: JobOperation) {
  const target = operationEffectTarget(operation);
  switch (target.backend) {
    case "runtime": return effectsDispatch.parse({ backend: "runtime", input: { ...target.input, prepared: operation.prepared, request: codingToolRequest.parse(operation.input) } });
    case "broker": return effectsDispatch.parse({ backend: "broker", input: { ...target.input, prepared: operation.prepared } });
    case "allocator": return effectsDispatch.parse({ backend: "allocator", input: freezePhysicalCapture(freezeOperationDispatch.parse({
      ...physicalStartTarget.strip().parse(operation), request: operation.input, prepared: operation.prepared,
    })) });
    default: { const exhaustive: never = target; return exhaustive; }
  }
}
export function operationEffectAcknowledgment(operation: JobOperation) {
  if (operation.state.kind !== "completed") throw new Error("operation_effect_conflict");
  const target = operationEffectTarget(operation), resultDigest = canonicalDigest(operation.state.result);
  if ("version" in operation.state && operation.state.version === 3) {
    return effectsAcknowledgment.parse({ backend: "broker", input: { ...target.input, completion: operation.state } });
  }
  if (target.backend === "allocator") {
    if (!("evidence" in operation.state) || operation.state.evidence.backend !== "allocator") throw new Error("operation_effect_conflict");
    const { requestDigest: _, ...input } = target.input;
    return effectsAcknowledgment.parse({ backend: "allocator", input: { ...input, receiptDigest: canonicalDigest(operation.state.evidence.receipt) } });
  }
  return effectsAcknowledgment.parse({ backend: target.backend, input: { ...target.input, resultDigest } });
}
export function operationEffectCompletion(operation: JobOperation, observed: z.infer<typeof effectsObservation>) {
  const target = operationEffectTarget(operation);
  if (!effectsObservationMatches(target, observed)) throw new Error("operation_effect_conflict");
  switch (observed.backend) {
    case "runtime": {
      if (observed.attempt.phase.kind !== "completed") return null;
      if (observed.attempt.toolKind === "qualify_candidate") {
        const { result, start, report } = observed.attempt.phase;
        if (observed.attempt.version === 5) return effectCompletion.parse({ kind: "completed", version: 2, target: physicalStartTarget.parse(target.input), result,
          evidence: { backend: "runtime", kind: "qualification_not_run", start, report, settlement: observed.attempt.phase.settlement } });
        return effectCompletion.parse({ kind: "completed", version: 2, target: physicalStartTarget.parse(target.input), result,
          evidence: { backend: "runtime", kind: "qualification_run", start, report } });
      }
      if (observed.attempt.toolKind === "checkout_repository") {
        const { result, exit, start, outcome } = observed.attempt.phase;
        return effectCompletion.parse({ kind: "completed", version: 2, target: physicalStartTarget.parse(target.input), result,
          evidence: { backend: "runtime", kind: "checkout_repository", exit, start, outcome } });
      }
      const { result, exit } = observed.attempt.phase;
      if (operation.preparedDigest === null) return containerCompletion.parse({ kind: "completed", result, exit });
      return effectCompletion.parse({ kind: "completed", version: 2, target: physicalStartTarget.parse(target.input), result, evidence: { backend: "runtime", exit } });
    }
    case "broker": {
      if (observed.attempt.phase.kind !== "completed") return null;
      const { kind: _, result, ...evidence } = observed.attempt.phase;
      return effectCompletion.parse({ kind: "completed", version: 2, target: physicalStartTarget.parse(target.input), result, evidence: { backend: "broker", ...evidence } });
    }
    case "allocator": {
      if (observed.attempt.phase.kind !== "completed") return null;
      const dispatch = operationEffectDispatch(operation);
      if (dispatch.backend !== "allocator" || !("version" in dispatch.input) || !("version" in observed.attempt) ||
          !candidateCaptureReplyMatches(dispatch.input,observed.attempt)) throw new Error("operation_effect_conflict");
      const { receipt, settlement } = observed.attempt.phase;
      return effectCompletion.parse({ kind: "completed", version: 2, target: physicalStartTarget.strip().parse(operation),
        result: { text: JSON.stringify({ kind: "frozen_candidate", receipt }), isError: false },
        evidence: { backend: "allocator", kind: "freeze_candidate", receipt, settlement, start: observed.attempt.phase.start } });
    }
    default: { const exhaustive: never = observed; return exhaustive; }
  }
}
export function operationEffectRetirement(operation: JobOperation, observed: z.infer<typeof effectsObservation>) {
  const completed = effectCompletion.parse(operation.state);
  if (completed.version === 3) {
    if (observed.backend !== "broker" || observed.attempt.phase.kind !== "retired" || !observed.attempt.phase.reconciliation ||
        canonicalDigest(observed.attempt.phase.reconciliation.retired.receipt.completion) !== canonicalDigest(completed)) throw new Error("operation_effect_conflict");
    return effectRetirement.parse(observed.attempt.phase.reconciliation);
  }
  return effectRetirement.parse({ version: 2, target: completed.target, resultDigest: canonicalDigest(completed.result), completionDigest: canonicalDigest(completed),
    retired: { backend: observed.backend, receipt: observed.attempt } });
}
