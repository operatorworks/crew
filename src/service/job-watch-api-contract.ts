import { z } from "zod";
import { brokerWatchTarget,brokerWatchObservation } from "./job-watch-broker-contract.ts";
import { brokerScope } from "./job-broker-process-contract.ts";

export const brokerWatchStatus=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("pending"),target:brokerWatchTarget}),
  z.strictObject({kind:z.literal("settled"),target:brokerWatchTarget,observation:brokerWatchObservation}),
  z.strictObject({kind:z.literal("removed"),target:brokerWatchTarget,certificateDigest:z.string().regex(/^[a-f0-9]{64}$/)}),
]);
export const brokerWatchCoverageEntry=z.strictObject({target:brokerWatchTarget,slot:z.int().min(0).max(3),epoch:z.int().positive().max(Number.MAX_SAFE_INTEGER),
  phase:z.enum(["reserved","launching","gated","spent","completed","interrupted"]),physical:brokerScope.nullable(),removed:z.boolean(),cleanupFailed:z.boolean()});
