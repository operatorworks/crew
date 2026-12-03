import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { containerCompletion, containerExitEvidence, operationResult } from "./job-operation-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { brokerCompletedPhase } from "./job-broker-contract.ts";
import { candidateReceipt } from "./job-candidate-contract.ts";
import { candidateSettlement } from "./job-candidate-lifecycle.ts";

export const operationEvidence = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("runtime"), exit: containerExitEvidence }),
  brokerCompletedPhase.omit({ kind: true, result: true }).extend({ backend: z.literal("broker") }),
  z.strictObject({ backend: z.literal("allocator"), receipt: candidateReceipt, settlement: candidateSettlement }),
]);
export const effectCompletion = z.strictObject({ kind: z.literal("completed"), version: z.literal(2),
  result: operationResult, target: physicalStartTarget, evidence: operationEvidence }).refine(value => {
  const { evidence, target } = value;
  if (evidence.backend !== target.backend) return false;
  switch (evidence.backend) {
    case "runtime": return true;
    case "broker": return canonicalDigest(physicalStartTarget.strip().parse(evidence.start)) === canonicalDigest(target) &&
      evidence.start.nonce === evidence.handle.nonce && evidence.handle.attemptId === target.attemptId && evidence.death.attemptId === target.attemptId &&
      evidence.death.bootId === evidence.handle.supervisor.bootId && evidence.death.cgroupInode === evidence.handle.cgroupInode &&
      [evidence.handle.supervisor, evidence.handle.worker].every(original => evidence.death.observedProcesses.some(actor => canonicalDigest(original) === canonicalDigest(actor)));
    case "allocator": return evidence.receipt.jobId === target.jobId && evidence.receipt.operationId === target.operationId &&
      evidence.receipt.attemptId === target.attemptId && evidence.receipt.generation === target.generation;
    default: { const exhaustive: never = evidence; return exhaustive; }
  }
});
/** Legacy bodies remain exact values; decoding never adds version/evidence or
 * changes the historical result, ACK or source digest. */
export const operationCompletion = z.union([containerCompletion, effectCompletion]);
export type OperationCompletion = z.infer<typeof operationCompletion>;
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
