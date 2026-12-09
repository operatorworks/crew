import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { jobArtifactSchema, operationIdSchema } from "@birbcrew/client/contract";
import { codingJson } from "./coding-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { runtimeProgress, RuntimeRefused } from "./job-runtime-state.ts";
import type { MemberStore } from "./store.ts";
import type { JobRuntimeClient } from "./job-runtime-client.ts";
import { commandProgressFrame } from "./job-tool-progress-protocol.ts";
import { toolProgressText, toolTextPreview } from "./job-tool-text.ts";

export async function captureToolProgress(input: { store: Pick<MemberStore, "transaction">; runtime: Pick<JobRuntimeClient, "progress">; operation: JobOperation }) {
  const { operation, store, runtime } = input;
  if (operation.kind !== "command" || operation.generation === null || operation.delivered ||
      (operation.state.kind !== "dispatched" && operation.state.kind !== "uncertain")) return;
  try {
    const report = runtimeProgress.parse(await runtime.progress({ jobId: operation.jobId, generation: operation.generation, operationId: operation.operationId, attemptId: operation.attemptId }));
    if (report.kind === "unavailable") return;
    if (report.jobId !== operation.jobId || report.operationId !== operation.operationId || report.attemptId !== operation.attemptId ||
        report.generation !== operation.generation || report.inputDigest !== operation.inputDigest) throw new OperationRefused("operation_conflict");
    await store.transaction(db => new JobToolProgress().record(db, { ownerId: operation.ownerId, observation: report }));
  } catch (error) {
    // Progress failure cannot decide the effect's outcome or trigger a retry.
    process.stderr.write(JSON.stringify({ event: "coding_tool_progress_unavailable", jobId: operation.jobId, operationId: operation.operationId,
      code: error instanceof RuntimeRefused || error instanceof OperationRefused ? error.code : "unavailable" }) + "\n");
  }
}

export class JobToolProgress {
  private readonly jobs = new JobStore();
  async record(db: PoolClient, input: unknown) {
    const value = z.strictObject({ ownerId: z.string().min(1).max(256), observation: runtimeProgress }).parse(input), observed = value.observation;
    if (observed.kind === "unavailable") return null;
    const key = { ownerId: value.ownerId, jobId: observed.jobId };
    await this.jobs.get(db, key.ownerId, key.jobId, true);
    const operations = new JobOperations();
    // Retained recovery permits result delivery, not new live observations.
    await operations.currentGeneration(db, { ...key, generation: observed.generation });
    const operation = await operations.get(db, { ownerId: key.ownerId, operationId: observed.operationId });
    if (operation.jobId !== key.jobId || operation.generation !== observed.generation || operation.attemptId !== observed.attemptId ||
        operation.kind !== "command" || operation.inputDigest !== observed.inputDigest) throw new OperationRefused("operation_conflict");
    if (operation.delivered || (operation.state.kind !== "dispatched" && operation.state.kind !== "uncertain")) return null;
    const { rows: [proof] } = await db.query("SELECT birbcrew_ts.job_tool_termination_observed($1,$2,$3,$4,$5,$6) AS observed",
      [key.ownerId, key.jobId, operation.operationId, operation.attemptId, observed.generation, observed.inputDigest]);
    if (proof.observed) return null;
    const { rows: [prior] } = await db.query("SELECT phase,progress FROM birbcrew_ts.job_tool_streams WHERE operation_id=$1", [operation.operationId]);
    if (prior) {
      const saved = commandProgressFrame.parse(codingJson.read(prior.progress));
      if (prior.phase === "abandoned" || observed.frame.stdout.totalBytes < saved.stdout.totalBytes || observed.frame.stderr.totalBytes < saved.stderr.totalBytes ||
          (observed.frame.stdout.totalBytes === saved.stdout.totalBytes && observed.frame.stderr.totalBytes === saved.stderr.totalBytes)) return null;
    }
    const next = await this.jobs.observe(db, key.ownerId, key.jobId);
    await db.query(`INSERT INTO birbcrew_ts.job_tool_streams(owner_id,job_id,operation_id,attempt_id,generation,input_digest,phase,progress,sequence)
      VALUES($1,$2,$3,$4,$5,$6,'active',$7,$8) ON CONFLICT(operation_id) DO UPDATE SET progress=EXCLUDED.progress,sequence=EXCLUDED.sequence`,
      [key.ownerId, key.jobId, operation.operationId, operation.attemptId, observed.generation, observed.inputDigest, codingJson.stringify(observed.frame), next.latestEventSequence]);
    return next.latestEventSequence;
  }
  async abandon(db: PoolClient, input: unknown) {
    const key = codingJobKey.extend({ operationId: z.uuid() }).parse(input);
    await this.jobs.get(db, key.ownerId, key.jobId, true);
    const { rows: [row] } = await db.query(`SELECT * FROM birbcrew_ts.job_tool_streams WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`, [key.ownerId, key.jobId, key.operationId]);
    if (!row || row.phase === "abandoned") return null;
    const { rows: [proof] } = await db.query(`SELECT birbcrew_ts.job_tool_termination_observed(owner_id,job_id,operation_id,attempt_id,generation,input_digest) AS observed
      FROM birbcrew_ts.job_tool_streams WHERE operation_id=$1`, [key.operationId]);
    if (!proof.observed) return null;
    const frame = commandProgressFrame.parse(codingJson.read(row.progress)), content = toolProgressText(frame, true);
    const artifact = jobArtifactSchema.parse({ kind: "log", artifactId: randomUUID(), jobId: key.jobId, operationId: key.operationId,
      content, originalBytes: Buffer.byteLength(content), truncated: frame.stdout.truncated || frame.stderr.truncated, treeDigest: null });
    const preview = toolTextPreview(content);
    const event = await this.jobs.append(db, key.ownerId, key.jobId, "tool", { kind: "tool", operationId: operationIdSchema.parse(key.operationId), phase: "abandoned",
      text: preview.text, truncated: preview.truncated || frame.stdout.truncated || frame.stderr.truncated });
    await db.query("UPDATE birbcrew_ts.job_tool_streams SET phase='abandoned',sequence=$2 WHERE operation_id=$1", [key.operationId, event.sequence]);
    await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)", [key.ownerId, key.jobId, artifact.artifactId, JSON.stringify(artifact)]);
    await this.jobs.append(db, key.ownerId, key.jobId, "tool", { kind: "artifact", artifactId: artifact.artifactId });
    return artifact;
  }
}
