import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerCompletedPhase, brokerRegistryIdentity, brokerTarget, brokerWorkspaceScope, type BrokerAttempt } from "./job-broker-contract.ts";
import { effectCompletion } from "./job-effect-contract.ts";
import { gitObjectId } from "./job-git-objects.ts";

export const brokerArtifactRead = z.strictObject({ version: z.literal(1), expectedIdentity: brokerRegistryIdentity,
  scope: brokerWorkspaceScope, completion: effectCompletion, artifact: z.enum(["bundle", "source"]) }).refine(value => {
  const { target, evidence, result } = value.completion;
  if (target.backend !== "broker" || evidence.backend !== "broker" || result.isError || target.jobId !== value.scope.jobId || target.generation > value.scope.generation) return false;
  const facts = evidence.worker?.facts;
  return facts?.kind === "fetch" && !!facts.sourceTree && facts.bundle.bundleId === target.operationId && facts.sourceTree.sourceId === target.operationId &&
    evidence.start.installationId === value.expectedIdentity.installationId && evidence.start.instanceId === value.expectedIdentity.instanceId;
});
export const brokerArtifactDescriptor = z.strictObject({ version: z.literal(1), kind: z.enum(["bundle", "source"]), jobId: z.uuid(), operationId: z.uuid(),
  commit: gitObjectId, bytes: z.int().positive().max(5 * 1024 ** 3), digest: z.string().regex(/^[a-f0-9]{64}$/) });

export function brokerArtifactSelection(read: z.infer<typeof brokerArtifactRead>) {
  const facts = read.completion.evidence.backend === "broker" ? read.completion.evidence.worker?.facts : undefined;
  if (facts?.kind !== "fetch" || !facts.sourceTree) throw new Error("broker_artifact_unproven");
  return brokerArtifactDescriptor.parse({ version: 1, kind: read.artifact, jobId: read.scope.jobId, operationId: read.completion.target.operationId, commit: facts.commit,
    bytes: read.artifact === "bundle" ? facts.bundle.bytes : facts.sourceTree.metadataBytes,
    digest: read.artifact === "bundle" ? facts.bundle.digest : facts.sourceTree.manifestDigest });
}

/** A receipt supplied by a worker is read authority only when the retained
 * Root completion (including after ACK) proves those exact bytes and facts. */
export function brokerArtifactMatchesAttempt(read: z.infer<typeof brokerArtifactRead>, attempt: BrokerAttempt) {
  const { evidence, target, result } = read.completion;
  if (evidence.backend !== "broker" || attempt.prepared.kind !== "fetch_repository" || attempt.prepared.recipe.kind !== "fetch" ||
      canonicalDigest(brokerTarget.strip().parse(attempt)) !== canonicalDigest(target)) return false;
  const { backend: _, ...facts } = evidence;
  const phase = brokerCompletedPhase.parse({ ...facts, kind: "completed", result });
  return attempt.phase.kind === "completed" ? canonicalDigest(attempt.phase) === canonicalDigest(phase) :
    attempt.phase.kind === "retired" && attempt.phase.evidenceDigest === canonicalDigest(phase);
}
