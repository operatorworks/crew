import { condition, continueAsNew, defineSignal, isCancellation, proxyActivities, setHandler, sleep, workflowInfo } from "@temporalio/workflow";
import { historyRequiresRollover } from "./limits.ts";
import { codingJobInput, codingJobQueue, codingJobWakeSignal, jobTickResult, jobWakeRevision,
  type CodingJobActivities } from "./job-workflow-protocol.ts";

const wake = defineSignal<[unknown]>(codingJobWakeSignal);

/** SQL owns admission, execution claims, and history. Temporal retains only
 * identity and a wake watermark; retries always reconcile the durable claim. */
export async function codingJob(input: unknown): Promise<void> {
  const { ownerId, jobId, wakeRevision } = codingJobInput.parse(input);
  let observed = wakeRevision;
  setHandler(wake, value => {
    const revision = jobWakeRevision.safeParse(value);
    if (revision.success) observed = Math.max(observed, revision.data);
  });
  const { runJobTick } = proxyActivities<CodingJobActivities>({
    taskQueue: codingJobQueue, heartbeatTimeout: "15 seconds", startToCloseTimeout: "12 minutes",
    retry: { maximumAttempts: 3 }, cancellationType: "WAIT_CANCELLATION_COMPLETED",
  });
  for (let ticks = 0; ; ticks++) {
    try {
      const result = jobTickResult.parse(await runJobTick({ ownerId, jobId }));
      if (result.kind === "terminal") return;
      if (result.kind === "waiting") await condition(() => observed > result.revision, result.delayMs);
    } catch (error) {
      if (isCancellation(error)) throw error;
      // A finite activity retry budget must not orphan an already-acknowledged
      // SQL wake. The same identity retries its durable claim after backoff.
      await sleep("10 seconds");
    }
    if (ticks >= 31 || historyRequiresRollover(workflowInfo())) {
      await continueAsNew<typeof codingJob>({ ownerId, jobId, wakeRevision: observed });
    }
  }
}
