import { z } from "zod";
import { restoredAuthorityImport } from "./job-authority-import-contract.ts";
import { effectsObservation, sourceOperationObservation, sourceOperationTarget, sourceOperationObservationMatches } from "./job-operation-observation-contract.ts";

export const restoredHistorySelector = z.strictObject({ restoreOperationId: z.uuid().overwrite(value => value.toLowerCase()),
  brokerRootId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), runtimeRootId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/) })
  .refine(value => value.brokerRootId !== value.runtimeRootId);
const imported = restoredAuthorityImport.in.shape;
export const restoredHistorySource = z.strictObject({ generation: imported.generation, manifestSha256: imported.manifestSha256,
  epoch: imported.epoch, sourceBroker: imported.sourceBroker, sourceRuntimePolicyDigest: imported.sourceRuntimePolicyDigest });
export const restoredOperationObservation = z.strictObject({ kind: z.literal("restored"), source: restoredHistorySource,
  observation: sourceOperationObservation }).refine(({ source, observation }) => {
  if (observation.backend === "broker") return !("start" in observation.attempt.phase) ||
    observation.attempt.phase.start.installationId === source.sourceBroker.installationId &&
    observation.attempt.phase.start.instanceId === source.sourceBroker.instanceId;
  if (observation.attempt.toolKind === "checkout_repository") {
    const phase = observation.attempt.phase;
    if ((phase.kind === "completed" || phase.kind === "retired") && phase.outcome.kind === "installed")
      return phase.outcome.installation.installationId === source.sourceBroker.installationId &&
        phase.outcome.installation.runtimePolicyDigest === source.sourceRuntimePolicyDigest;
  }
  return observation.attempt.toolKind !== "qualify_candidate" ||
    observation.attempt.phase.kind !== "completed" && observation.attempt.phase.kind !== "retired" ||
    observation.attempt.phase.report.policyDigest === source.sourceRuntimePolicyDigest;
});
export const historyOperationResult = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("current") }), restoredOperationObservation]);
export const operationInspection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("current"), observation: effectsObservation }), restoredOperationObservation,
]);
export interface JobHistory {
  operation(target: z.infer<typeof sourceOperationTarget>): Promise<z.infer<typeof historyOperationResult>>;
}
export function historyOperationReplyMatches(target: z.infer<typeof sourceOperationTarget>, result: z.infer<typeof historyOperationResult>) {
  return result.kind === "current" || sourceOperationObservationMatches(target, result.observation);
}
