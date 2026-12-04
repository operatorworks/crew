import { z } from "zod";

export const brokerResourcePolicy = Object.freeze({ version: 1, profile: "publication_v1", memoryBytes: 536870912,
  quotaMetadataGuard: "fileattr_v1", swapBytes: 0, oomGroup: true, oomScoreAdj: 0, pids: 128, cpuMicros: 100000, cpuPeriodMicros: 100000 });
export const brokerLaunchReceipt = z.strictObject({ kind: z.literal("broker_ready"), resourceProfile: z.literal("publication_v1"), quotaGuard: z.literal("fileattr_v1"),
  attemptId: z.uuid().overwrite(value => value.toLowerCase()), nonce: z.string().regex(/^[a-f0-9]{64}$/),
  pid: z.int().positive().max(4194304), childPid: z.int().positive().max(4194304),
  cgroupInode: z.string().regex(/^[1-9][0-9]{0,19}$/) }).refine(value => value.pid !== value.childPid);
