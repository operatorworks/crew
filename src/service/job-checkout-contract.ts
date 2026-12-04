import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { gitBundleReceipt } from "./job-git-bundle-contract.ts";
import { gitSourceTreeReceipt } from "./job-git-source-tree.ts";

export const checkoutImport = z.strictObject({ version: z.literal(1), operationId: z.uuid(), bundle: gitBundleReceipt, source: gitSourceTreeReceipt })
  .refine(value => value.bundle.bundleId === value.source.sourceId && canonicalDigest(value.bundle.commit) === canonicalDigest(value.source.commit));
export const checkoutImportReceipt = checkoutImport.extend({ treeDigest: gitSourceTreeReceipt.shape.treeDigest, entries: gitSourceTreeReceipt.shape.entries,
  bytes: gitSourceTreeReceipt.shape.bytes }).refine(value => value.treeDigest === value.source.treeDigest && value.entries === value.source.entries && value.bytes === value.source.bytes);
