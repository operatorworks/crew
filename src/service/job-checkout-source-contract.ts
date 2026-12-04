import { z } from "zod";
import { brokerArtifactRead } from "./job-broker-artifact-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";

export const checkoutSourceRequest = physicalStartTarget.pick({ ownerId: true, jobId: true, generation: true }).extend({ fetchOperationId: z.uuid() });
export const checkoutSourceSelection = z.strictObject({ version: z.literal(1), bindingRevision: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  authorizationDigest: z.string().regex(/^[a-f0-9]{64}$/), retirementDigest: z.string().regex(/^[a-f0-9]{64}$/), read: brokerArtifactRead })
  .refine(value => {
    const { read } = value, facts = read.completion.evidence.worker?.facts;
    return read.artifact === "bundle" && facts?.kind === "fetch" && !!facts.jobBranch &&
      facts.ref === `refs/crew/fetch/${read.completion.target.operationId}` && facts.jobBranch.ref === `refs/heads/codex/crew-${read.scope.jobId}`;
  });
