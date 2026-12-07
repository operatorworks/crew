import { repositoryApprovalWaits } from "./job-approval-waits.ts";
import type { PoolClient } from "pg";
import { jobCardSchema } from "@birbcrew/client/contract";
import { JobStore } from "./job-store.ts";
import { OperationRefused } from "./job-operations.ts";
import { settleCodingTool, type CodingCheckpoint } from "./pi-coding-state.ts";
import type { CodingJobKey } from "./job-workflow-protocol.ts";

/** Callers hold the job lock and have applied the authenticated owner decision.
 * Closing interactions cannot prove a repository process stopped. */
export async function closeOwnerInteractions(db: PoolClient, key: CodingJobKey, checkpoint: CodingCheckpoint | null, reason: "stop" | "recovery") {
  const approvals = await repositoryApprovalWaits(db, key, checkpoint);
  for (const slot of checkpoint?.pending?.slots ?? []) {
    if (slot.kind !== "proposed" || slot.toolName !== "ask_owner" && slot.toolName !== "record_feedback_resolution" && !approvals.some(card => card.nativeCallId === slot.nativeCallId)) continue;
    checkpoint = settleCodingTool(checkpoint, { role: "toolResult", toolCallId: slot.nativeCallId, toolName: slot.toolName, timestamp: Date.now(),
      content: [{ type: "text", text: slot.toolName === "record_feedback_resolution" ? "Finding evidence was not recorded because owner controls ended this batch." : slot.toolName !== "ask_owner" ? "Approval closed. The original request did not run." : reason === "stop" ? "Job stopped before the owner answered." : "The owner chose a separate recovery operation instead of answering this superseded question." }], isError: true });
  }
  for (const card of approvals) await db.query("UPDATE birbcrew_ts.job_operations SET delivered_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3", [key.ownerId,key.jobId,card.operationId]);
  const jobs = new JobStore();
  const { rows } = await db.query(`SELECT card_id,version,body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL ORDER BY card_id FOR UPDATE`, [key.ownerId, key.jobId]);
  for (const row of rows) {
    const card = jobCardSchema.parse(row.body);
    if (card.cardId !== row.card_id || card.version !== row.version) throw new OperationRefused("operation_conflict");
    await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3 AND version=$4", [key.ownerId, key.jobId, card.cardId, card.version]);
    await jobs.append(db, key.ownerId, key.jobId, "system", { kind: "card_closed", cardId: card.cardId, version: card.version, resolution: reason === "stop" ? "stopped" : "recovered" });
  }
  return checkpoint;
}
