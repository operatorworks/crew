import type { PoolClient } from "pg";
import { z } from "zod";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { codingCalls, parseCodingCheckpoint, settleCodingTool } from "./pi-coding-state.ts";
import { parseCodingProposal } from "./pi-coding-tools.ts";
import { runtimeScope } from "./job-runtime-state.ts";

const delivery = runtimeScope.extend({ ownerId: z.string().min(1).max(256), operationId: z.uuid(), attemptId: z.uuid() });

/** Native delivery and its SQL receipt commit together. A restarted model worker
 * reads the saved native result, never the SDK's proposal acknowledgment. */
export async function deliverCodingResult(db: PoolClient, input: unknown) {
  const value = delivery.parse(input), journal = new JobOperations();
  const saved = await journal.currentAttempt(db, value);
  if (saved.state.kind !== "completed") throw new OperationRefused("recovery_required");
  const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
    [value.ownerId, value.jobId, saved.episodeId]);
  if (!row?.checkpoint) throw new OperationRefused("recovery_required");
  const checkpoint = parseCodingCheckpoint(row.checkpoint);
  if (checkpoint.jobId !== saved.jobId || checkpoint.episodeId !== saved.episodeId) throw new OperationRefused("operation_conflict");
  const calls = [...checkpoint.messages.flatMap(message => message.role === "assistant" ? codingCalls(message) : []),
    ...(checkpoint.pending ? codingCalls(checkpoint.pending.proposal) : [])];
  const call = calls.find(call => call.id === saved.nativeCallId);
  if (!call || canonicalDigest(parseCodingProposal({ name: call.name, arguments: call.arguments })) !== saved.inputDigest) throw new OperationRefused("operation_conflict");
  const result = { role: "toolResult", toolCallId: saved.nativeCallId, toolName: call.name, timestamp: Date.parse(saved.state.exit.finishedAt),
    content: [{ type: "text", text: saved.state.result.text }], isError: saved.state.result.isError } as const;
  if (saved.delivered) {
    const slot = checkpoint.pending?.slots.find(slot => slot.nativeCallId === saved.nativeCallId);
    const prior = slot?.kind === "settled" ? slot.result : checkpoint.messages.find(message => message.role === "toolResult" && message.toolCallId === saved.nativeCallId);
    if (!prior || canonicalDigest(prior) !== canonicalDigest(result)) throw new OperationRefused("operation_conflict");
    return checkpoint;
  }
  const next = settleCodingTool(checkpoint, result);
  await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
    [value.ownerId, value.jobId, saved.episodeId, JSON.stringify(next)]);
  await journal.delivered(db, value);
  return next;
}
