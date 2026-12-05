import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerCompletedPhase, brokerRegistryIdentity, brokerTarget, brokerWorkspaceScope, type BrokerAttempt } from "./job-broker-contract.ts";
import { brokerEffectCompletion, brokerCompletionEvidence } from "./job-broker-completion-contract.ts";
import { brokerWorkerEvidence, brokerWorkerFacts } from "./job-broker-facts.ts";
import { gitSourceTreeReceipt } from "./job-git-source-tree.ts";
import { candidateReceipt } from "./job-candidate-contract.ts";
import { gitObjectId } from "./job-git-objects.ts";

const artifactRead = z.strictObject({ expectedIdentity: brokerRegistryIdentity,
  scope: brokerWorkspaceScope, completion: brokerEffectCompletion, artifact: z.enum(["bundle", "source", "configuration"]) });
export const brokerFetchArtifactRead = artifactRead.extend({ version: z.literal(1) }).refine(value => {
  const { target, evidence, result } = value.completion;
  if (result.isError || target.jobId !== value.scope.jobId || target.generation > value.scope.generation) return false;
  const facts = evidence.worker?.facts;
  return facts?.kind === "fetch" && !!facts.sourceTree && facts.bundle.bundleId === target.operationId && facts.sourceTree.sourceId === target.operationId &&
    (value.artifact !== "configuration" || !!facts.configuration) &&
    evidence.start.installationId === value.expectedIdentity.installationId && evidence.start.instanceId === value.expectedIdentity.instanceId;
});
const committedFacts = brokerWorkerFacts.options[1].safeExtend({ commitId: z.uuid(), sourceTree: gitSourceTreeReceipt });
const brokerCommittedArtifactRead = artifactRead.extend({ version: z.literal(2), artifact: z.enum(["source","configuration"]), candidate: candidateReceipt,
  completion: brokerEffectCompletion.safeExtend({ evidence: brokerCompletionEvidence.safeExtend({
    worker: brokerWorkerEvidence.safeExtend({ facts: committedFacts }),
  }) }),
}).refine(value => {
  const { target, evidence, result } = value.completion, facts = evidence.worker?.facts;
  return !result.isError && target.jobId === value.scope.jobId && target.generation <= value.scope.generation &&
    facts?.kind === "commit" && facts.commitId === target.operationId && facts.sourceTree?.sourceId === target.operationId &&
    evidence.start.installationId === value.expectedIdentity.installationId && evidence.start.instanceId === value.expectedIdentity.instanceId &&
    value.candidate.jobId === target.jobId && value.candidate.generation <= target.generation && facts.manifestDigest === value.candidate.manifestDigest &&
    canonicalDigest(facts.tree) === canonicalDigest(value.candidate.gitTree) && canonicalDigest(facts.sourceTree.commit) === canonicalDigest(facts.commit) &&
    canonicalDigest(facts.sourceTree.gitTree) === canonicalDigest(facts.tree) && facts.sourceTree.treeDigest === value.candidate.treeDigest &&
    facts.sourceTree.entries === value.candidate.entries && facts.sourceTree.bytes === value.candidate.bytes &&
    (value.artifact !== "configuration" || !!facts.configuration);
});
export const brokerCommittedSourceRead = brokerCommittedArtifactRead.safeExtend({artifact:z.literal("source")});
export const brokerArtifactRead = z.discriminatedUnion("version", [brokerFetchArtifactRead,brokerCommittedArtifactRead]);
export const brokerArtifactDescriptor = z.strictObject({ version: z.literal(1), kind: z.enum(["bundle", "source", "configuration"]), jobId: z.uuid(), operationId: z.uuid(),
  commit: gitObjectId, bytes: z.int().positive().max(5 * 1024 ** 3), digest: z.string().regex(/^[a-f0-9]{64}$/) });

export function brokerArtifactSelection(read: z.infer<typeof brokerArtifactRead>) {
  const facts = read.completion.evidence.worker?.facts;
  if (!facts || facts.kind !== "fetch" && facts.kind !== "commit" || !facts.sourceTree) throw new Error("broker_artifact_unproven");
  if (read.artifact === "configuration") {
    if (!facts.configuration) throw new Error("broker_artifact_unproven");
    return brokerArtifactDescriptor.parse({version:1,kind:read.artifact,jobId:read.scope.jobId,operationId:read.completion.target.operationId,
      commit:facts.commit,bytes:facts.configuration.metadataBytes,digest:facts.configuration.digest});
  }
  return brokerArtifactDescriptor.parse({ version: 1, kind: read.artifact, jobId: read.scope.jobId, operationId: read.completion.target.operationId, commit: facts.commit,
    bytes: read.artifact === "bundle" && facts.kind === "fetch" ? facts.bundle.bytes : facts.sourceTree.metadataBytes,
    digest: read.artifact === "bundle" && facts.kind === "fetch" ? facts.bundle.digest : facts.sourceTree.manifestDigest });
}

/** A receipt supplied by a worker is read authority only when the retained
 * Root completion (including after ACK) proves those exact bytes and facts. */
export function brokerArtifactMatchesAttempt(read: z.infer<typeof brokerArtifactRead>, attempt: BrokerAttempt) {
  const { evidence, target, result } = read.completion;
  if (canonicalDigest(brokerTarget.strip().parse(attempt)) !== canonicalDigest(target)) return false;
  if (read.version === 1) {
    if (attempt.prepared.kind !== "fetch_repository" || attempt.prepared.recipe.kind !== "fetch") return false;
  } else if (attempt.prepared.version !== 2 || canonicalDigest(attempt.prepared.qualification.candidate) !== canonicalDigest(read.candidate)) return false;
  const { backend: _, ...facts } = evidence;
  const phase = brokerCompletedPhase.parse({ ...facts, kind: "completed", result });
  return attempt.phase.kind === "completed" ? canonicalDigest(attempt.phase) === canonicalDigest(phase) :
    attempt.phase.kind === "retired" && attempt.phase.evidenceDigest === canonicalDigest(phase);
}
