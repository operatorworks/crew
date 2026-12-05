import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { checkoutInstallationReceipt } from "./job-checkout-contract.ts";
import { checkoutSourceRequest, checkoutSourceSelection } from "./job-checkout-source-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const candidateSourceRequest = checkoutSourceRequest.omit({ fetchOperationId: true });
export const candidateSourceSelection = z.strictObject({ version: z.literal(1), installation: checkoutInstallationReceipt,
  completionDigest: digest, retirementDigest: digest, source: checkoutSourceSelection }).refine(value => {
  const { source, installation: { plan } } = value, facts = source.read.completion.evidence.worker.facts;
  return plan.target.jobId === source.read.scope.jobId && plan.target.generation <= source.read.scope.generation &&
    plan.bindingRevision === source.bindingRevision && value.installation.installationId === source.read.expectedIdentity.installationId &&
    canonicalDigest(plan.imported.source) === canonicalDigest(facts.sourceTree) && canonicalDigest(plan.imported.bundle) === canonicalDigest(facts.bundle);
});
