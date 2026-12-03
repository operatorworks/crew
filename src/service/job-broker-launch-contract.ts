import { z } from "zod";

export const brokerLaunchReceipt = z.strictObject({ kind: z.literal("broker_ready"),
  attemptId: z.uuid().overwrite(value => value.toLowerCase()), nonce: z.string().regex(/^[a-f0-9]{64}$/),
  pid: z.int().positive().max(4194304), childPid: z.int().positive().max(4194304),
  cgroupInode: z.string().regex(/^[1-9][0-9]{0,19}$/) }).refine(value => value.pid !== value.childPid);
