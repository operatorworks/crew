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
import { qualificationRunReport, qualificationNotRunReport, qualificationStorageSettlement, qualificationNativeResult } from "./job-qualification-report.ts";
import { publicationReconciledCompletion, publicationReconciledRetirement } from "./job-publication-readback-contract.ts";

export const qualificationCompletionEvidence = z.union([
  z.strictObject({ backend: z.literal("runtime"), kind: z.literal("qualification_run"), start: physicalStartReceipt, report: qualificationRunReport }),
  z.strictObject({ backend: z.literal("runtime"), kind: z.literal("qualification_not_run"), start: physicalStartReceipt, report: qualificationNotRunReport, settlement: qualificationStorageSettlement }),
]);

export const checkoutCompletionEvidence = z.strictObject({ backend: z.literal("runtime"), kind: z.literal("checkout_repository"),
  exit: containerExitEvidence, start: physicalStartReceipt, outcome: runtimeCheckoutOutcome });
export const operationEvidence = z.union([
  z.strictObject({ backend: z.literal("runtime"), exit: containerExitEvidence }),
  checkoutCompletionEvidence,
  qualificationCompletionEvidence,
  brokerCompletionEvidence,
  z.strictObject({ backend: z.literal("allocator"), receipt: candidateReceipt, settlement: candidateSettlement }),
  z.strictObject({ backend: z.literal("allocator"), kind: z.literal("freeze_candidate"), receipt: candidateReceipt,
    settlement: candidateSettlement, start: physicalStartReceipt }),
]);
const physicalEffectCompletion = z.strictObject({ kind: z.literal("completed"), version: z.literal(2),
  result: operationResult, target: physicalStartTarget, evidence: operationEvidence }).refine(value => {
  const { evidence, target } = value;
  if (evidence.backend !== target.backend) return false;
  switch (evidence.backend) {
    case "runtime": {
      if (!("kind" in evidence)) return true;
      if (evidence.kind === "qualification_run" || evidence.kind === "qualification_not_run") return canonicalDigest(evidence.report.target) === canonicalDigest(target) &&
        canonicalDigest(physicalStartTarget.strip().parse(evidence.start)) === canonicalDigest(target) &&
        canonicalDigest(value.result) === canonicalDigest(qualificationNativeResult(evidence.report));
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
export const effectCompletion = z.union([physicalEffectCompletion, publicationReconciledCompletion]);
/** Legacy bodies remain exact values; decoding never adds version/evidence or
 * changes the historical result, ACK or source digest. */
export const operationCompletion = z.union([containerCompletion, effectCompletion]);
export type OperationCompletion = z.infer<typeof operationCompletion>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const attemptTarget = physicalStartTarget.pick({ jobId: true, generation: true, operationId: true, attemptId: true });
const physicalEffectRetirement = z.strictObject({ version: z.literal(2), target: physicalStartTarget, resultDigest: digest, completionDigest: digest,
  retired: z.discriminatedUnion("backend", [
    z.strictObject({ backend: z.literal("runtime"), receipt: runtimeRetirement }),
    z.strictObject({ backend: z.literal("broker"), receipt: brokerRetirement }),
    z.strictObject({ backend: z.literal("allocator"), receipt: candidateRetirement }),
  ]) }).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 1024 * 1024).refine(value => {
  const { target, retired } = value;
  if (target.backend !== retired.backend || canonicalDigest(attemptTarget.strip().parse(target)) !== canonicalDigest(attemptTarget.strip().parse(retired.receipt))) return false;
  switch (retired.backend) {
    case "runtime": return (retired.receipt.toolKind !== "checkout_repository" && retired.receipt.toolKind !== "qualify_candidate" || canonicalDigest(physicalStartTarget.strip().parse(retired.receipt)) === canonicalDigest(target)) &&
      retired.receipt.inputDigest === target.inputDigest && retired.receipt.containerName === `crew-attempt-${target.attemptId}` && retired.receipt.phase.resultDigest === value.resultDigest;
    case "broker": return !retired.receipt.phase.reconciliation &&
      canonicalDigest(physicalStartTarget.strip().parse(retired.receipt)) === canonicalDigest(target) && retired.receipt.phase.resultDigest === value.resultDigest;
    case "allocator": return !("version" in retired.receipt) ||
      canonicalDigest(physicalStartTarget.strip().parse(retired.receipt.authority)) === canonicalDigest(target);
    default: { const exhaustive: never = retired; return exhaustive; }
  }
});
export const effectRetirement = z.union([physicalEffectRetirement, publicationReconciledRetirement]);
export type EffectRetirement = z.infer<typeof effectRetirement>;
/** Compare the physical retirement with the exact committed completion. A
 * candidate retires its copy receipt, without claiming allocator process death. */
export function retirementMatchesCompletion(completion: z.infer<typeof effectCompletion>, acknowledgment: EffectRetirement) {
  if (canonicalDigest(completion.target) !== canonicalDigest(acknowledgment.target) || canonicalDigest(completion) !== acknowledgment.completionDigest ||
    canonicalDigest(completion.result) !== acknowledgment.resultDigest) return false;
  if (completion.version !== 2) return acknowledgment.version === completion.version &&
    canonicalDigest(acknowledgment.retired.receipt.completion) === canonicalDigest(completion);
  if (acknowledgment.version !== 2) return false;
  const { evidence } = completion, { retired } = acknowledgment;
  switch (retired.backend) {
    case "runtime": {
      if (evidence.backend !== "runtime") return false;
      if (retired.receipt.toolKind === "qualify_candidate") {
        if (!("kind" in evidence) || evidence.kind !== "qualification_run" && evidence.kind !== "qualification_not_run" ||
            canonicalDigest(retired.receipt.phase.report) !== canonicalDigest(evidence.report) || canonicalDigest(retired.receipt.phase.start) !== canonicalDigest(evidence.start)) return false;
        if (retired.receipt.version === 5) return evidence.kind === "qualification_not_run" && canonicalDigest(retired.receipt.phase.settlement) === canonicalDigest(evidence.settlement);
        return evidence.kind === "qualification_run";
      }
      if (!("exit" in evidence) || canonicalDigest(retired.receipt.phase.exit) !== canonicalDigest(evidence.exit)) return false;
      if (retired.receipt.toolKind !== "checkout_repository") return !("kind" in evidence);
      return "kind" in evidence && evidence.kind === "checkout_repository" && canonicalDigest(retired.receipt.phase.start) === canonicalDigest(evidence.start) &&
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
  if (value.version !== 2) return value.evidence.read.death.observedAt;
  switch (value.evidence.backend) {
    case "runtime": return "report" in value.evidence ? value.evidence.report.finishedAt : value.evidence.exit.finishedAt;
    case "broker": return value.evidence.death.observedAt;
    case "allocator": return value.evidence.receipt.capturedAt;
    default: { const exhaustive: never = value.evidence; return exhaustive; }
  }
}
export function completionContainerExit(value: OperationCompletion) {
  if ("exit" in value) return value.exit;
  if (value.evidence.backend !== "runtime") return null;
  if ("exit" in value.evidence) return value.evidence.exit;
  const { report } = value.evidence;
  return report.kind === "run" && report.execution.kind === "completed" ? report.execution.exit : null;
}
