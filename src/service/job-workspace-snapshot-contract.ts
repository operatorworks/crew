import { effectScope } from "./job-operation-contract.ts";
import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const workspaceSnapshotRequest = effectScope.extend({ captureId: z.uuid() });
export const workspaceSnapshotReceipt = workspaceSnapshotRequest.extend({ version: z.literal(1), installationId: z.uuid(),
  allocatorPolicyDigest: digest, leaseDigest: digest, treeDigest: digest, entries: integer.max(32768), bytes: integer, capturedAt: z.iso.datetime() });
export const runtimeWorkspaceSnapshotReceipt = workspaceSnapshotReceipt.extend({ runtimePolicyDigest: digest });
