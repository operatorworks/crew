import { completionFinishedAt } from "./job-effect-contract.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { codingToolResult } from "./pi-coding-state.ts";
import { codingToolNameFor } from "./job-tool-catalog.ts";
import type { JobOperation } from "./job-operations.ts";

export const nativeResultBytes = 4096;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const result = z.strictObject({ text: z.string().refine(text => Buffer.byteLength(text) <= 32768), isError: z.boolean() });
const projection = z.strictObject({ jobId: z.uuid(), episodeId: z.uuid(), operationId: z.uuid(), attemptId: z.uuid(),
  inputDigest: digest, artifactId: z.uuid(), result,
  message: codingToolResult.omit({ content: true, isError: true }) });
const reference = projection.pick({ jobId: true, episodeId: true, operationId: true, attemptId: true, inputDigest: true, artifactId: true })
  .extend({ kind: z.literal("tool_result_reference"), version: z.literal(1), resultDigest: digest,
    originalBytes: z.int().nonnegative().max(32768), truncated: z.literal(true),
    detail: z.literal("Full output is saved in the referenced artifact."), head: z.string(), tail: z.string() });

/** The complete physical result stays authoritative. Only its Native display
 * representation is shortened, before any delivery acknowledgment. */
export function projectNativeResult(input: unknown) {
  const value = projection.parse(input);
  if (value.message.toolName === "ask_owner") throw new Error("Owner answers cannot be projected");
  const message = { ...value.message, isError: value.result.isError, content: [{ type: "text", text: value.result.text }] };
  if (Buffer.byteLength(JSON.stringify(message)) <= nativeResultBytes) return codingToolResult.parse(message);
  const characters = Array.from(value.result.text), resultDigest = canonicalDigest(value.result); let keep = characters.length;
  for (;;) {
    const text = canonical({ kind: "tool_result_reference", version: 1, jobId: value.jobId, episodeId: value.episodeId,
      operationId: value.operationId, attemptId: value.attemptId, inputDigest: value.inputDigest,
      artifactId: value.artifactId, resultDigest, originalBytes: Buffer.byteLength(value.result.text),
      truncated: true, detail: "Full output is saved in the referenced artifact.",
      head: characters.slice(0, Math.ceil(keep / 2)).join(""), tail: keep > 1 ? characters.slice(-Math.floor(keep / 2)).join("") : "" });
    const candidate = { ...message, content: [{ type: "text", text }] };
    if (Buffer.byteLength(JSON.stringify(candidate)) <= nativeResultBytes) return codingToolResult.parse(candidate);
    if (keep === 0) throw new Error("Native result identity exceeds its bound");
    keep = Math.floor(keep / 2);
  }
}

/** Called in the physical result/artifact transaction, not on every retry. */
export async function saveNativeResult(db: PoolClient, operation: JobOperation, artifactId: string) {
  if (operation.origin.kind !== "native" || operation.state.kind !== "completed") return;
  const message = projectNativeResult({ jobId: operation.jobId, episodeId: operation.episodeId, operationId: operation.operationId,
    attemptId: operation.attemptId, inputDigest: operation.inputDigest, artifactId, result: operation.state.result,
    message: { role: "toolResult", toolCallId: operation.origin.nativeCallId, toolName: codingToolNameFor(operation.kind),
      timestamp: Date.parse(completionFinishedAt(operation.state)) } });
  await db.query(`INSERT INTO birbcrew_ts.job_native_results(owner_id,job_id,episode_id,operation_id,attempt_id,generation,input_digest,
    artifact_id,source_state,result_digest,message_json) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
  [operation.ownerId,operation.jobId,operation.episodeId,operation.operationId,operation.attemptId,operation.generation,operation.inputDigest,
    artifactId,codingJson.stringify(operation.state),canonicalDigest(operation.state.result),JSON.stringify(message)]);
}

export async function readNativeResult(db: PoolClient, operation: JobOperation) {
  const { rows: [row] } = await db.query(`SELECT source_state AS "sourceState",result_digest AS "resultDigest",artifact_id AS "artifactId",message_json AS "messageJson"
    FROM birbcrew_ts.job_native_results WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`, [operation.ownerId,operation.jobId,operation.operationId]);
  if (!row) return null;
  const saved = z.strictObject({ sourceState: z.unknown(), resultDigest: digest, artifactId: z.uuid(), messageJson: z.string().refine(text => Buffer.byteLength(text) <= nativeResultBytes) }).parse(row);
  if (operation.origin.kind !== "native" || operation.state.kind !== "completed" ||
      canonicalDigest(codingJson.read(saved.sourceState)) !== canonicalDigest(operation.state) ||
      saved.resultDigest !== canonicalDigest(operation.state.result)) throw new Error("Native result source changed");
  const message = codingToolResult.parse(JSON.parse(saved.messageJson));
  if (message.toolCallId !== operation.origin.nativeCallId || message.toolName !== codingToolNameFor(operation.kind) ||
      message.timestamp !== Date.parse(completionFinishedAt(operation.state)) || message.isError !== operation.state.result.isError) throw new Error("Native result identity changed");
  if (message.content[0].text !== operation.state.result.text) {
    const report = reference.parse(JSON.parse(message.content[0].text)), full = operation.state.result.text;
    if (report.jobId !== operation.jobId || report.episodeId !== operation.episodeId || report.operationId !== operation.operationId ||
        report.attemptId !== operation.attemptId || report.inputDigest !== operation.inputDigest || report.artifactId !== saved.artifactId ||
        report.resultDigest !== saved.resultDigest || report.originalBytes !== Buffer.byteLength(full) ||
        !full.startsWith(report.head) || !full.endsWith(report.tail) || Buffer.byteLength(report.head + report.tail) >= report.originalBytes) throw new Error("Native result reference changed");
  }
  return message;
}
