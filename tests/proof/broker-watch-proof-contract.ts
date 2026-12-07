import { z } from "zod";
import { brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";

export const watchProofJobCount=5;
export const watchProofReadCount=28;
export const watchProofCleanupCount=watchProofReadCount+1;
export const watchProofFault=z.strictObject({target:brokerWatchTarget,phase:z.enum(["reserved","launching_no_fork","launching_ready","gated_unclaimed"])});
export const watchProofEndpoint=z.strictObject({endpoint:z.url(),token:z.string().min(1)});
export const watchRootCommand=z.discriminatedUnion("kind",[
  watchProofFault.extend({kind:z.literal("fault")}),
  z.strictObject({kind:z.literal("initialize"),databaseUrl:z.url(),installationId:z.uuid(),instanceId:z.uuid()}),
  z.strictObject({kind:z.enum(["dispatch","status","retire","overflow","cancel"]),target:brokerWatchTarget}),
  z.strictObject({kind:z.literal("inventory")}),
  z.strictObject({kind:z.literal("restart")}),
  z.strictObject({kind:z.literal("snapshot")}),
  z.strictObject({kind:z.literal("shutdown")}),
]);
export const watchRootResponse=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("waiting")}),
  z.strictObject({kind:z.literal("command"),id:z.uuid(),command:watchRootCommand}),
  z.strictObject({kind:z.enum(["done","failed"]),message:z.string()}),
]);
