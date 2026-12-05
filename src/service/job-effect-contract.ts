import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { containerCompletion, containerExitEvidence, operationResult } from "./job-operation-contract.ts";
import { physicalStartTarget, physicalStartReceipt } from "./job-physical-start-contract.ts";
import { brokerCompletedPhase, brokerRetirement } from "./job-broker-contract.ts";
import { candidateReceipt } from "./job-candidate-contract.ts";
import { candidateSettlement, candidateRetirement } from "./job-candidate-lifecycle.ts";
import { runtimeCheckoutOutcome } from "./job-runtime-checkout-contract.ts";
import { runtimeRetirement } from "./job-runtime-state.ts";
import { brokerCompletionEvidence, brokerCompletionMatches } from "./job-broker-completion-contract.ts";

export const checkoutCompletionEvidence = z.strictObject({ backend: z.literal("runtime"), kind: z.literal("checkout_repository"),
  exit: containerExitEvidence, start: physicalStartReceipt, outcome: runtimeCheckoutOutcome });
export const operationEvidence = z.union([
  z.strictObject({ backend: z.literal("runtime"), exit: containerExitEvidence }),
  checkoutCompletionEvidence,
  brokerCompletionEvidence,
  z.strictObject({ backend: z.literal("allocator"), receipt: candidateReceipt, settlement: candidateSettlement }),
  z.strictObject({ backend: z.literal("allocator"), kind: z.literal("freeze_candidate"), receipt: candidateReceipt,
    settlement: candidateSettlement, start: physicalStartReceipt }),
]);
export const effectCompletion = z.strictObject({ kind: z.literal("completed"), version: z.literal(2),
  result: operationResult, target: physicalStartTarget, evidence: operationEvidence }).refine(value => {
  const { evidence, target } = value;
  if (evidence.backend !== target.backend) return false;
  switch (evidence.backend) {
    case "runtime": {
      if (!("kind" in evidence)) return true;
      const outcome = evidence.outcome;
      if (canonicalDigest(physicalStartTarget.strip().parse(evidence.start)) !== canonicalDigest(target) ||
          evidence.exit.exitCode !== (outcome.kind === "import_refused" ? 1 : 0) || value.result.isError !== (outcome.kind !== "installed")) return false;
      return outcome.kind === "installed" ? canonicalDigest(outcome.installation.plan.target) === canonicalDigest(target) && outcome.installation.installationId === evidence.start.installationId :
        outcome.stage.jobId === target.jobId && outcome.stage.operationId === target.operationId && outcome.stage.attemptId === target.attemptId;
    }
    case "broker": return brokerCompletionMatches(target, evidence);
    case "allocator": return evidence.receipt.jobId === target.jobId && evidence.receipt.operationId === target.operationId &&
      evidence.receipt.attemptId === target.attemptId && evidence.receipt.generation === target.generation &&
      (!("kind" in evidence) || canonicalDigest(physicalStartTarget.strip().parse(evidence.start)) === canonicalDigest(target) &&
        evidence.start.installationId === evidence.receipt.installationId);
    default: { const exhaustive: never = evidence; return exhaustive; }
  }
});
/** Legacy bodies remain exact values; decoding never adds version/evidence or
 * changes the historical result, ACK or source digest. */
export const operationCompletion = z.union([containerCompletion, effectCompletion]);
export type OperationCompletion = z.infer<typeof operationCompletion>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const attemptTarget = physicalStartTarget.pick({ jobId: true, generation: true, operationId: true, attemptId: true });
export const effectRetirement = z.strictObject({ version: z.literal(2), target: physicalStartTarget, resultDigest: digest, completionDigest: digest,
  retired: z.discriminatedUnion("backend", [
    z.strictObject({ backend: z.literal("runtime"), receipt: runtimeRetirement }),
    z.strictObject({ backend: z.literal("broker"), receipt: brokerRetirement }),
    z.strictObject({ backend: z.literal("allocator"), receipt: candidateRetirement }),
  ]) }).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 1024 * 1024).refine(value => {
  const { target, retired } = value;
  if (target.backend !== retired.backend || canonicalDigest(attemptTarget.strip().parse(target)) !== canonicalDigest(attemptTarget.strip().parse(retired.receipt))) return false;
  switch (retired.backend) {
    case "runtime": return (retired.receipt.toolKind !== "checkout_repository" || canonicalDigest(physicalStartTarget.strip().parse(retired.receipt)) === canonicalDigest(target)) &&
      retired.receipt.inputDigest === target.inputDigest && retired.receipt.containerName === `crew-attempt-${target.attemptId}` && retired.receipt.phase.resultDigest === value.resultDigest;
    case "broker": return canonicalDigest(physicalStartTarget.strip().parse(retired.receipt)) === canonicalDigest(target) && retired.receipt.phase.resultDigest === value.resultDigest;
    case "allocator": return !("version" in retired.receipt) ||
      canonicalDigest(physicalStartTarget.strip().parse(retired.receipt.authority)) === canonicalDigest(target);
    default: { const exhaustive: never = retired; return exhaustive; }
  }
});
export type EffectRetirement = z.infer<typeof effectRetirement>;
/** Compare the physical retirement with the exact committed completion. A
 * candidate retires its copy receipt, without claiming allocator process death. */
export function retirementMatchesCompletion(completion: z.infer<typeof effectCompletion>, acknowledgment: EffectRetirement) {
  if (canonicalDigest(completion.target) !== canonicalDigest(acknowledgment.target) || canonicalDigest(completion) !== acknowledgment.completionDigest ||
    canonicalDigest(completion.result) !== acknowledgment.resultDigest) return false;
  const { evidence } = completion, { retired } = acknowledgment;
  switch (retired.backend) {
    case "runtime": {
      if (evidence.backend !== "runtime" || canonicalDigest(retired.receipt.phase.exit) !== canonicalDigest(evidence.exit)) return false;
      if (retired.receipt.toolKind !== "checkout_repository") return !("kind" in evidence);
      return "kind" in evidence && canonicalDigest(retired.receipt.phase.start) === canonicalDigest(evidence.start) &&
        canonicalDigest(retired.receipt.phase.outcome) === canonicalDigest(evidence.outcome);
    }
    case "broker": {
      if (evidence.backend !== "broker") return false;
      const { backend: _, ...facts } = evidence;
      const phase = retired.receipt.phase;
      return phase.evidenceDigest === canonicalDigest(brokerCompletedPhase.parse({ ...facts, kind: "completed", result: completion.result })) &&
        canonicalDigest(phase.handle) === canonicalDigest(evidence.handle) && canonicalDigest(phase.start) === canonicalDigest(evidence.start) && canonicalDigest(phase.death) === canonicalDigest(evidence.death);
    }
    case "allocator": return evidence.backend === "allocator" && retired.receipt.candidateId === evidence.receipt.candidateId &&
      retired.receipt.requestDigest === evidence.receipt.requestDigest && retired.receipt.phase.receiptDigest === canonicalDigest(evidence.receipt) &&
      canonicalDigest(retired.receipt.phase.settlement) === canonicalDigest(evidence.settlement) &&
      ("kind" in evidence ? "version" in retired.receipt && canonicalDigest(retired.receipt.phase.start) === canonicalDigest(evidence.start) : !("version" in retired.receipt));
    default: { const exhaustive: never = retired; return exhaustive; }
  }
}
export function completionFinishedAt(value: OperationCompletion) {
  if ("exit" in value) return value.exit.finishedAt;
  switch (value.evidence.backend) {
    case "runtime": return value.evidence.exit.finishedAt;
    case "broker": return value.evidence.death.observedAt;
    case "allocator": return value.evidence.receipt.capturedAt;
    default: { const exhaustive: never = value.evidence; return exhaustive; }
  }
}
export function completionContainerExit(value: OperationCompletion) {
  return "exit" in value ? value.exit : value.evidence.backend === "runtime" ? value.evidence.exit : null;
}
