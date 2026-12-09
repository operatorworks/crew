import { z } from "zod";
import { brokerFetchArtifactRead } from "./job-broker-artifact-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { brokerCompletionEvidence, brokerEffectCompletion } from "./job-broker-completion-contract.ts";
import { brokerWorkerEvidence, brokerWorkerFacts } from "./job-broker-facts.ts";
import { gitSourceTreeReceipt } from "./job-git-source-tree.ts";

export const checkoutSourceRequest = physicalStartTarget.pick({ ownerId: true, jobId: true, generation: true }).extend({ fetchOperationId: z.uuid() });
const fetchFacts = brokerWorkerFacts.options[0];
const sourceFacts = fetchFacts.safeExtend({ sourceTree: gitSourceTreeReceipt, jobBranch: fetchFacts.shape.jobBranch.unwrap() });
const sourceRead = brokerFetchArtifactRead.safeExtend({ artifact: z.literal("bundle"), completion: brokerEffectCompletion.safeExtend({
  evidence: brokerCompletionEvidence.safeExtend({ worker: brokerWorkerEvidence.safeExtend({ facts: sourceFacts }) }),
}) });
export const checkoutSourceSelection = z.strictObject({ version: z.literal(1), bindingRevision: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  authorizationDigest: z.string().regex(/^[a-f0-9]{64}$/), retirementDigest: z.string().regex(/^[a-f0-9]{64}$/), read: sourceRead })
  .refine(value => {
    const { read } = value, facts = read.completion.evidence.worker.facts;
    return facts.ref === `refs/crew/fetch/${read.completion.target.operationId}` && facts.jobBranch.ref === `refs/heads/codex/crew-${read.scope.jobId}`;
  });
