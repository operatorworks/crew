import type { Client } from "@temporalio/client";
import type { MemberStore } from "./store.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { JobStore } from "./job-store.ts";
import { maintenanceAdmissionOpen } from "./installation-maintenance.ts";
import { codingJobKey, codingJobQueue, codingJobWakeSignal, codingJobWorkflowId, jobWakeRevision } from "./job-workflow-protocol.ts";

const wakeup = codingJobKey.extend({ revision: jobWakeRevision });
type Wakeup = z.infer<typeof wakeup>;
export type JobWorkflowWake = (input: Wakeup) => Promise<void>;

export function temporalJobWake(client: Client): JobWorkflowWake {
  return async ({ ownerId, jobId, revision }) => {
    await client.workflow.signalWithStart("codingJob", { workflowId: codingJobWorkflowId(jobId), taskQueue: codingJobQueue,
      args: [{ ownerId, jobId, wakeRevision: revision }], signal: codingJobWakeSignal, signalArgs: [revision],
      workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY" });
  };
}

/** Acknowledges only the revision actually sent. A lost reply or a concurrent
 * admission leaves the outbox row for another pass under the same workflow ID. */
export class JobReconciler {
  private readonly store: Pick<MemberStore, "transaction">;
  private readonly wake: JobWorkflowWake;
  private readonly jobs = new JobStore();
  constructor(store: Pick<MemberStore, "transaction">, wake: JobWorkflowWake) { this.store = store; this.wake = wake; }
  private async acknowledge(db: PoolClient, row: Wakeup) {
    const result = await db.query("DELETE FROM birbcrew_ts.job_wakeups WHERE owner_id=$1 AND job_id=$2 AND revision=$3", [row.ownerId, row.jobId, row.revision]);
    return result.rowCount ?? 0;
  }
  private terminal(row: Wakeup) {
    return this.store.transaction(async db => {
      const job = await this.jobs.get(db, row.ownerId, row.jobId, true);
      if (!((job.desired === "stopped" && job.execution.kind === "stopped") || ["merged", "closed_unmerged"].includes(job.work))) return null;
      const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind' IN ('active','releasing')
        UNION ALL SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted' LIMIT 1`, [row.jobId]);
      return rowCount ? null : this.acknowledge(db, row);
    });
  }
  async flush() {
    const rows = await this.store.transaction(async db => {
      const { rows: [installation] } = await db.query("SELECT phase FROM birbcrew_ts.recovery_control WHERE singleton=true");
      if (installation?.phase !== "active" || !await maintenanceAdmissionOpen(db)) return [];
      const { rows } = await db.query(`SELECT owner_id,job_id,revision FROM birbcrew_ts.job_wakeups ORDER BY job_id LIMIT 64`);
      return rows.map(row => wakeup.parse({ ownerId: row.owner_id, jobId: row.job_id, revision: Number(row.revision) }));
    });
    let acknowledged = 0, unavailable = 0;
    for (const row of rows) {
      try {
        const closed = await this.terminal(row);
        if (closed !== null) { acknowledged += closed; continue; }
        await this.wake(row);
        acknowledged += await this.store.transaction(db => this.acknowledge(db, row));
      } catch {
        // A running activity can apply Stop and close the workflow before its
        // signal reply arrives. Only settled terminal SQL can retire that wake.
        const closed = await this.terminal(row).catch(() => null);
        if (closed === null) unavailable++; else acknowledged += closed;
      }
    }
    return { attempted: rows.length, acknowledged, unavailable };
  }
}

export function startJobReconciliation(control: Pick<JobReconciler, "flush">) {
  let pass: Promise<void> | undefined, lastHealthyAt: number | undefined;
  const run = () => {
    if (pass) return;
    pass = control.flush().then(result => {
      lastHealthyAt = result.unavailable === 0 ? performance.now() : undefined;
      if (result.unavailable) console.error(JSON.stringify({ event: "coding_job_wake_pending", ...result }));
    }, () => {
      lastHealthyAt = undefined;
      console.error(JSON.stringify({ event: "coding_job_reconciliation_failed" }));
    }).finally(() => { pass = undefined; });
  };
  run(); const timer = setInterval(run, 2_000);
  return { healthy: () => lastHealthyAt !== undefined && performance.now() - lastHealthyAt <= 60_000,
    async stop() { clearInterval(timer); await pass; } };
}
