import { z } from "zod";

export const brokerResourcePolicy = Object.freeze({ version: 1, profile: "publication_v1", memoryBytes: 536870912,
  lifetimeSeconds: 150, gateSeconds: 30,
  parentGuard: "pdeath_pidfd_v1",
  quotaMetadataGuard: "fileattr_v1", filesystemLayout: "private_quota_v1", swapBytes: 0, oomGroup: true, oomScoreAdj: 0, pids: 128, cpuMicros: 100000, cpuPeriodMicros: 100000 });
const inode = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const brokerViewReceipt = z.strictObject({ layout: z.literal("private_quota_v1"), mode: z.enum(["mutation", "read_only"]),
  device: inode, projectId: z.int().min(1000000).max(2147483647), rootInode: inode,
  hardBytes: z.int().min(1048576).max(5 * 1024 ** 3), hardInodes: z.int().min(16).max(1000000),
  workInode: inode, homeInode: inode, tmpInode: inode, outputInode: inode });
export const brokerLaunchReceipt = z.strictObject({ kind: z.literal("broker_ready"), resourceProfile: z.literal("publication_v1"), quotaGuard: z.literal("fileattr_v1"),
  parentGuard: z.literal("pdeath_pidfd_v1"),
  attemptId: z.uuid().overwrite(value => value.toLowerCase()), nonce: z.string().regex(/^[a-f0-9]{64}$/),
  pid: z.int().positive().max(4194304), childPid: z.int().positive().max(4194304),
  deadlineFd: z.int().min(3).max(1048576), deadlineNs: inode,
  cgroupInode: inode, views: brokerViewReceipt }).refine(value => value.pid !== value.childPid);
