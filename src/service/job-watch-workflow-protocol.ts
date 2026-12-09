import { z } from "zod";
import { codingJobKey,jobWakeRevision } from "./job-workflow-protocol.ts";

export const jobWatchQueue="coding-pr-watches";
export const jobWatchWakeSignal="codingWatchWake";
const jobWatchKey=codingJobKey.extend({watchId:z.uuid()});
export const jobWatchInput=jobWatchKey.extend({wakeRevision:jobWakeRevision.default(0)});
export const jobWatchTickResult=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("waiting"),revision:jobWakeRevision,delayMs:z.int().min(250).max(3600000)}),
  z.strictObject({kind:z.literal("terminal"),revision:jobWakeRevision}),
]);
export type JobWatchTickResult=z.infer<typeof jobWatchTickResult>;
export type JobWatchActivities={runWatchTick(key:z.infer<typeof jobWatchKey>):Promise<JobWatchTickResult>};
export const jobWatchWorkflowId=(watchId:string)=>"coding-watch:"+jobWatchKey.shape.watchId.parse(watchId);
