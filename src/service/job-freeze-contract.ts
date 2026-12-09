import { z } from "zod";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { candidateCaptureRequest, candidateTarget, authorizedCandidateCapture } from "./job-candidate-contract.ts";
import { candidateSourceSelection, candidateSourceManifestReceipt } from "./job-candidate-source-contract.ts";
import { gitSourceTree, gitSourceTreeReceiptFor } from "./job-git-source-tree.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";

export const freezeSourceInput = z.strictObject({ source: candidateSourceSelection, manifest: gitSourceTree });
export const freezeOperationPreparation = z.strictObject({ version: z.literal(1), backend: z.literal("allocator"), kind: z.literal("freeze_candidate"),
  descriptorDigest: z.string().regex(/^[a-f0-9]{64}$/), source: candidateSourceSelection, manifest: gitSourceTree, capture: candidateCaptureRequest })
  .refine(value => {
    const { source, manifest, capture } = value, read = source.source.read, expected = candidateSourceManifestReceipt(source);
    return canonicalDigest(gitSourceTreeReceiptFor({ sourceId: expected.sourceId, source: manifest })) === canonicalDigest(expected) &&
      capture.jobId === read.scope.jobId && capture.generation === read.scope.generation && capture.bindingRevision === source.source.bindingRevision &&
      capture.parentTreeDigest === manifest.treeDigest && canonicalDigest(capture.parentGitTree) === canonicalDigest(manifest.gitTree) &&
      capture.format === manifest.commit.format && canonicalDigest(capture.tracked) === canonicalDigest(manifest.entries.map(entry => entry.path));
  });
export const freezeOperationDispatch = physicalStartTarget.extend({ backend: z.literal("allocator"), request: publicationToolRequests.freeze_candidate,
  prepared: freezeOperationPreparation }).refine(value => value.inputDigest === canonicalDigest(value.request) &&
    value.preparedDigest === canonicalDigest(value.prepared) && canonicalDigest(value.request.newPaths) === canonicalDigest(value.prepared.capture.newPaths) &&
    canonicalDigest(candidateTarget.omit({ candidateId: true }).strip().parse(value)) ===
      canonicalDigest(candidateTarget.omit({ candidateId: true }).strip().parse(value.prepared.capture)));

export function freezePhysicalCapture(value: z.infer<typeof freezeOperationDispatch>) {
  return authorizedCandidateCapture.parse({ version: 2, request: value.prepared.capture, authority: { ...physicalStartTarget.strip().parse(value),
    instanceId: value.prepared.source.source.read.expectedIdentity.instanceId, workspace: value.prepared.source.installation.workspaceIdentity } });
}
