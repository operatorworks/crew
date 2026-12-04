import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartTarget, physicalStartReceipt } from "./job-physical-start-contract.ts";
import { checkoutSourceSelection } from "./job-checkout-source-contract.ts";
import { checkoutImport, checkoutImportReceipt, checkoutStageReceipt, checkoutInstallationReceipt, checkoutDirectoryIdentity } from "./job-checkout-contract.ts";
import { workspaceLease } from "./job-workspace-contract.ts";
import { containerExitEvidence } from "./job-operation-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const runtimeCheckoutRequest = z.strictObject({ kind: z.literal("checkout_repository"), fetchOperationId: z.uuid().overwrite(value => value.toLowerCase()) });
export const checkoutOperationPreparation = z.strictObject({ version: z.literal(1), backend: z.literal("runtime"), kind: z.literal("checkout_repository"),
  descriptorDigest: digest, source: checkoutSourceSelection });
export const runtimeCheckoutDispatch = physicalStartTarget.extend({ backend: z.literal("runtime"), request: runtimeCheckoutRequest, prepared: checkoutOperationPreparation })
  .refine(value => {
    const read = value.prepared.source.read;
    return value.inputDigest === canonicalDigest(value.request) && value.preparedDigest === canonicalDigest(value.prepared) &&
      value.request.fetchOperationId === read.completion.target.operationId && value.ownerId === read.completion.target.ownerId &&
      value.jobId === read.scope.jobId && value.generation === read.scope.generation;
  });
export function runtimeCheckoutImport(value: z.infer<typeof runtimeCheckoutDispatch>) {
  const facts = value.prepared.source.read.completion.evidence.worker.facts;
  return checkoutImport.parse({ version: 1, operationId: value.operationId, bundle: facts.bundle, source: facts.sourceTree });
}
export const runtimeCheckoutOutcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("installed"), installation: checkoutInstallationReceipt }),
  z.strictObject({ kind: z.literal("import_refused"), stage: checkoutStageReceipt }),
  z.strictObject({ kind: z.literal("workspace_not_empty"), stage: checkoutStageReceipt, imported: checkoutImportReceipt }),
]);

const journalIdentity = physicalStartTarget.extend({ backend: z.literal("runtime") });
export const checkoutStageJournal = z.strictObject({ version: z.literal(1), target: journalIdentity, lease: workspaceLease, stage: checkoutStageReceipt, request: checkoutImport })
  .refine(value => value.target.jobId === value.lease.jobId && canonicalDigest(value.lease) === value.stage.leaseDigest &&
    value.target.jobId === value.stage.jobId && value.target.operationId === value.stage.operationId && value.target.attemptId === value.stage.attemptId && value.request.operationId === value.target.operationId);
export const checkoutStartJournal = z.strictObject({ version: z.literal(1), target: journalIdentity, containerId: digest, start: physicalStartReceipt })
  .refine(value => canonicalDigest(journalIdentity.strip().parse(value.start)) === canonicalDigest(value.target));
export const checkoutInputJournal = z.strictObject({ version: z.literal(1), target: journalIdentity, directory: checkoutDirectoryIdentity });
export const checkoutImportJournal = z.strictObject({ version: z.literal(1), target: journalIdentity, exit: containerExitEvidence, imported: checkoutImportReceipt })
  .refine(value => value.exit.exitCode === 0 && value.imported.operationId === value.target.operationId);
export const checkoutOutcomeJournal = z.strictObject({ version: z.literal(1), target: journalIdentity, exit: containerExitEvidence, outcome: runtimeCheckoutOutcome })
  .refine(value => {
    const outcome = value.outcome;
    return outcome.kind === "installed" ? canonicalDigest(outcome.installation.plan.target) === canonicalDigest(value.target) :
      outcome.stage.jobId === value.target.jobId && outcome.stage.operationId === value.target.operationId && outcome.stage.attemptId === value.target.attemptId;
  });
export const checkoutInputName = (attemptId: string) => ".crew-checkout-input-" + z.uuid().parse(attemptId);
