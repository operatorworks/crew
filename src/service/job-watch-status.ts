import type { PoolClient } from "pg";
import { z } from "zod";
import { jobRepairOutcomeSchema,jobWatchRepairSchema,jobWatchStatusSchema } from "@birbcrew/client/contract";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { jobWatchCycle } from "./job-watch-contract.ts";
import { jobWatchReadFailure } from "./job-github-watch-contract.ts";

const rowSchema=z.strictObject({lifecycle:jobWatchStatusSchema.shape.lifecycle,lastCheckedAt:z.date().nullable(),nextCheckAt:z.date(),
  failure:jobWatchReadFailure.nullable(),ownerPending:z.boolean(),recovery:z.boolean(),mode:z.enum(["watching","budget_wait"]),
  retryAt:z.date().nullable(),coalesceAt:z.date().nullable(),budgetAt:z.date().nullable(),
  cycleState:jobWatchCycle.shape.state.nullable(),deadline:z.date().nullable(),cause:jobWatchCycle.shape.causeKind.nullable(),
  lastOutcome:jobRepairOutcomeSchema.nullable()});
const failures={github_unavailable:"unavailable",rate_limited:"rate_limited",malformed_response:"invalid_response",
  binding:"authorization_changed",read_limit:"response_too_large"} as const;

/** A read-only public projection; private registrations and feedback never leave SQL. */
export async function readJobWatchStatus(db:PoolClient,input:unknown){
  const key=codingJobKey.parse(input);
  const {rows:[raw]}=await db.query(`SELECT watch.lifecycle,watch.last_success_at AS "lastCheckedAt",watch.next_poll_at AS "nextCheckAt",
    watch.last_error AS failure,watch.owner_batch_command_id IS NOT NULL AS "ownerPending",watch.mode,
    watch.retry_due_at AS "retryAt",watch.coalesce_due_at AS "coalesceAt",watch.budget_reset_at AS "budgetAt",
    cycle.state AS "cycleState",cycle.deadline,cycle.cause_kind AS cause,previous.state AS "lastOutcome",
    (job.state->'execution'->>'kind'='recovery_required' OR EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_findings finding
      WHERE finding.watch_id=watch.watch_id AND finding.resolution='recovery_required')) AS recovery
    FROM birbcrew_ts.job_watches watch JOIN birbcrew_ts.coding_jobs job ON job.owner_id=watch.owner_id AND job.job_id=watch.job_id
    JOIN birbcrew_ts.job_repository_bindings binding ON binding.owner_id=watch.owner_id AND binding.job_id=watch.job_id
      AND binding.revision=watch.binding_revision AND binding.record->>'scopeDigest'=watch.registration->>'authorizationDigest'
      AND binding.revision=(SELECT max(current.revision) FROM birbcrew_ts.job_repository_bindings current WHERE current.owner_id=$1 AND current.job_id=$2)
    LEFT JOIN birbcrew_ts.job_watch_cycles cycle ON cycle.cycle_id=watch.active_cycle_id
    LEFT JOIN LATERAL(SELECT state FROM birbcrew_ts.job_watch_cycles finished WHERE finished.watch_id=watch.watch_id
      AND finished.finished_at IS NOT NULL ORDER BY finished.finished_at DESC,finished.cycle_id LIMIT 1) previous ON true
    WHERE watch.owner_id=$1 AND watch.job_id=$2 AND watch.lifecycle<>'replaced' ORDER BY watch.created_at DESC,watch.watch_id LIMIT 1`,[key.ownerId,key.jobId]);
  if(!raw)return undefined;
  const row=rowSchema.parse(raw);
  let repair:z.infer<typeof jobWatchRepairSchema>={kind:"watching"};
  if(row.recovery)repair={kind:"recovery_required"};
  else if(row.cycleState!==null && row.deadline!==null && row.cause!==null)repair={kind:"repairing",
    phase:row.cycleState==="queued"?"queued":row.cycleState==="cancel_requested"?"stopping":"running",
    origin:row.cause==="owner_batch"?"owner":"automatic",deadline:row.deadline.toISOString()};
  else if(row.lifecycle==="open"){
    if(row.ownerPending)repair={kind:"awaiting_read"};
    else if(row.mode==="budget_wait" && row.budgetAt!==null)repair={kind:"budget_wait",at:row.budgetAt.toISOString()};
    else if(row.retryAt!==null || row.coalesceAt!==null)repair={kind:"retry_wait",
      at:new Date(Math.min(...[row.retryAt,row.coalesceAt].flatMap(value=>value?[value.getTime()]:[]))).toISOString()};
  }
  return jobWatchStatusSchema.parse({lifecycle:row.lifecycle,lastCheckedAt:row.lastCheckedAt?.toISOString()??null,nextCheckAt:row.nextCheckAt.toISOString(),
    ...(row.failure===null?{}:{readFailure:failures[row.failure]}),repair,...(row.lastOutcome===null?{}:{lastRepairOutcome:row.lastOutcome})});
}
