import { completionFinishedAt } from "./job-effect-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { codingJson } from "./coding-json.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { codingCalls, parseCodingCheckpoint, settleCodingTool } from "./pi-coding-state.ts";
import { parseCodingProposal } from "./job-tool-catalog.ts";

import { jobStopProof } from "./job-stop-proofs.ts";
import { codingToolKind } from "@birbcrew/client/contract";
import { readNativeResult, saveNativeResult } from "./job-native-results.ts";
import { appendToolObservation } from "./job-tool-observation.ts";
import { toolDisplayText } from "./job-tool-text.ts";
import { codingCapacityCancellation } from "./pi-coding-capacity.ts";

const delivery = effectScope.extend({ ownerId: z.string().min(1).max(256), operationId: z.uuid(), attemptId: z.uuid() });
const cancellationText = {
  owner_control: "Cancelled before dispatch by owner control.",
  owner_recovery: "Not dispatched: the owner chose a separate recovery operation instead of the remaining model proposals.",
  owner_steering: "Cancelled before dispatch by owner steering.",
  owner_approval: "Not dispatched: repository access requires an owner decision.",
  owner_question: "Not dispatched: the model yielded for an owner answer.",
  execution_cancelled: "Not dispatched: the execution was cancelled before this tool started.",
  installation_maintenance: "Not dispatched: installation maintenance interrupted this proposal before it started. Reconcile its intent before proposing another command.",
  input_limit: "Not dispatched: the encoded request exceeds the execution input limit. Reduce or split the requested input.",
  capacity_limit: codingCapacityCancellation,
  repair_limit: "Not dispatched: this bounded repair has reached a limit or its authority has ended. Wait for the next eligible repair cycle.",
  publication_state_changed: "Not dispatched: publication state is unavailable or changed. Read publication state again after any required repository fetch or push, then use its latest completed observation for a draft or reply.",
};

/** Native delivery and its SQL receipt commit together. A restarted model worker
 * reads the saved native result, never the SDK's proposal acknowledgment. */
export async function deliverCodingResult(db: PoolClient, input: unknown) {
  const value = delivery.parse(input), journal = new JobOperations();
  const saved = await journal.currentAttempt(db, value);
  if(saved.origin.kind!=="native")throw new OperationRefused("operation_conflict");
  const nativeCallId=saved.origin.nativeCallId;
  let retainedAt: number | undefined;
  let linkedOperationId: string | undefined;
  if (saved.state.kind !== "completed" && saved.state.kind !== "cancelled") {
    const {rows:[child]}=await db.query(`SELECT operation_id,created_at FROM birbcrew_ts.job_operations
      WHERE owner_id=$1 AND job_id=$2 AND parent_operation_id=$3 AND origin_kind='owner_linked'
        AND birbcrew_ts.repository_retained_for_owner(job_id,$4)`,[saved.ownerId,saved.jobId,saved.operationId,saved.generation]);
    const { rows: [row] } = await db.query(`SELECT record FROM birbcrew_ts.job_stop_proofs WHERE owner_id=$1 AND job_id=$2 AND generation=$3
      AND birbcrew_ts.repository_stopped_for_owner(job_id,generation)`, [saved.ownerId, saved.jobId, saved.generation]);
    if (saved.state.kind !== "uncertain" || !codingToolKind.safeParse(saved.kind).success || (!row && !child)) throw new OperationRefused("recovery_required");
    if(child) {linkedOperationId=z.uuid().parse(child.operation_id);retainedAt=z.coerce.date().parse(child.created_at).getTime();}
    else retainedAt = Date.parse(jobStopProof.parse(row.record).observedAt);
  }
  const { rows: [row] } = await db.query(`SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
    [value.ownerId, value.jobId, saved.episodeId]);
  if (!row?.checkpoint) throw new OperationRefused("recovery_required");
  const checkpoint = parseCodingCheckpoint(codingJson.read(row.checkpoint));
  if (checkpoint.jobId !== saved.jobId || checkpoint.episodeId !== saved.episodeId) throw new OperationRefused("operation_conflict");
  const calls = [...checkpoint.messages.flatMap(message => message.role === "assistant" ? codingCalls(message) : []),
    ...(checkpoint.pending ? codingCalls(checkpoint.pending.proposal) : [])];
  const call = calls.find(call => call.id === nativeCallId);
  if (!call || canonicalDigest(parseCodingProposal({ name: call.name, arguments: call.arguments })) !== saved.inputDigest) throw new OperationRefused("operation_conflict");
  const slot = checkpoint.pending?.slots.find(slot => slot.nativeCallId === nativeCallId);
  const prior = slot?.kind === "settled" ? slot.result : checkpoint.messages.find(message => message.role === "toolResult" && message.toolCallId === nativeCallId);
  const text = saved.state.kind === "completed" ? saved.state.result.text : saved.state.kind === "cancelled" ? cancellationText[saved.state.reason] :
    linkedOperationId ? `The owner retained the unknown command outcome and authorized separate operation ${linkedOperationId}. The earlier effect may already have happened. No result is available for this original attempt.` :
      saved.backend === "runtime" ? "The owner retained the unknown command outcome and stopped this job. No command result is available." :
        "The owner retained the unknown operation outcome and stopped this job. No operation result is available.";
  let projected = saved.state.kind === "completed" ? await readNativeResult(db, saved) : null;
  if (saved.state.kind === "completed" && !saved.delivered && !projected) {
    // Previously completed, not yet delivered results can acquire their first
    // representation without repeating the operation or altering old delivery.
    const { rows: [artifact] } = await db.query(`SELECT a.artifact_id AS "artifactId",a.body->>'content' AS content
      FROM birbcrew_ts.job_events e JOIN birbcrew_ts.job_events n ON n.job_id=e.job_id AND n.sequence=e.sequence+1
      JOIN birbcrew_ts.job_artifacts a ON a.owner_id=e.owner_id AND a.job_id=e.job_id AND a.artifact_id::text=n.event->'payload'->>'artifactId'
      WHERE e.owner_id=$1 AND e.job_id=$2 AND e.event->'payload'->>'kind'='tool' AND e.event->'payload'->>'phase'='result'
        AND e.event->'payload'->>'operationId'=$3 AND n.event->'payload'->>'kind'='artifact' ORDER BY e.sequence DESC LIMIT 1`,
      [saved.ownerId,saved.jobId,saved.operationId]);
    if (artifact) {
      if (artifact.content !== toolDisplayText(saved.state.result.text)) throw new OperationRefused("operation_conflict");
      await saveNativeResult(db, saved, z.uuid().parse(artifact.artifactId));
    } else await appendToolObservation(db, saved);
    projected = await readNativeResult(db, saved);
    if (!projected) throw new OperationRefused("recovery_required");
  }
  const result = projected ?? { role: "toolResult", toolCallId: nativeCallId, toolName: call.name,
    timestamp: saved.state.kind === "completed" ? Date.parse(completionFinishedAt(saved.state)) : retainedAt ?? (saved.delivered ? prior?.timestamp : Date.now()),
    content: [{ type: "text", text }], isError: saved.state.kind !== "completed" || saved.state.result.isError } as const;
  if (saved.delivered) {
    if (!prior || canonicalDigest(prior) !== canonicalDigest(result)) throw new OperationRefused("operation_conflict");
    return checkpoint;
  }
  const next = settleCodingTool(checkpoint, result);
  await db.query(`UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`,
    [value.ownerId, value.jobId, saved.episodeId, codingJson.stringify(next)]);
  await journal.delivered(db, value);
  return next;
}
