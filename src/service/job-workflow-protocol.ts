import { z } from "zod";

export const codingJobQueue = "coding-jobs";
export const codingJobWakeSignal = "codingJobWake";
export const jobWakeRevision = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const codingJobKey = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid() });
export type CodingJobKey = z.infer<typeof codingJobKey>;
export const codingJobInput = codingJobKey.extend({ wakeRevision: jobWakeRevision.default(0) });
export const jobTickResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready"), revision: jobWakeRevision }),
  z.strictObject({ kind: z.literal("waiting"), revision: jobWakeRevision, delayMs: z.int().min(250).max(60_000) }),
  z.strictObject({ kind: z.literal("terminal"), revision: jobWakeRevision }),
]);
export type JobTickResult = z.infer<typeof jobTickResult>;
export type CodingJobActivities = { runJobTick(key: CodingJobKey): Promise<JobTickResult> };
export const codingJobWorkflowId = (jobId: string) => "coding-job:" + codingJobKey.shape.jobId.parse(jobId);
