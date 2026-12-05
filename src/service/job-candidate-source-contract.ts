import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { checkoutInstallationReceipt } from "./job-checkout-contract.ts";
import { commitParentEvidence } from "./job-commit-contract.ts";
import { brokerCommittedSourceRead } from "./job-broker-artifact-contract.ts";
import { checkoutSourceRequest, checkoutSourceSelection } from "./job-checkout-source-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const candidateSourceRequest = checkoutSourceRequest.omit({ fetchOperationId: true });
const candidateSourceBase = z.strictObject({ installation: checkoutInstallationReceipt,
  completionDigest: digest, retirementDigest: digest, source: checkoutSourceSelection });
function installationMatches(value: z.infer<typeof candidateSourceBase>) {
  const { source, installation: { plan } } = value, facts = source.read.completion.evidence.worker.facts;
  return plan.target.jobId === source.read.scope.jobId && plan.target.generation <= source.read.scope.generation &&
    plan.bindingRevision === source.bindingRevision && value.installation.installationId === source.read.expectedIdentity.installationId &&
    canonicalDigest(plan.imported.source) === canonicalDigest(facts.sourceTree) && canonicalDigest(plan.imported.bundle) === canonicalDigest(facts.bundle);
}
const original = candidateSourceBase.extend({ version: z.literal(1) }).refine(installationMatches);
const committed = candidateSourceBase.extend({ version: z.literal(2), basis: z.strictObject({ parent: commitParentEvidence, read: brokerCommittedSourceRead }) })
  .refine(value => {
    const { parent, read } = value.basis;
    return installationMatches(value) && parent.kind === "commit" && canonicalDigest(parent.producer) === canonicalDigest(read.completion.target) &&
      parent.completionDigest === canonicalDigest(read.completion) && canonicalDigest(parent.commit) === canonicalDigest(read.completion.evidence.worker.facts.commit) &&
      read.candidate.bindingRevision === value.source.bindingRevision && canonicalDigest(read.scope) === canonicalDigest(value.source.read.scope) &&
      canonicalDigest(read.expectedIdentity) === canonicalDigest(value.source.read.expectedIdentity);
  });
export const candidateSourceSelection = z.discriminatedUnion("version", [original,committed]);

export function candidateSourceManifestReceipt(source: z.infer<typeof candidateSourceSelection>) {
  return source.version === 1 ? source.source.read.completion.evidence.worker.facts.sourceTree :
    source.basis.read.completion.evidence.worker.facts.sourceTree;
}
