import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerCompletedPhase, brokerTarget } from "./job-broker-contract.ts";
import { operationResult } from "./job-operation-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";

// Broker-only evidence is independent of runtime journals so a runtime
// checkout can bind its producer without a recursive schema initialization.
export const brokerCompletionEvidence = brokerCompletedPhase.omit({ kind: true, result: true }).extend({ backend: z.literal("broker") });
export function brokerCompletionMatches(target: z.infer<typeof physicalStartTarget>, evidence: z.infer<typeof brokerCompletionEvidence>) {
  return target.backend === "broker" &&
    canonicalDigest(physicalStartTarget.strip().parse(evidence.start)) === canonicalDigest(target) &&
    evidence.start.nonce === evidence.handle.nonce && evidence.handle.attemptId === target.attemptId && evidence.death.attemptId === target.attemptId &&
    evidence.death.bootId === evidence.handle.supervisor.bootId && evidence.death.cgroupInode === evidence.handle.cgroupInode &&
    [evidence.handle.supervisor, evidence.handle.worker].every(original => evidence.death.observedProcesses.some(actor => canonicalDigest(original) === canonicalDigest(actor)));
}
export const brokerEffectCompletion = z.strictObject({ kind: z.literal("completed"), version: z.literal(2),
  result: operationResult, target: brokerTarget, evidence: brokerCompletionEvidence }).refine(({ evidence, target }) => brokerCompletionMatches(target, evidence));
