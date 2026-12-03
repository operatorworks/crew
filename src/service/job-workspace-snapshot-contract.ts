import { z } from "zod";
import { runtimeScope } from "./job-runtime-state.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const workspaceSnapshotRequest = runtimeScope.extend({ captureId: z.uuid() });
export const workspaceSnapshotReceipt = workspaceSnapshotRequest.extend({ version: z.literal(1), installationId: z.uuid(),
  allocatorPolicyDigest: digest, leaseDigest: digest, treeDigest: digest, entries: integer.max(32768), bytes: integer, capturedAt: z.iso.datetime() });
export const runtimeWorkspaceSnapshotReceipt = workspaceSnapshotReceipt.extend({ runtimePolicyDigest: digest });
