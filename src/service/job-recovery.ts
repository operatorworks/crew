import { repositoryApprovalWaits } from "./job-approval-waits.ts";
import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { cardIdSchema, commandReceiptSchema, githubRepositorySchema, jobActionSchema, jobSchema, operationIdSchema, recoveryCardSchema, type Job } from "@birbcrew/client/contract";
import { githubRepositoryName } from "./job-github-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { JobStore, jobRestoreQuarantined } from "./job-store.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import { JobModelSegments } from "./job-model-segments.ts";
import { JobWatch } from "./job-watch.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobStopProofs } from "./job-stop-proofs.ts";
import { JobExecutions } from "./job-executions.ts";
import { codingCalls, parseCodingCheckpoint, readyCodingCheckpoint, settleCodingTool } from "./pi-coding-state.ts";
import { parseCodingProposal } from "./job-tool-catalog.ts";
import { deliverCodingResult } from "./job-coding-results.ts";
import { closeOwnerInteractions } from "./job-owner-interactions.ts";
import { recoveryResultFacts, JobRecoveryResults } from "./job-recovery-results.ts";
import { JobLinkedResults } from "./job-linked-results.ts";
import { JobPublicationConsent } from "./job-publication-consent.ts";
import {
  compareRecoveryGitHubIssue,
  recoveryDigest,
  recoveryGitHubCardSampleLimit,
  recoveryGitHubQuarantinedIssues,
  recoveryGitHubSharedRepositories,
  sharedIssuePreview,
  type RecoveryGitHubQuarantinedIssue,
  type SharedRepoIssuePreview,
} from "./recovery-github-contract.ts";

const restoreQuarantineRow = z.strictObject({
  quarantineId: z.uuid(),
  ownerId: z.string().min(1).max(256),
  jobId: z.uuid(),
  acceptanceKey: z.string().min(1).max(100),
  inventoryDigest: recoveryDigest,
  reviewDigest: recoveryDigest,
  issues: recoveryGitHubQuarantinedIssues,
  sharedRepositories: recoveryGitHubSharedRepositories,
}).refine(value => value.issues.length > 0 || value.sharedRepositories.length > 0);
const jobExecutionSchema = jobSchema.shape.execution;
const jobWorkSchema = jobSchema.shape.work;
async function restoreQuarantine(db: PoolClient, key: { ownerId: string; jobId: string }, quarantineId: string) {
  const { rows: [row] } = await db.query(`SELECT quarantine_id AS "quarantineId",owner_id AS "ownerId",job_id AS "jobId",
    acceptance_key AS "acceptanceKey",inventory_digest AS "inventoryDigest",review_digest AS "reviewDigest",issues,
    shared_repositories AS "sharedRepositories",prior_work AS "priorWork",prior_execution AS "priorExecution",
    resolved_at AS "resolvedAt",superseded_at AS "supersededAt"
    FROM birbcrew_ts.job_restore_quarantines WHERE owner_id=$1 AND job_id=$2 AND quarantine_id=$3`, [key.ownerId, key.jobId, quarantineId]);
  if (!row) return null;
  const { resolvedAt, supersededAt, priorWork, priorExecution, ...fields } = row;
  return {
    record: restoreQuarantineRow.parse({
      ...fields,
      issues: codingJson.read(fields.issues),
      sharedRepositories: codingJson.read(fields.sharedRepositories ?? []),
    }),
    priorWork: jobWorkSchema.parse(priorWork),
    priorExecution: jobExecutionSchema.parse(codingJson.read(priorExecution)),
    resolvedAt: resolvedAt as Date | null,
    supersededAt: supersededAt as Date | null,
  };
}

async function resolveQuarantineCardSummary(
  db: PoolClient,
  record: z.infer<typeof restoreQuarantineRow>,
  precomputed?: ReadonlyMap<string, SharedRepoIssuePreview>,
) {
  let sharedCount = 0;
  const sampleIssues: RecoveryGitHubQuarantinedIssue[] = [...record.issues];
  if (record.sharedRepositories.length > 0) {
    if (precomputed) {
      for (const repo of record.sharedRepositories) {
        const entry = precomputed.get(githubRepositoryName(repo));
        if (entry) {
          sharedCount += entry.count;
          sampleIssues.push(...entry.sample);
        }
      }
    } else {
      const { rows: [reviewRow] } = await db.query<{ unmatched: unknown }>(
        `SELECT receipt->'acknowledgedUnmatchedIssues' AS unmatched FROM birbcrew_ts.recovery_github_reviews
         WHERE acceptance_key=$1 AND inventory_digest=$2 AND review_digest=$3 AND status='reviewed'
         ORDER BY review_id DESC LIMIT 1`,
        [record.acceptanceKey, record.inventoryDigest, record.reviewDigest]);
      if (!reviewRow) throw new OperationRefused("recovery_required");
      const preview = sharedIssuePreview(
        recoveryGitHubQuarantinedIssues.parse(codingJson.read(reviewRow.unmatched ?? [])),
        record.sharedRepositories,
      );
      sharedCount = preview.count;
      sampleIssues.push(...preview.sample);
    }
  }
  const totalCount = record.issues.length + sharedCount;
  const attemptHandles = sampleIssues.toSorted(compareRecoveryGitHubIssue).slice(0, recoveryGitHubCardSampleLimit).map(item =>
    truncateUtf8(`${item.repository.owner}/${item.repository.name}:${item.kind}:${item.identity}:${item.reason}`, 256));
  return { totalCount, attemptHandles };
}

/** Truncate text to at most maxBytes UTF-8 bytes without ever splitting a Unicode
 * code point (preventing lone UTF-16 surrogates in PostgreSQL JSONB). */
function truncateUtf8(text: string, maxBytes: number): string {
  let out = "", bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

/** Select an unsettled local holding operation (dispatched or uncertain without
 * a linked successor) or unsettled/abandoned model segment that has not already
 * been settled by an applied retain_uncertainty_and_stop command, preferring a
 * displaced operation ID when still eligible. */
async function recoverableLocalOperationId(db: PoolClient, key: { ownerId: string; jobId: string }, preferredId: string | null = null): Promise<string | null> {
  const { rows: [row] } = await db.query<{ id: string }>(
    `SELECT id FROM birbcrew_ts.job_unsettled_local_targets($1,$2,$3)
     ORDER BY CASE WHEN id=$3 THEN 0 ELSE prio END, created_at, id LIMIT 1`,
    [key.ownerId, key.jobId, preferredId]);
  return row?.id ?? null;
}

async function executionAfterQuarantine(
  db: PoolClient,
  key: { ownerId: string; jobId: string },
  quarantine: NonNullable<Awaited<ReturnType<typeof restoreQuarantine>>>,
): Promise<{ nextWork: Job["work"]; nextExecution: Job["execution"] }> {
  const nextWork: Job["work"] = quarantine.priorWork === "merged" || quarantine.priorWork === "closed_unmerged"
    ? quarantine.priorWork : "blocked";
  const priorOpId = quarantine.priorExecution.kind === "recovery_required" ? quarantine.priorExecution.operationId : null;
  const localTarget = await recoverableLocalOperationId(db, key, priorOpId);
  if (localTarget) {
    return { nextWork, nextExecution: { kind: "recovery_required", operationId: operationIdSchema.parse(localTarget) } };
  }
  const { rows: [remaining] } = await db.query<{ generation: string | number; op_id: string }>(`SELECT generation, op_id FROM (
      SELECT 0 AS prio, e.generation,
        COALESCE(
          e.owner_operation_id,
          (SELECT s.segment_id FROM birbcrew_ts.job_model_segments s WHERE s.job_id=e.job_id AND s.generation=e.generation ORDER BY s.created_at DESC LIMIT 1),
          $2
        ) AS op_id
        FROM birbcrew_ts.job_executions e WHERE e.job_id=$1 AND e.state->>'kind'<>'released'
      UNION ALL
      SELECT 1 AS prio, generation, operation_id AS op_id
        FROM birbcrew_ts.job_operations WHERE job_id=$1 AND state->>'kind'='reserved'
    ) active ORDER BY prio, generation DESC LIMIT 1`, [key.jobId, quarantine.record.quarantineId]);
  if (!remaining) return { nextWork, nextExecution: { kind: "stopped" } };
  const generation = Number(remaining.generation);
  const reusedOpId = (quarantine.priorExecution.kind === "stopping" || quarantine.priorExecution.kind === "running") &&
    quarantine.priorExecution.generation === generation
    ? quarantine.priorExecution.operationId
    : operationIdSchema.parse(remaining.op_id);
  return { nextWork, nextExecution: { kind: "stopping", operationId: reusedOpId, generation } };
}

type LoadedRecoveryTarget =
  | { kind: "operation"; open: true; saved: JobOperation; evidence: Awaited<ReturnType<JobRecoveryResults["evidence"]>>; evidenceDigest: string }
  | { kind: "quarantine"; open: boolean; quarantine: NonNullable<Awaited<ReturnType<typeof restoreQuarantine>>>; evidenceDigest: string }
  | { kind: "segment"; open: true; saved: Awaited<ReturnType<JobModelSegments["get"]>>; evidenceDigest: string };

async function loadRecoveryTarget(db: PoolClient, key: { ownerId: string; jobId: string }, operationId: string, strictState: boolean): Promise<LoadedRecoveryTarget> {
  const { rowCount } = await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3",
    [key.ownerId, key.jobId, operationId]);
  if (rowCount) {
    const saved = await new JobOperations().get(db, { ownerId: key.ownerId, operationId });
    if (strictState && saved.state.kind !== "uncertain" && saved.state.kind !== "dispatched") throw new OperationRefused("operation_conflict");
    const evidence = await new JobRecoveryResults().evidence(db, saved);
    return { kind: "operation", open: true, saved, evidence, evidenceDigest: evidence.digest };
  }
  const quarantine = await restoreQuarantine(db, key, operationId);
  if (quarantine) {
    return {
      kind: "quarantine",
      open: quarantine.resolvedAt === null && quarantine.supersededAt === null,
      quarantine,
      evidenceDigest: canonicalDigest(quarantine.record),
    };
  }
  const saved = await new JobModelSegments().get(db, { ownerId: key.ownerId, segmentId: operationId });
  if (saved.jobId !== key.jobId) throw new OperationRefused("operation_conflict");
  if (strictState && !["reserved", "started", "abandoned"].includes(saved.state.kind)) {
    throw new OperationRefused("operation_conflict");
  }
  return { kind: "segment", open: true, saved, evidenceDigest: canonicalDigest(saved) };
}

async function settleStoppedCheckpoint(
  db: PoolClient,
  key: { ownerId: string; jobId: string },
  activeEpisode: string,
  existing?: ReturnType<typeof parseCodingCheckpoint> | null,
  cancelProposed: "restore_quarantine" | "stopped" | null = null,
) {
  let checkpoint = existing;
  if (checkpoint === undefined) {
    const { rows: [episode] } = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",
      [key.ownerId, key.jobId, activeEpisode]);
    checkpoint = episode?.checkpoint ? parseCodingCheckpoint(codingJson.read(episode.checkpoint)) : null;
  }
  checkpoint = await closeOwnerInteractions(db, key, checkpoint, "stop");
  if (cancelProposed !== null && checkpoint?.pending) {
    const text = cancelProposed === "restore_quarantine"
      ? "Cancelled by restore quarantine stop."
      : "Job stopped before tool execution.";
    for (const slot of checkpoint.pending.slots) {
      if (slot.kind !== "proposed") continue;
      checkpoint = settleCodingTool(checkpoint, {
        role: "toolResult", toolCallId: slot.nativeCallId, toolName: slot.toolName,
        timestamp: Date.now(), isError: true,
        content: [{ type: "text", text }],
      });
    }
  }
  if (checkpoint && !checkpoint.pending?.slots.some(slot => slot.kind === "proposed")) checkpoint = readyCodingCheckpoint(checkpoint);
  if (checkpoint) {
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",
      [key.ownerId, key.jobId, activeEpisode, codingJson.stringify(checkpoint)]);
  }
}

const executionScope = codingJobKey.extend({ generation: z.int().positive().max(Number.MAX_SAFE_INTEGER), workerId: z.uuid() });

/** Owner decisions bind the current journal and private physical evidence. */
export class JobRecovery {
  private readonly jobs = new JobStore();
  async settleStoppedGeneration(db: PoolClient, input: unknown) {
    const scope = executionScope.parse(input), key = { ownerId: scope.ownerId, jobId: scope.jobId };
    const job = await this.jobs.get(db, key.ownerId, key.jobId, true), proofs = new JobStopProofs();
    const saved = await proofs.get(db, scope), commandId = await proofs.consent(db, key);
    if (!saved || !(await proofs.proofMatchesConsent(db, key, saved, commandId))) throw new OperationRefused("recovery_required");
    const { rows: [episode] } = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3", [key.ownerId, key.jobId, job.activeEpisode]);
    if (!episode) throw new OperationRefused("recovery_required");
    let checkpoint = episode.checkpoint === null ? null : parseCodingCheckpoint(codingJson.read(episode.checkpoint));
    const operations = new JobOperations();
    const approvals = await repositoryApprovalWaits(db,key,checkpoint);
    for (const call of checkpoint?.pending ? codingCalls(checkpoint.pending.proposal) : []) {
      const slot = checkpoint?.pending?.slots.find(slot => slot.nativeCallId === call.id);
      if (slot?.kind !== "proposed" || slot.toolName === "ask_owner" || approvals.some(card => card.nativeCallId === call.id)) continue;
      const request = parseCodingProposal({ name: call.name, arguments: call.arguments });
      if (request.kind === "record_feedback_resolution") continue;
      if (request.kind === "ask_owner") throw new OperationRefused("operation_conflict");
      let operation = await operations.cancelProposal(db, { ...key, generation: scope.generation, episodeId: job.activeEpisode,
        nativeCallId: call.id, kind: request.kind, input: request, reason: "owner_control" });
      if (operation.state.kind === "dispatched") operation = await operations.markUncertain(db, { ...key, generation: scope.generation,
        operationId: operation.operationId, attemptId: operation.attemptId, reason: "result_unproven" });
      checkpoint = await deliverCodingResult(db, { ...key, generation: scope.generation, operationId: operation.operationId, attemptId: operation.attemptId });
    }
    if(job.execution.kind==="recovery_required" && (await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3",[key.ownerId,key.jobId,job.execution.operationId])).rowCount) {
      const operation=await operations.get(db,{ownerId:key.ownerId,operationId:job.execution.operationId});
      if(operation.origin.kind==="owner_linked")checkpoint=(await new JobLinkedResults().deliver(db,{...key,operationId:operation.operationId})).checkpoint;
    }
    await settleStoppedCheckpoint(db, key, job.activeEpisode, checkpoint, job.execution.kind === "stopping" ? "stopped" : null);
  }
  /** Atomically apply one reviewed post-RPO GitHub quarantine during restore
   * activation, preserving prior work/execution metadata across supersession. */
  async quarantineForRestore(db: PoolClient, input: {
    ownerId: string; jobId: string; acceptanceKey: string; inventoryDigest: string; reviewDigest: string;
    issues: RecoveryGitHubQuarantinedIssue[];
    sharedRepositories?: z.infer<typeof githubRepositorySchema>[];
    sharedPreviewByRepo?: ReadonlyMap<string, SharedRepoIssuePreview>;
  }) {
    const quarantineId = operationIdSchema.parse(randomUUID());
    const job = await this.jobs.get(db, input.ownerId, input.jobId, true);
    const { rows: [existing] } = await db.query<{ prior_work: string; prior_execution: unknown }>(`UPDATE birbcrew_ts.job_restore_quarantines
      SET superseded_at=clock_timestamp(),superseded_by_acceptance_key=$2
      WHERE owner_id=$1 AND job_id=$3 AND resolved_at IS NULL AND superseded_at IS NULL
      RETURNING prior_work,prior_execution`, [input.ownerId, input.acceptanceKey, input.jobId]);
    const priorWork = jobWorkSchema.parse(existing ? existing.prior_work : job.work);
    const priorExecution = jobExecutionSchema.parse(existing ? codingJson.read(existing.prior_execution) : job.execution);
    const directIssues = recoveryGitHubQuarantinedIssues.parse(input.issues);
    const sharedRepos = recoveryGitHubSharedRepositories.parse(input.sharedRepositories ?? []);
    if (directIssues.length === 0 && sharedRepos.length === 0) throw new OperationRefused("operation_conflict");
    await db.query(`INSERT INTO birbcrew_ts.job_restore_quarantines(quarantine_id,owner_id,job_id,acceptance_key,inventory_digest,review_digest,issues,shared_repositories,prior_work,prior_execution)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10::jsonb)`,
      [quarantineId, input.ownerId, input.jobId, input.acceptanceKey, input.inventoryDigest, input.reviewDigest,
        JSON.stringify(directIssues), JSON.stringify(sharedRepos), priorWork, JSON.stringify(priorExecution)]);
    await new JobWatch().stopFencedForRestore(db, { ownerId: input.ownerId, jobId: input.jobId });
    const { rows: openCards } = await db.query<{ card_id: string; version: number }>(`UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp()
      WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL AND body->>'kind'='recovery' RETURNING card_id,version`, [input.ownerId, input.jobId]);
    for (const card of openCards) {
      await this.jobs.append(db, input.ownerId, input.jobId, "system", { kind: "card_closed", cardId: cardIdSchema.parse(card.card_id), version: card.version, resolution: "expired" });
    }
    await this.jobs.transition(db, input.ownerId, input.jobId, { desired: job.desired, work: "blocked", execution: { kind: "recovery_required", operationId: quarantineId } });
    await this.open(db, { ownerId: input.ownerId, jobId: input.jobId }, input.sharedPreviewByRepo);
  }
  async confirmStop(db: PoolClient, input: unknown) {
    const scope = executionScope.parse(input), key = { ownerId: scope.ownerId, jobId: scope.jobId };
    const job = await this.jobs.get(db, key.ownerId, key.jobId, true), execution = await new JobExecutions().get(db, key);
    if (await jobRestoreQuarantined(db, key.jobId)) {
      throw new OperationRefused("recovery_required");
    }
    if (!execution || execution.generation !== scope.generation || execution.workerId !== scope.workerId || execution.state.kind !== "released") throw new OperationRefused("recovery_required");
    if (job.desired === "stopped" && job.execution.kind === "stopped") return job;
    const proofs = new JobStopProofs(), commandId = await proofs.consent(db, key), saved = await proofs.get(db, scope);
    if (!commandId || (saved && !(await proofs.proofMatchesConsent(db, key, saved, commandId)))) throw new OperationRefused("recovery_required");
    if (!saved) {
      // A model-only failure or pre-capture releasing execution may have no
      // stop proof; permit confirmation only when no unsettled local target or
      // reserved operation remains.
      const { rowCount } = await db.query(
        `SELECT 1 FROM birbcrew_ts.job_unsettled_local_targets($1,$2)
         UNION ALL
         SELECT 1 FROM birbcrew_ts.job_operations
           WHERE owner_id=$1 AND job_id=$2 AND state->>'kind'='reserved'
         LIMIT 1`,
        [key.ownerId, key.jobId]);
      if (rowCount) throw new OperationRefused("recovery_required");
    }
    await settleStoppedCheckpoint(db, key, job.activeEpisode);
    return this.jobs.transition(db, key.ownerId, key.jobId, { desired: "stopped", work: job.work, execution: { kind: "stopped" } });
  }
  async open(db: PoolClient, input: unknown, sharedPreviewByRepo?: ReadonlyMap<string, SharedRepoIssuePreview>) {
    const key = codingJobKey.parse(input), job = await this.jobs.get(db, key.ownerId, key.jobId, true);
    if (job.execution.kind !== "recovery_required") return null;
    const operationId = job.execution.operationId;
    const { rows: [retained] } = await db.query<{ cmd: string | null }>(
      "SELECT birbcrew_ts.job_retained_stop_command($1,$2,$3) AS cmd", [key.ownerId, key.jobId, operationId]);
    if (retained?.cmd && job.desired === "stopped") return null;
    const target = await loadRecoveryTarget(db, key, operationId, true);
    if (!target.open) return null;
    const evidenceDigest = target.evidenceDigest;
    const { rows } = await db.query(`SELECT card_id,version,body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL AND body->>'kind'='recovery' ORDER BY card_id FOR UPDATE`, [key.ownerId, key.jobId]);
    if (rows.length > 1) throw new OperationRefused("operation_conflict");
    const prior = rows[0] && recoveryCardSchema.parse(rows[0].body);
    if (prior && (prior.cardId !== rows[0].card_id || prior.version !== rows[0].version || prior.operationId !== operationId)) throw new OperationRefused("operation_conflict");
    if (prior?.evidenceDigest === evidenceDigest && prior.jobRevision === job.revision) return prior;
    const terminalWork = job.work === "merged" || job.work === "closed_unmerged";
    let attemptHandles: string[], partialEffect: string, verifiedResult = false;
    let linkedScope: Awaited<ReturnType<JobRecoveryResults["evidence"]>>["scope"] = null;
    if (target.kind === "operation") {
      const { saved, evidence } = target;
      verifiedResult = !terminalWork && evidence.adoptable;
      linkedScope = (job.desired === "stopped" || terminalWork) ? null : evidence.scope;
      attemptHandles = [saved.backend === "runtime" ? "crew-attempt-" + saved.attemptId : `${saved.backend}:${saved.attemptId}`];
      partialEffect = "The operation outcome is unknown. It may have changed files or affected external services. No retry is authorized.";
      if (evidence.result) partialEffect = (verifiedResult ? "The execution backend verified this exact operation's result and that its work has stopped. Adopting records the result without repeating the operation." :
        "The retained result needs further recovery reconciliation before it can be adopted.") + " Escaped result preview:\n" + JSON.stringify(Array.from(recoveryResultFacts(evidence.result).result.text).slice(0, 800).join(""));
    } else if (target.kind === "quarantine") {
      const { quarantine } = target;
      const summary = await resolveQuarantineCardSummary(db, quarantine.record, sharedPreviewByRepo);
      attemptHandles = summary.attemptHandles;
      partialEffect = `Post-backup remote GitHub work (${summary.totalCount} observation${summary.totalCount === 1 ? "" : "s"}) was detected during installation restore. Remote branches and pull requests were preserved unchanged. Stop this job to retain uncertainty without modifying remote work.`;
    } else {
      const { saved } = target;
      attemptHandles = ["model:" + saved.workerId + ":" + saved.segmentId];
      partialEffect = "A model response was not committed. Partial text and usage may be unknown. No replacement request is authorized.";
    }
    const card = recoveryCardSchema.parse({ kind: "recovery", cardId: prior?.cardId ?? randomUUID(), version: (prior?.version ?? 0) + 1,
      jobRevision: job.revision + 1, operationId, evidenceDigest, attemptHandles, partialEffect,
      linkedScope: linkedScope?.offer ?? {kind:"unavailable",reason:target.kind === "segment" ? "unsupported_model_recovery" : "runtime_ineligible"},
      ...(verifiedResult || linkedScope ? { terminationProven: true, dispositions: [...(verifiedResult ? ["adopt_verified_result"] : []),
        ...(linkedScope ? [linkedScope.body.version===1 ? "authorize_linked_operation" : "authorize_new_publication"] : []), "retain_uncertainty_and_stop"] } :
        { terminationProven: false, dispositions: ["retain_uncertainty_and_stop"] }) });
    await db.query(`INSERT INTO birbcrew_ts.job_cards(owner_id,job_id,card_id,version,body) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(card_id) DO UPDATE SET version=excluded.version,body=excluded.body`, [key.ownerId, key.jobId, card.cardId, card.version, codingJson.stringify(card)]);
    await this.jobs.append(db, key.ownerId, key.jobId, "system", { kind: "card", card });
    return card;
  }
  private async closeRecoveredBatch(db:PoolClient,key:z.infer<typeof codingJobKey>,original:JobOperation,activeEpisode:string){
    const operations=new JobOperations();
    if(original.generation===null || original.episodeId!==activeEpisode)throw new OperationRefused("operation_conflict");
    const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,original.episodeId]);
    let checkpoint=parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    checkpoint=original.origin.kind==="native" ? await deliverCodingResult(db,{...key,generation:original.generation,operationId:original.operationId,attemptId:original.attemptId}) :
      (await new JobLinkedResults().deliver(db,{...key,operationId:original.operationId})).checkpoint;
    const approvals = await repositoryApprovalWaits(db,key,checkpoint);
    for(const call of checkpoint.pending ? codingCalls(checkpoint.pending.proposal) : []) {
      const slot=checkpoint.pending?.slots.find(slot=>slot.nativeCallId===call.id);
      if(slot?.kind!=="proposed" || call.name==="ask_owner" || approvals.some(card => card.nativeCallId === call.id))continue;
      const request=parseCodingProposal({name:call.name,arguments:call.arguments});
      if(request.kind==="record_feedback_resolution")continue;
      if(request.kind==="ask_owner")throw new OperationRefused("operation_conflict");
      const operation=await operations.cancelProposal(db,{...key,generation:original.generation,episodeId:original.episodeId,
        nativeCallId:call.id,kind:request.kind,input:request,reason:"owner_recovery"});
      checkpoint=await deliverCodingResult(db,{...key,generation:original.generation,operationId:operation.operationId,attemptId:operation.attemptId});
    }
    checkpoint=readyCodingCheckpoint(await closeOwnerInteractions(db,key,checkpoint,"recovery"));
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,original.episodeId,codingJson.stringify(checkpoint)]);
  }
  async resolve(db: PoolClient, input: unknown) {
    const { commandId, ...key } = codingJobKey.extend({ commandId: z.uuid() }).parse(input);
    const job = await this.jobs.get(db, key.ownerId, key.jobId, true), receipt = await this.jobs.receipt(db, key.ownerId, key.jobId, commandId);
    if (receipt.outcome.kind !== "admitted") return receipt;
    const { rows: [command] } = await db.query("SELECT payload FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3", [key.ownerId, key.jobId, commandId]);
    const action = jobActionSchema.parse(command?.payload);
    if (action.kind !== "resolveRecovery") throw new OperationRefused("operation_conflict");
    const reject = async (reason: string) => {
      const next = commandReceiptSchema.parse({ ...receipt, outcome: { kind: "rejected", reason } });
      await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2", [key.ownerId, commandId, codingJson.stringify(next)]);
      return next;
    };
    const { rows: [row] } = await db.query("SELECT body,closed_at FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND card_id=$3", [key.ownerId, key.jobId, action.cardId]);
    const parsed = recoveryCardSchema.safeParse(row?.body);
    if (!parsed.success || row.closed_at !== null) return reject("Recovery card closed or not found");
    const card = parsed.data;
    if (job.execution.kind !== "recovery_required" || job.execution.operationId !== action.operationId || card.operationId !== action.operationId ||
        card.version !== action.version || card.evidenceDigest !== action.evidenceDigest || card.jobRevision !== action.jobRevision || job.revision !== action.jobRevision) return reject("Recovery evidence or job revision changed");
    const target = await loadRecoveryTarget(db, key, action.operationId, false);
    if (!target.open) return reject("Recovery card closed or not found");
    if (target.evidenceDigest !== card.evidenceDigest) return reject("Recovery evidence changed");
    const quarantine = target.kind === "quarantine" ? target.quarantine : null;
    const evidence = target.kind === "operation" ? target.evidence : null;
    if(action.disposition==="authorize_linked_operation" || action.disposition==="authorize_new_publication") {
      const scope=evidence?.scope;
      if(job.desired==="stopped" || !scope || !card.dispositions.some(choice=>choice===action.disposition) || card.linkedScope.kind==="unavailable" ||
        card.linkedScope.artifactId!==action.scopeArtifactId || card.linkedScope.scopeDigest!==action.scopeDigest ||
        scope.artifactId!==action.scopeArtifactId || scope.scopeDigest!==action.scopeDigest)return reject("The reviewed recovery scope changed");
      if(action.disposition==="authorize_linked_operation") {
        if(scope.body.version!==1 || card.linkedScope.kind!=="available")return reject("The reviewed recovery scope changed");
      } else {
        if(scope.body.version!==2 || card.linkedScope.kind!=="publication_available")return reject("The reviewed recovery scope changed");
        const workflow=scope.body.workflow,decision=action.workflowApproval;
        if(workflow.kind==="approval_required" ? decision.kind!=="approve" || decision.scopeDigest!==canonicalDigest(workflow.scope) : decision.kind!=="not_required")
          return reject("The reviewed workflow approval changed");
      }
      // Every write below shares this transaction. A failed Native delivery or
      // sibling cancellation rolls back the applied receipt and queued intent.
      await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3",[key.ownerId,key.jobId,card.cardId]);
      const event=await this.jobs.append(db,key.ownerId,key.jobId,"owner",{kind:"card_closed",cardId:card.cardId,version:card.version,resolution:"recovered"});
      const next=commandReceiptSchema.parse({...receipt,outcome:{kind:"applied",eventSequence:event.sequence}});
      await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2",[key.ownerId,commandId,codingJson.stringify(next)]);
      const operations=new JobOperations();
      const consent={...key,commandId,scopeArtifactId:scope.artifactId,scopeDigest:scope.scopeDigest};
      if(action.disposition==="authorize_linked_operation")await operations.authorizeLinked(db,consent);
      else await new JobPublicationConsent().authorize(db,consent);
      const original=await operations.get(db,{ownerId:key.ownerId,operationId:action.operationId});
      await this.closeRecoveredBatch(db,key,original,job.activeEpisode);
      await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}',$3::jsonb) WHERE owner_id=$1 AND job_id=$2
        AND command_id<>$4 AND payload->>'kind' IN ('answer','resolveRecovery') AND receipt->'outcome'->>'kind'='admitted'`,
      [key.ownerId,key.jobId,codingJson.stringify({kind:"rejected",reason:"Superseded by owner recovery consent"}),commandId]);
      await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,work:"implementing",execution:{kind:job.desired==="paused" ? "paused" : "idle"}});
      return next;
    }
    if (action.disposition === "adopt_verified_result" && card.dispositions.some(disposition => disposition === action.disposition) && evidence?.adoptable && evidence.result) {
      const observed = recoveryResultFacts(evidence.result), scope = { ...key, generation: observed.generation, operationId: observed.operationId, attemptId: observed.attemptId };
      const nextExecution = job.desired === "stopped" ? { kind: "stopping", operationId: action.operationId, generation: observed.generation } as const :
        { kind: job.desired === "paused" ? "paused" : "idle" } as const;
      const adopted=await new JobOperations().adoptRecoveryResult(db, { ...scope, commandId });
      await this.jobs.transition(db, key.ownerId, key.jobId, { desired: job.desired, work: "implementing", execution: nextExecution });
      if(adopted.origin.kind==="native")await deliverCodingResult(db, scope);
      else await new JobLinkedResults().deliver(db,{...key,operationId:observed.operationId});
      await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3", [key.ownerId, key.jobId, card.cardId]);
      const event = await this.jobs.append(db, key.ownerId, key.jobId, "owner", { kind: "card_closed", cardId: card.cardId, version: card.version, resolution: "recovered" });
      const next = commandReceiptSchema.parse({ ...receipt, outcome: { kind: "applied", eventSequence: event.sequence } });
      await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2", [key.ownerId, commandId, codingJson.stringify(next)]);
      if((await db.query(`SELECT 1 FROM birbcrew_ts.job_operations operation JOIN birbcrew_ts.job_watch_cycles cycle ON cycle.cycle_id=operation.watch_cycle_id
        WHERE operation.owner_id=$1 AND operation.job_id=$2 AND operation.operation_id=$3 AND cycle.state='recovery_required'`,
      [key.ownerId,key.jobId,adopted.operationId])).rowCount)await this.closeRecoveredBatch(db,key,adopted,job.activeEpisode);
      return next;
    }
    if (action.disposition !== "retain_uncertainty_and_stop" || !card.dispositions.includes(action.disposition)) return reject("Disposition requires verified termination and result evidence");
    // This records consent, not termination. Keep any uncertain journal entry,
    // checkpoint, slot, and recovery execution state intact. For a remote
    // restore quarantine with no active execution or uncertain local work,
    // settle directly to stopped without touching remote GitHub objects.
    let nextWork: Job["work"] = job.work === "merged" || job.work === "closed_unmerged" ? job.work : "blocked";
    let nextExecution: Job["execution"] = job.execution;
    if (quarantine) {
      await db.query("UPDATE birbcrew_ts.job_restore_quarantines SET resolved_at=clock_timestamp(),resolution_command_id=$2 WHERE quarantine_id=$1 AND resolved_at IS NULL AND superseded_at IS NULL",
        [quarantine.record.quarantineId, commandId]);
      ({ nextWork, nextExecution } = await executionAfterQuarantine(db, key, quarantine));
    }
    await this.jobs.transition(db, key.ownerId, key.jobId, { desired: "stopped", work: nextWork, execution: nextExecution });
    await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3", [key.ownerId, key.jobId, card.cardId]);
    const event = await this.jobs.append(db, key.ownerId, key.jobId, "owner", { kind: "card_closed", cardId: card.cardId, version: card.version, resolution: "stopped" });
    await db.query(`UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}',$3::jsonb) WHERE owner_id=$1 AND job_id=$2
      AND command_id<>$4 AND receipt->'outcome'->>'kind'='admitted'`, [key.ownerId, key.jobId, codingJson.stringify({ kind: "rejected", reason: "Superseded by recovery Stop" }), commandId]);
    const next = commandReceiptSchema.parse({ ...receipt, outcome: { kind: "applied", eventSequence: event.sequence } });
    await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2", [key.ownerId, commandId, codingJson.stringify(next)]);
    if (quarantine) {
      // Cancel any generation-free authorized owner-linked child operations in
      // every applied quarantine Stop (including when reopening a local card) so
      // no authorized holding child is ever left behind.
      const operations = new JobOperations(), linkedResults = new JobLinkedResults();
      const { rows: unstartedLinked } = await db.query<{ operation_id: string; kind: string }>(
        `SELECT operation_id, state->>'kind' AS kind FROM birbcrew_ts.job_operations
         WHERE owner_id=$1 AND job_id=$2 AND origin_kind='owner_linked' AND generation IS NULL
           AND (state->>'kind'='authorized' OR (state->>'kind'='cancelled_unstarted' AND delivered_at IS NULL))
         ORDER BY created_at`, [key.ownerId, key.jobId]);
      for (const linked of unstartedLinked) {
        if (linked.kind === "authorized") {
          await operations.cancelLinked(db, { ...key, operationId: linked.operation_id, commandId });
        }
        await linkedResults.deliver(db, { ...key, operationId: linked.operation_id });
      }
      if (nextExecution.kind === "stopped") {
        await settleStoppedCheckpoint(db, key, job.activeEpisode, undefined, "restore_quarantine");
      }
    }
    if (quarantine && nextExecution.kind === "recovery_required") await this.open(db, key);
    return next;
  }
}
