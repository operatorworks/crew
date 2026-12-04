import type { PoolClient } from "pg";
import { approvalCardSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { codingCalls, type CodingCheckpoint } from "./pi-coding-state.ts";
import { parseCodingProposal } from "./job-tool-catalog.ts";
import { OperationRefused } from "./job-operations.ts";

/** Only an open card for an exact, never-dispatched journal operation may keep
 * a Native slot pending after its execution has released physical capacity. */
export async function repositoryApprovalWaits(db: PoolClient, key: { ownerId: string; jobId: string }, checkpoint: CodingCheckpoint | null) {
  const { rows } = await db.query(`SELECT c.body,c.approval_scope,o.input_digest,o.operation_id,o.episode_id,o.native_call_id,o.state,o.delivered_at
    FROM birbcrew_ts.job_cards c JOIN birbcrew_ts.job_operations o ON o.owner_id=c.owner_id AND o.job_id=c.job_id
      AND o.operation_id::text=c.body->>'operationId' AND o.episode_id=c.episode_id AND o.native_call_id=c.native_call_id
    WHERE c.owner_id=$1 AND c.job_id=$2 AND c.closed_at IS NULL AND c.approval_scope IS NOT NULL`, [key.ownerId,key.jobId]);
  return rows.map(row => {
    const card = approvalCardSchema.parse(codingJson.read(row.body));
    const call = checkpoint?.pending && codingCalls(checkpoint.pending.proposal).find(call => call.id === card.nativeCallId);
    const slot = checkpoint?.pending?.slots.find(slot => slot.nativeCallId === card.nativeCallId);
    if (!checkpoint || checkpoint.episodeId !== row.episode_id || row.operation_id !== card.operationId || row.native_call_id !== card.nativeCallId ||
        row.state.kind !== "cancelled" || row.state.reason !== "owner_approval" || row.delivered_at !== null || !call || slot?.kind !== "proposed" ||
        canonicalDigest(parseCodingProposal({ name: call.name, arguments: call.arguments })) !== row.input_digest ||
        canonicalDigest(codingJson.read(row.approval_scope)) !== card.scopeDigest) throw new OperationRefused("operation_conflict");
    return card;
  });
}
