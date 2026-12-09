import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { gitBundleReceipt } from "./job-git-bundle-contract.ts";
import { gitSourceTreeReceipt } from "./job-git-source-tree.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";

export const checkoutImport = z.strictObject({ version: z.literal(1), operationId: z.uuid(), bundle: gitBundleReceipt, source: gitSourceTreeReceipt })
  .refine(value => value.bundle.bundleId === value.source.sourceId && canonicalDigest(value.bundle.commit) === canonicalDigest(value.source.commit));
export const checkoutImportReceipt = checkoutImport.extend({ treeDigest: gitSourceTreeReceipt.shape.treeDigest, entries: gitSourceTreeReceipt.shape.entries,
  bytes: gitSourceTreeReceipt.shape.bytes }).refine(value => value.treeDigest === value.source.treeDigest && value.entries === value.source.entries && value.bytes === value.source.bytes);
export const checkoutWorkerResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("imported"), receipt: checkoutImportReceipt }),
  z.strictObject({ kind: z.literal("refused"), code: z.literal("checkout_import_unproven") }),
]);

const inode = z.string().regex(/^[1-9][0-9]{0,19}$/), digest = z.string().regex(/^[a-f0-9]{64}$/);
export const checkoutDirectoryIdentity = z.strictObject({ inode, birthtimeNs: inode });
export const checkoutStageReceipt = z.strictObject({ version: z.literal(1), jobId: z.uuid(), operationId: z.uuid(), attemptId: z.uuid(),
  leaseDigest: digest, device: inode, root: checkoutDirectoryIdentity, workspace: checkoutDirectoryIdentity, staged: checkoutDirectoryIdentity })
  .refine(value => new Set([value.root.inode, value.workspace.inode, value.staged.inode]).size === 3);
export const checkoutInstallation = z.strictObject({ version: z.literal(1), target: physicalStartTarget.extend({ backend: z.literal("runtime") }),
  adoptionId: z.uuid(), bindingRevision: z.int().positive().max(Number.MAX_SAFE_INTEGER), imported: checkoutImportReceipt, stage: checkoutStageReceipt })
  .refine(value => value.target.jobId === value.stage.jobId && value.target.operationId === value.stage.operationId &&
    value.target.attemptId === value.stage.attemptId && value.imported.operationId === value.target.operationId);
export const checkoutInstallationReceipt = z.strictObject({ version: z.literal(1), installationId: z.uuid(), runtimePolicyDigest: digest,
  plan: checkoutInstallation, workspaceIdentity: checkoutDirectoryIdentity }).refine(value => canonicalDigest(value.workspaceIdentity) === canonicalDigest(value.plan.stage.staged));
export const checkoutStageName = (attemptId: string) => ".crew-checkout-" + z.uuid().parse(attemptId);
