import { z } from "zod";
import { restoredAuthorityImport, importedFloorsMatch } from "./job-authority-import-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { containerCompletion, containerExitEvidence, effectScope, operationResult } from "./job-operation-contract.ts";
import { codingToolRequest, codingToolKind } from "./job-tools.ts";
import { egressState } from "./job-egress-contract.ts";
import { commandProgressFrame } from "./job-tool-progress-protocol.ts";
import { physicalStartTarget, physicalStartReceipt } from "./job-physical-start-contract.ts";
import { runtimeCheckoutDispatch, runtimeCheckoutOutcome, runtimeCheckoutImport } from "./job-runtime-checkout-contract.ts";
import { runtimeActivePhases as activePhases } from "./job-runtime-phase-contract.ts";
import { runtimeQualificationAttempt, runtimeQualificationRetirement } from "./job-runtime-qualification-contract.ts";
export { runtimeTermination } from "./job-runtime-phase-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase());
const generation = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const containerId = z.string().regex(/^[a-f0-9]{64}$/);
export const runtimeTarget = effectScope.extend({ operationId: uuid, attemptId: uuid });
export const runtimeDispatch = runtimeTarget.extend({ request: codingToolRequest });
export const runtimeAdoption = z.strictObject({ jobId: uuid, previousGeneration: generation.or(z.literal(0)), adoptionId: uuid });
export const runtimeAcknowledgment = runtimeTarget.extend({ resultDigest: digest });
export const runtimeLinkedOperation = runtimeTarget.extend({ commandId: uuid, newOperationId: uuid, newAttemptId: uuid,
  inputDigest: digest, terminationDigest: digest });
export const runtimeLinkedScope = runtimeTarget.extend({ installationId: uuid, policyDigest: digest, workspaceDigest: digest,
  inputDigest: digest, terminationDigest: digest });
const progressTarget = runtimeTarget.extend({ inputDigest: digest });
export const runtimeProgress = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unavailable") }),
  progressTarget.extend({ kind: z.literal("available"), toolKind: z.literal("command"), frame: commandProgressFrame }),
]);
export const runtimeRetiredPhase = z.strictObject({ kind: z.literal("retired"), resultDigest: digest, exit: containerExitEvidence });
const workspacePhase = z.discriminatedUnion("kind", [ ...activePhases,
  z.strictObject({ kind: z.literal("finishing"), result: operationResult, exit: containerExitEvidence }), containerCompletion, runtimeRetiredPhase,
]);
const checkoutCompleted = containerCompletion.extend({ start: physicalStartReceipt, outcome: runtimeCheckoutOutcome });
const checkoutRetired = runtimeRetiredPhase.extend({ start: physicalStartReceipt, outcome: runtimeCheckoutOutcome });
const checkoutPhase = z.discriminatedUnion("kind", [ ...activePhases,
  z.strictObject({ kind: z.literal("finishing"), exit: containerExitEvidence, start: physicalStartReceipt }), checkoutCompleted, checkoutRetired,
]);
const containerName = z.string().regex(/^crew-attempt-[a-f0-9-]{36}$/);
export const runtimeWorkspaceAttempt = runtimeTarget.extend({ inputDigest: digest, toolKind: codingToolKind, containerName, phase: workspacePhase });
export const runtimeCheckoutAttempt = runtimeCheckoutDispatch.safeExtend({ version: z.literal(3), toolKind: z.literal("checkout_repository"),
  nonce: digest, containerName, phase: checkoutPhase }).refine(value => {
  if (value.phase.kind === "finishing" || value.phase.kind === "completed" || value.phase.kind === "retired") {
    const { start } = value.phase;
    if (canonicalDigest(physicalStartTarget.strip().parse(start)) !== canonicalDigest(physicalStartTarget.strip().parse(value)) || start.nonce !== value.nonce ||
        start.installationId !== value.prepared.source.read.expectedIdentity.installationId || start.instanceId !== value.prepared.source.read.expectedIdentity.instanceId) return false;
  }
  if (value.phase.kind !== "completed" && value.phase.kind !== "retired") return true;
  const outcome = value.phase.outcome, target = physicalStartTarget.strip().parse(value);
  const facts = value.prepared.source.read.completion.evidence.worker.facts, imported = { ...runtimeCheckoutImport(value), treeDigest: facts.sourceTree.treeDigest,
    entries: facts.sourceTree.entries, bytes: facts.sourceTree.bytes };
  if (value.phase.exit.exitCode !== (outcome.kind === "import_refused" ? 1 : 0) || (value.phase.kind === "completed" && value.phase.result.isError !== (outcome.kind !== "installed"))) return false;
  if (outcome.kind === "installed") return canonicalDigest(outcome.installation.plan.target) === canonicalDigest(target) &&
    outcome.installation.installationId === value.prepared.source.read.expectedIdentity.installationId && outcome.installation.plan.adoptionId === value.prepared.source.read.scope.adoptionId &&
    outcome.installation.plan.bindingRevision === value.prepared.source.bindingRevision && canonicalDigest(outcome.installation.plan.imported) === canonicalDigest(imported);
  return outcome.stage.jobId === value.jobId && outcome.stage.operationId === value.operationId && outcome.stage.attemptId === value.attemptId &&
    (outcome.kind !== "workspace_not_empty" || canonicalDigest(outcome.imported) === canonicalDigest(imported));
});
const checkoutRuntimeAttempt = z.union([runtimeWorkspaceAttempt, runtimeCheckoutAttempt]);
export const runtimeAttempt = z.union([runtimeWorkspaceAttempt, runtimeCheckoutAttempt, runtimeQualificationAttempt]);
export const runtimeRetirement = z.union([runtimeWorkspaceAttempt.extend({ phase: runtimeRetiredPhase }), runtimeCheckoutAttempt.safeExtend({ phase: checkoutRetired }), runtimeQualificationRetirement]);
export type RuntimeAttempt = z.infer<typeof runtimeAttempt>;
export type RuntimeWorkspaceAttempt = z.infer<typeof runtimeWorkspaceAttempt>;
export type RuntimeCheckoutAttempt = z.infer<typeof runtimeCheckoutAttempt>;
export const runtimeAuthority = effectScope.extend({ adoptionId: uuid, phase: z.enum(["active", "quiescing", "quiesced"]) });
const registry = z.strictObject({ version: z.literal(2), installationId: uuid, policyDigest: digest,
  jobs: z.array(runtimeAuthority).max(1024), attempts: z.array(runtimeWorkspaceAttempt).max(4096),
  linkedOperations: z.array(runtimeLinkedOperation).max(4096).default([]), network: egressState.nullable(),
  restoredFrom: restoredAuthorityImport.optional() });
export const runtimeRegistry = z.discriminatedUnion("version", [registry,
  registry.extend({ version: z.literal(3), attempts: z.array(checkoutRuntimeAttempt).max(4096) }),
  registry.extend({ version: z.literal(4), attempts: z.array(runtimeAttempt).max(4096) }),
]).refine(runtimeRegistryMembersMatch).refine(value=>importedFloorsMatch(value) && (!value.restoredFrom ||
  value.restoredFrom.installationId===value.installationId && value.restoredFrom.targetRuntimePolicyDigest===value.policyDigest));
export function runtimeAttemptSettled(attempt: RuntimeAttempt) {
  return ["completed", "retired", "cancelled"].includes(attempt.phase.kind) || (attempt.phase.kind === "uncertain" &&
    (attempt.phase.termination !== null || attempt.toolKind === "qualify_candidate" && attempt.version === 5 && attempt.phase.settlement !== null));
}

export function runtimeRegistryMembersMatch(saved: { jobs: z.infer<typeof runtimeAuthority>[]; attempts: RuntimeAttempt[]; linkedOperations: z.infer<typeof runtimeLinkedOperation>[] }) {
  if (new Set(saved.jobs.map(job => job.jobId)).size !== saved.jobs.length ||
      new Set(saved.attempts.map(attempt => attempt.attemptId)).size !== saved.attempts.length ||
      new Set(saved.attempts.map(attempt => attempt.operationId)).size !== saved.attempts.length ||
      saved.attempts.some(attempt => attempt.containerName !== `crew-attempt-${attempt.attemptId}` || !saved.jobs.some(job => job.jobId === attempt.jobId && job.generation >= attempt.generation))) return false;
  if (new Set(saved.linkedOperations.map(link => link.operationId)).size !== saved.linkedOperations.length ||
      new Set(saved.linkedOperations.map(link => link.commandId)).size !== saved.linkedOperations.length ||
      new Set(saved.linkedOperations.map(link => link.newOperationId)).size !== saved.linkedOperations.length ||
      new Set(saved.linkedOperations.map(link => link.newAttemptId)).size !== saved.linkedOperations.length) return false;
  for (const link of saved.linkedOperations) {
    const original = saved.attempts.find(attempt => attempt.operationId === link.operationId);
    const successor = saved.attempts.find(attempt => attempt.operationId === link.newOperationId || attempt.attemptId === link.newAttemptId);
    if (!original || original.jobId !== link.jobId || original.generation !== link.generation || original.attemptId !== link.attemptId ||
        original.inputDigest !== link.inputDigest || original.phase.kind !== "uncertain" || !original.phase.termination ||
        canonicalDigest(original.phase.termination) !== link.terminationDigest || link.operationId === link.newOperationId || link.attemptId === link.newAttemptId ||
        (successor && (successor.jobId !== link.jobId || successor.operationId !== link.newOperationId || successor.attemptId !== link.newAttemptId ||
          successor.inputDigest !== link.inputDigest || successor.generation <= link.generation))) return false;
  }
  return true;
}
