import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { runtimeTarget, runtimeAttempt } from "./job-runtime-contract.ts";
import { brokerTarget, brokerAttempt } from "./job-broker-contract.ts";
import { candidateInspection } from "./job-candidate-contract.ts";
import { candidateAttempt } from "./job-candidate-lifecycle.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { prepareWorkspaceOperation } from "./job-operation-preparation.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const runtimeEffectTarget = z.union([
  physicalStartTarget.extend({ backend: z.literal("runtime") }),
  runtimeTarget.extend({ version: z.literal("legacy_runtime"), ownerId: physicalStartTarget.shape.ownerId, inputDigest: digest }),
]);
export const effectsTarget = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("runtime"), input: runtimeEffectTarget }),
  z.strictObject({ backend: z.literal("broker"), input: brokerTarget }),
  z.strictObject({ backend: z.literal("allocator"), input: candidateInspection }),
]);
export const effectsObservation = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("runtime"), attempt: runtimeAttempt }),
  z.strictObject({ backend: z.literal("broker"), attempt: brokerAttempt }),
  z.strictObject({ backend: z.literal("allocator"), attempt: candidateAttempt }),
]);

export const sourceOperationTarget = z.discriminatedUnion("backend", [effectsTarget.options[0], effectsTarget.options[1]]);
export const sourceOperationObservation = z.discriminatedUnion("backend", [effectsObservation.options[0], effectsObservation.options[1]]);

/** Target binding shared by ordinary effects and read-only source observations.
 * Dispatch-kind, acknowledgment and serving-policy checks belong to their callers. */
export function sourceOperationObservationMatches(request: z.infer<typeof sourceOperationTarget>, reply: z.infer<typeof sourceOperationObservation>) {
  if (request.backend === "runtime" && reply.backend === "runtime") {
    if (canonicalDigest(runtimeTarget.strip().parse(request.input)) !== canonicalDigest(runtimeTarget.strip().parse(reply.attempt))) return false;
    const preparedDigest = reply.attempt.toolKind === "checkout_repository" || reply.attempt.toolKind === "qualify_candidate" ? reply.attempt.preparedDigest : prepareWorkspaceOperation(reply.attempt.toolKind).preparedDigest;
    if ((reply.attempt.toolKind === "checkout_repository" || reply.attempt.toolKind === "qualify_candidate") && (!("preparedDigest" in request.input) ||
        canonicalDigest(physicalStartTarget.strip().parse(request.input)) !== canonicalDigest(physicalStartTarget.strip().parse(reply.attempt)))) return false;
    if (reply.attempt.inputDigest !== request.input.inputDigest ||
      ("preparedDigest" in request.input && request.input.preparedDigest !== preparedDigest)) return false;
    return true;
  }
  return request.backend === "broker" && reply.backend === "broker" &&
    canonicalDigest(brokerTarget.strip().parse(request.input)) === canonicalDigest(brokerTarget.strip().parse(reply.attempt));
}
