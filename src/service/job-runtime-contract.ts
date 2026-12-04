import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { containerCompletion, containerExitEvidence, effectScope, operationResult } from "./job-operation-contract.ts";
import { codingToolRequest, codingToolKind } from "./job-tools.ts";
import { egressState } from "./job-egress-contract.ts";
import { commandProgressFrame } from "./job-tool-progress-protocol.ts";
import { physicalStartTarget, physicalStartReceipt } from "./job-physical-start-contract.ts";
import { runtimeCheckoutDispatch, runtimeCheckoutOutcome, runtimeCheckoutImport } from "./job-runtime-checkout-contract.ts";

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
export const runtimeTermination = containerExitEvidence.omit({ finishedAt: true, exitCode: true }).extend({ terminatedAt: z.iso.datetime() });
export const runtimeRetiredPhase = z.strictObject({ kind: z.literal("retired"), resultDigest: digest, exit: containerExitEvidence });
const activePhases = [
  z.strictObject({ kind: z.literal("intent") }),
  z.strictObject({ kind: z.literal("prepared"), containerId }),
  z.strictObject({ kind: z.literal("starting"), containerId, deadline: z.iso.datetime() }),
  z.strictObject({ kind: z.literal("running"), containerId, deadline: z.iso.datetime() }),
  z.strictObject({ kind: z.literal("uncertain"), containerId: containerId.nullable(), reason: z.enum(["start_unproven", "handle_unproven", "result_unproven", "termination_unproven"]), termination: runtimeTermination.nullable() }),
  z.strictObject({ kind: z.literal("cancelled") }),
 ] as const;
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
export const runtimeAttempt = z.union([runtimeWorkspaceAttempt, runtimeCheckoutAttempt]);
export const runtimeRetirement = z.union([runtimeWorkspaceAttempt.extend({ phase: runtimeRetiredPhase }), runtimeCheckoutAttempt.safeExtend({ phase: checkoutRetired })]);
export type RuntimeAttempt = z.infer<typeof runtimeAttempt>;
export type RuntimeWorkspaceAttempt = z.infer<typeof runtimeWorkspaceAttempt>;
export type RuntimeCheckoutAttempt = z.infer<typeof runtimeCheckoutAttempt>;
export const runtimeAuthority = effectScope.extend({ adoptionId: uuid, phase: z.enum(["active", "quiescing", "quiesced"]) });
const registry = z.strictObject({ version: z.literal(2), installationId: uuid, policyDigest: digest,
  jobs: z.array(runtimeAuthority).max(1024), attempts: z.array(runtimeWorkspaceAttempt).max(4096),
  linkedOperations: z.array(runtimeLinkedOperation).max(4096).default([]), network: egressState.nullable() });
export const runtimeRegistry = z.discriminatedUnion("version", [registry, registry.extend({ version: z.literal(3), attempts: z.array(runtimeAttempt).max(4096) })]);
