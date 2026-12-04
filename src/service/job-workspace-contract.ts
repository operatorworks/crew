import { z } from "zod";

const uuid = z.uuid();
export const workspaceLease = z.strictObject({ jobId: uuid, projectId: z.int().min(1000000).max(2147483647), phase: z.literal("ready"),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.int().min(1048576).max(5 * 1024 ** 3), inodes: z.int().min(8).max(1000000),
  poolUuid: uuid, device: z.string().regex(/^[1-9][0-9]{0,19}$/), root: z.string().startsWith("/") });
export const brokerWorkspaceLease = workspaceLease.extend({ rootInode: z.string().regex(/^[1-9][0-9]{0,19}$/),
  credentialUid: z.int().min(1000).max(60000), credentialGid: z.int().min(1000).max(60000) });
export type WorkspaceLease = z.infer<typeof workspaceLease>;
