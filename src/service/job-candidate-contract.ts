import { effectScope } from "./job-operation-contract.ts";
import { z } from "zod";

import { candidateEntry, candidatePath } from "./job-candidate-tree.ts";
import { gitObjectFormat, gitObjectId } from "./job-git-objects.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartRequest, physicalStartTarget } from "./job-physical-start-contract.ts";
import { checkoutDirectoryIdentity } from "./job-checkout-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const uuid = z.uuid().overwrite(value => value.toLowerCase());
const paths = z.array(candidatePath).max(32768).refine(value => new Set(value).size === value.length);
export const candidateTarget = effectScope.extend({ candidateId: uuid, operationId: uuid, attemptId: uuid });
export const candidateCaptureRequest = candidateTarget.extend({
  bindingRevision: integer.positive(), parentTreeDigest: digest, parentGitTree: gitObjectId,
  format: gitObjectFormat, tracked: paths, newPaths: paths })
  .refine(value => value.parentGitTree.format === value.format && Buffer.byteLength(JSON.stringify(value)) <= 16 * 1024 * 1024);
export const candidateStoragePolicy = z.strictObject({ version: z.literal(1), maxBytes: z.int().min(1048576).max(5 * 1024 ** 3),
  maxCandidates: z.int().min(1).max(256), reserveBytes: z.int().min(64 * 1024 ** 2).max(1024 ** 4) });
export const candidateManifest = z.strictObject({ version: z.literal(1), request: candidateCaptureRequest, requestDigest: digest,
  installationId: uuid, policyDigest: digest, leaseDigest: digest, selectionDigest: digest,
  entries: z.array(candidateEntry).max(32768), treeDigest: digest, gitTree: gitObjectId,
  bytes: integer, capturedAt: z.iso.datetime() });
export const candidateReceipt = effectScope.extend({ version: z.literal(1), candidateId: uuid, operationId: uuid, attemptId: uuid,
  bindingRevision: integer.positive(), installationId: uuid, policyDigest: digest, leaseDigest: digest,
  requestDigest: digest, selectionDigest: digest, manifestDigest: digest, treeDigest: digest, gitTree: gitObjectId,
  entries: integer.max(32768), bytes: integer, capturedAt: z.iso.datetime() });
export const candidateInspection = candidateTarget.extend({ requestDigest: digest });
export const candidateCopyAuthority = physicalStartTarget.extend({ backend: z.literal("allocator"), instanceId: uuid, workspace: checkoutDirectoryIdentity });
export const authorizedCandidateCapture = z.strictObject({ version: z.literal(2), authority: candidateCopyAuthority, request: candidateCaptureRequest })
  .refine(value => canonicalDigest(candidateTarget.omit({ candidateId: true }).strip().parse(value.request)) ===
    canonicalDigest(candidateTarget.omit({ candidateId: true }).strip().parse(value.authority)));
export const candidatePhysicalStartRequest = physicalStartRequest.extend({ backend: z.literal("allocator"), workspace: checkoutDirectoryIdentity,
  capture: candidateCaptureRequest });

export function candidateReceiptFromManifest(manifest: z.infer<typeof candidateManifest>) {
  const { jobId, generation, candidateId, operationId, attemptId, bindingRevision } = manifest.request;
  return candidateReceipt.parse({ jobId, generation, candidateId, operationId, attemptId, bindingRevision,
    version: 1, installationId: manifest.installationId, policyDigest: manifest.policyDigest, leaseDigest: manifest.leaseDigest,
    requestDigest: manifest.requestDigest, selectionDigest: manifest.selectionDigest, manifestDigest: canonicalDigest(manifest),
    treeDigest: manifest.treeDigest, gitTree: manifest.gitTree, entries: manifest.entries.length, bytes: manifest.bytes, capturedAt: manifest.capturedAt });
}
