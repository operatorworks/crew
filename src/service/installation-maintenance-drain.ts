import { z } from "zod";
import type { MemberStore } from "./store.ts";
import type { JobController } from "./job-activities.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { OperationRefused } from "./job-operations.ts";
import { CodingProfileUnavailable } from "./job-profiles.ts";
import { drainMaintenanceWatches } from "./installation-maintenance-watches.ts";

type Store = Pick<MemberStore, "transaction">;
const pendingCounts = z.strictObject({ executions: z.int().nonnegative(), slots: z.int().nonnegative(),
  models: z.int().nonnegative(), results: z.int().nonnegative(), watches: z.int().nonnegative() });
const drainStatus = z.strictObject({ pending: pendingCounts, nativeBarrierAvailable: z.boolean(), retainedUnknown: z.int().nonnegative() });
const timeline = z.discriminatedUnion("phase", [z.strictObject({ phase: z.literal("active") }),
  z.strictObject({ phase: z.literal("frozen"), generation: z.uuid() })]);

/** A SQL/admission observation, never a physical no-writers certificate.
 * Unknown operations remain recoverable; this neither clears nor replays them. */
export async function maintenanceDrainStatus(input: { store: Store; holdId: string; timeline?: z.infer<typeof timeline> }) {
  const holdId = z.uuid().parse(input.holdId), expected = timeline.parse(input.timeline ?? { phase: "active" });
  return input.store.transaction(async db => {
    const control = expected.phase === "active"
      ? await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE")
      : await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='frozen' AND generation=$1 FOR SHARE", [expected.generation]);
    if (!control.rowCount ||
        !(await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' AND hold_id=$1 FOR SHARE", [holdId])).rowCount)
      throw new OperationRefused("recovery_required");
    const { rows: [row] } = await db.query(`SELECT jsonb_build_object(
      'executions',(SELECT count(*) FROM birbcrew_ts.job_executions WHERE state->>'kind'<>'released'),
      'slots',(SELECT count(*) FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL),
      'models',(SELECT count(*) FROM birbcrew_ts.job_model_segments WHERE state->>'kind' IN ('reserved','started')),
      'results',(SELECT count(*) FROM birbcrew_ts.job_operations WHERE state->>'kind'='completed' AND
        (delivered_at IS NULL OR NOT birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt))),
      'watches',(SELECT count(*) FROM birbcrew_ts.job_watch_reads WHERE retirement_digest IS NULL)) AS pending,
      pg_try_advisory_xact_lock(hashtextextended('birbcrew.recovery.native',0)) AS "nativeBarrierAvailable",
      (SELECT count(*)::float8 FROM birbcrew_ts.job_operations WHERE state->>'kind'='uncertain') AS "retainedUnknown"`);
    return drainStatus.parse(row);
  });
}

/** One bounded worker-account step. Existing Temporal activities may own a job;
 * their kernel lock is never stolen. Normal controller semantics own delivery,
 * result ACKs, release and semantic reader cleanup. No new watch is dispatched. */
export async function drainMaintenanceStep(input: { store: Store; controller: JobController;
  broker: Pick<JobBrokerClient, "watchStatus" | "watchRetire" | "watchCancel">; holdId: string;
  context: Parameters<JobController["drainMaintenance"]>[1] }) {
  const holdId = z.uuid().parse(input.holdId);
  await maintenanceDrainStatus({ store: input.store, holdId });
  const keys = await input.store.transaction(async db => {
    const { rows } = await db.query(`SELECT DISTINCT owner_id AS "ownerId",job_id AS "jobId" FROM (
      SELECT owner_id,job_id FROM birbcrew_ts.job_executions WHERE state->>'kind'<>'released'
      UNION SELECT owner_id,job_id FROM birbcrew_ts.job_model_segments WHERE state->>'kind' IN ('reserved','started')
      UNION SELECT owner_id,job_id FROM birbcrew_ts.job_operations WHERE state->>'kind'='completed' AND
        (delivered_at IS NULL OR NOT birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt))
      ) pending ORDER BY "jobId" LIMIT 4`);
    return rows.map(row => codingJobKey.parse(row));
  });
  let busy = 0, profileBlocked = 0;
  for (const key of keys) {
    input.context.signal.throwIfAborted();
    try { await input.controller.drainMaintenance({ ...key, holdId }, input.context); }
    catch (error) {
      if (error instanceof OperationRefused && error.code === "operation_busy") busy++;
      else if (error instanceof CodingProfileUnavailable) profileBlocked++;
      else throw error;
    }
  }
  input.context.signal.throwIfAborted();
  const watches = await drainMaintenanceWatches({ store: input.store, broker: input.broker, holdId });
  const status = await maintenanceDrainStatus({ store: input.store, holdId });
  return { examined: keys.length, busy, profileBlocked, watches, status,
    sqlDrained: status.nativeBarrierAvailable && Object.values(status.pending).every(count => count === 0) };
}
