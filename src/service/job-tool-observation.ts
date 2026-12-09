import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { jobArtifactSchema, operationIdSchema } from "@birbcrew/client/contract";
import { z } from "zod";
import type { JobOperation } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { toolDisplayText, toolTextPreview } from "./job-tool-text.ts";
import { saveNativeResult } from "./job-native-results.ts";
import { qualificationStatus } from "./job-qualification-report.ts";
import { qualificationOutputText } from "./job-qualification-result-contract.ts";

const commandResult = z.object({ kind: z.literal("command"), exitCode: z.int().min(0).max(255).nullable(), signal: z.string().nullable(), timedOut: z.boolean() });
function parsedCommand(text: string) {
  try { return commandResult.safeParse(JSON.parse(text)).data; } catch { return undefined; }
}

/** Called in the operation's first state-change transaction. Observation never
 * supplies completion evidence or acknowledges a result to the runtime. */
export async function appendToolObservation(db: PoolClient, operation: JobOperation) {
  const jobs = new JobStore(), { ownerId, jobId, state } = operation, operationId = operationIdSchema.parse(operation.operationId);
  if (state.kind === "dispatched") {
    const text = JSON.stringify({ kind: operation.kind, request: operation.input });
    await jobs.append(db, ownerId, jobId, "tool", { kind: "tool", operationId, phase: "open", ...toolTextPreview(text) });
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
  if (operation.kind === "push_commit" && !state.result.isError) await jobs.recordPushedBranch(db,ownerId,jobId,operationId);
  if (operation.kind === "create_draft_pr" && !state.result.isError) await jobs.recordPublishedPullRequest(db,ownerId,jobId,operationId);
  const qualification = operation.kind === "qualify_candidate" && "evidence" in state && state.evidence.backend === "runtime" && "report" in state.evidence ? state.evidence.report : null;
  const status = qualification && qualificationStatus(qualification);
  const content = qualification ? toolDisplayText([
    `Check: ${qualification.checkName}`, `Status: ${status}`, `Report: ${qualification.reportId}`, `Candidate: ${qualification.candidate.candidateId}`, `Tree: ${qualification.candidate.treeDigest}`,
    ...(qualification.kind === "not_run" ? [`Reason: ${qualification.reason}`] : qualification.execution.kind === "completed" ?
      [`Exit code: ${qualification.execution.command.exitCode ?? qualification.execution.command.signal}`, `Timed out: ${qualification.execution.command.timedOut}`,
        `Stdout (${qualification.execution.command.stdout.totalBytes} source bytes):\n${qualificationOutputText(qualification.execution.command.stdout)}`,
        `Stderr (${qualification.execution.command.stderr.totalBytes} source bytes):\n${qualificationOutputText(qualification.execution.command.stderr)}`] : ["The check was cancelled."]),
  ].join("\n\n")) : toolDisplayText(state.result.text), artifactId = randomUUID();
  const common = { artifactId, jobId, content, originalBytes: Buffer.byteLength(content), truncated: false, treeDigest: qualification?.candidate.treeDigest ?? null };
  const request = z.object({ purpose: z.enum(["inspect", "test", "build", "other"]) }).safeParse(operation.input).data;
  const result = operation.kind === "command" ? parsedCommand(state.result.text) : undefined;
  const artifact = jobArtifactSchema.parse(qualification ? { ...common, kind: "test", name: qualification.checkName,
    status: status === "invalid_candidate" ? "failed" : status, durationMillis: null,
    exitCode: qualification.kind === "run" && qualification.execution.kind === "completed" ? qualification.execution.command.exitCode : null,
  } : request?.purpose === "test" && result ? {
    ...common, kind: "test", name: "Test command", status: state.result.isError ? "failed" : "passed", exitCode: result.exitCode, durationMillis: null,
  } : { ...common, kind: "log", operationId });
  await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)", [ownerId, jobId, artifactId, JSON.stringify(artifact)]);
  await jobs.append(db, ownerId, jobId, "tool", { kind: "tool", operationId, phase: "result", ...toolTextPreview((state.result.isError ? "Tool failed:\n" : "Tool result:\n") + content) });
  await jobs.append(db, ownerId, jobId, "tool", { kind: "artifact", artifactId: artifact.artifactId });
  await saveNativeResult(db, operation, artifactId);
  await db.query("DELETE FROM birbcrew_ts.job_tool_streams WHERE operation_id=$1", [operation.operationId]);
}
