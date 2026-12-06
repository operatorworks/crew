import { condition,continueAsNew,defineSignal,isCancellation,proxyActivities,setHandler,sleep,workflowInfo } from "@temporalio/workflow";
import { historyRequiresRollover } from "./limits.ts";
import { jobWakeRevision } from "./job-workflow-protocol.ts";
import { jobWatchInput,jobWatchQueue,jobWatchWakeSignal,jobWatchTickResult,type JobWatchActivities } from "./job-watch-workflow-protocol.ts";

const wake=defineSignal<[unknown]>(jobWatchWakeSignal);
export async function codingWatch(input:unknown):Promise<void>{
  const {ownerId,jobId,watchId,wakeRevision}=jobWatchInput.parse(input);let observed=wakeRevision;
  setHandler(wake,value=>{const parsed=jobWakeRevision.safeParse(value);if(parsed.success)observed=Math.max(observed,parsed.data);});
  const {runWatchTick}=proxyActivities<JobWatchActivities>({taskQueue:jobWatchQueue,startToCloseTimeout:"45 seconds",retry:{maximumAttempts:3}});
  for(let ticks=0;;ticks++){
    try{
      const result=jobWatchTickResult.parse(await runWatchTick({ownerId,jobId,watchId}));
      if(result.kind==="terminal")return;
      await condition(()=>observed>result.revision,result.delayMs);
    }catch(error){if(isCancellation(error))throw error;await sleep("10 seconds");}
    if(ticks>=31 || historyRequiresRollover(workflowInfo()))await continueAsNew<typeof codingWatch>({ownerId,jobId,watchId,wakeRevision:observed});
  }
}
