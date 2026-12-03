import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { jobArtifactSchema, operationIdSchema } from "@birbcrew/client/contract";
import { z } from "zod";
import type { JobOperation } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";

const commandResult = z.object({ kind: z.literal("command"), exitCode: z.int().min(0).max(255).nullable(), signal: z.string().nullable(), timedOut: z.boolean() });
const display = (text: string) => text.includes("\u0000") || !text.isWellFormed() ? "Output shown as a JSON string:\n" + JSON.stringify(text) : text;
function preview(text: string) {
  const bytes = Buffer.from(text);
  if (bytes.length <= 32768) return { text, truncated: false };
  let end = 32768;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}
function parsedCommand(text: string) {
  try { return commandResult.safeParse(JSON.parse(text)).data; } catch { return undefined; }
}

/** Called in the operation's first state-change transaction. Observation never
 * supplies completion evidence or acknowledges a result to the runtime. */
export async function appendToolObservation(db: PoolClient, operation: JobOperation) {
  const jobs = new JobStore(), { ownerId, jobId, state } = operation, operationId = operationIdSchema.parse(operation.operationId);
  if (state.kind === "dispatched") {
    const text = JSON.stringify({ kind: operation.kind, request: operation.input });
    await jobs.append(db, ownerId, jobId, "tool", { kind: "tool", operationId, phase: "open", ...preview(text) });
    return;
  }
  if (state.kind === "cancelled" || state.kind === "cancelled_unstarted") {
    await jobs.append(db, ownerId, jobId, "tool", { kind: "tool", operationId, phase: "abandoned", text: "Cancelled before dispatch. This operation did not run.", truncated: false });
    return;
  }
  if (state.kind === "uncertain") {
    const job = await jobs.get(db, ownerId, jobId);
    await jobs.transition(db, ownerId, jobId, { desired: job.desired, work: job.work, execution: job.execution });
    return;
  }
  if (state.kind !== "completed") return;
  const content = display(state.result.text), artifactId = randomUUID();
  const common = { artifactId, jobId, content, originalBytes: Buffer.byteLength(content), truncated: false, treeDigest: null };
  const request = z.object({ purpose: z.enum(["inspect", "test", "build", "other"]) }).safeParse(operation.input).data;
  const result = operation.kind === "command" ? parsedCommand(state.result.text) : undefined;
  const artifact = jobArtifactSchema.parse(request?.purpose === "test" && result ? {
    ...common, kind: "test", name: "Test command", status: state.result.isError ? "failed" : "passed", exitCode: result.exitCode, durationMillis: null,
  } : { ...common, kind: "log", operationId });
  await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)", [ownerId, jobId, artifactId, JSON.stringify(artifact)]);
  await jobs.append(db, ownerId, jobId, "tool", { kind: "tool", operationId, phase: "result", ...preview((state.result.isError ? "Tool failed:\n" : "Tool result:\n") + content) });
  await jobs.append(db, ownerId, jobId, "tool", { kind: "artifact", artifactId: artifact.artifactId });
}
