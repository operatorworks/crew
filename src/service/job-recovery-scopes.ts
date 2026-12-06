import { codingJson } from "./coding-json.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { codingToolRequest, jobArtifactSchema, linkedScopeOfferSchema } from "@birbcrew/client/contract";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { recoveryCleanupArtifact, cleanupRuntimeAttempts, recoveryCleanupPreparation } from "./job-recovery-cleanups.ts";
import { runtimeLinkedScope } from "./job-runtime-state.ts";

import { linkedScopeArtifact, runtimeLinkedScopeArtifact, duplicationWarning } from "./job-recovery-scope-schema.ts";

import { publicationRenewalScope } from "./job-publication-renewal-contract.ts";
import { publicationRenewalOriginal } from "./job-publication-renewal.ts";
import { publicationRenewalReview } from "./job-publication-renewal-review.ts";
import { publicationRenewalEligible, publicationRenewalOfferCurrent } from "./job-publication-renewal-authority.ts";

const key = codingJobKey.extend({artifactId:z.uuid()});

function preview(request:z.infer<typeof codingToolRequest>) {
  switch(request.kind) {
    case "read_publication_state":case "create_draft_pr":case "reply_to_pr":
    case "push_commit":case "commit_candidate":case "qualify_candidate":case "freeze_candidate":case "checkout_repository":case "read_github_issue":case "fetch_repository":throw new OperationRefused("operation_conflict");
    case "command":return `Run in ${request.cwd}:\n${request.command}`;
    case "write":return `${request.expectedDigest===null ? "Create" : "Replace if unchanged"}: ${request.path}`;
    case "patch":return `Apply the shown exact replacement if unchanged: ${request.path}`;
    case "read":return `Read: ${request.path}`;
    case "list":return `List: ${request.path}`;
    case "search":return `Search in: ${request.path}`;
    default:{const exhaustive:never=request;return exhaustive;}
  }
}
function runtimeProjection(artifactId:string,body:z.infer<typeof runtimeLinkedScopeArtifact>) {
  const scopeDigest=canonicalDigest(body),text=preview(body.request),originalBytes=Buffer.byteLength(text);
  let shown=text;
  if(originalBytes>4096) {
    const points=Array.from(text);let keep=points.length;
    do {keep=Math.floor(keep/2);shown=points.slice(0,Math.ceil(keep/2)).join("")+"\n[preview truncated]\n"+points.slice(-Math.floor(keep/2)).join("");} while(Buffer.byteLength(shown)>4096);
  }
  return {artifactId,scopeDigest,body,offer:linkedScopeOfferSchema.parse({kind:"available",artifactId,scopeDigest,preview:shown,originalBytes,truncated:shown!==text}),
    artifact:jobArtifactSchema.parse({kind:"recovery_scope",artifactId,jobId:body.jobId,operationId:body.predecessorOperationId,scopeDigest,
      content:body.warning,originalBytes:Buffer.byteLength(body.warning),truncated:false,treeDigest:null,request:body.request})};
}

/** Immutable reference data. Creating or reading a scope never applies owner
 * consent, changes an operation, acquires a slot, or dispatches a tool. */
export class JobRecoveryScopes {
  async current(db:PoolClient,operation:Awaited<ReturnType<JobOperations["get"]>>) {
    if(operation.backend==="broker")return this.currentPublication(db,operation);
    if(operation.backend!=="runtime" || operation.state.kind!=="uncertain" || operation.delivered || operation.generation===null)return null;
    const {rows}=await db.query(`SELECT artifact_id,body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2
      AND body->>'kind'='linked_operation_scope' AND body->>'predecessorOperationId'=$3 ORDER BY artifact_id`,[operation.ownerId,operation.jobId,operation.operationId]);
    const candidates=[];
    for(const row of rows) {
      const body=linkedScopeArtifact.parse(codingJson.read(row.body));
      if(body.version!==1 || body.ownerId!==operation.ownerId || body.jobId!==operation.jobId || body.request.kind!==operation.kind)throw new OperationRefused("operation_conflict");
      if(body.inputDigest!==operation.inputDigest || body.physicalScope.generation!==operation.generation || body.physicalScope.attemptId!==operation.attemptId)continue;
      const {rowCount}=await db.query(`SELECT 1 FROM birbcrew_ts.job_recovery_cleanups c JOIN birbcrew_ts.job_executions e
        ON e.owner_id=c.owner_id AND e.job_id=c.job_id AND e.generation=c.generation AND e.worker_id=c.worker_id AND e.state->'cleanup'=c.record
        JOIN birbcrew_ts.job_execution_authority a ON a.job_id=e.job_id AND a.generation=e.generation AND a.phase='quiesced'
        WHERE c.owner_id=$1 AND c.job_id=$2 AND c.record->>'cleanupDigest'=$3 AND e.state->>'kind'='released'
          AND c.record->>'installationId'=$4`,[operation.ownerId,operation.jobId,body.cleanupDigest,body.physicalScope.installationId]);
      if(rowCount)candidates.push(runtimeProjection(z.uuid().parse(row.artifact_id),body));
    }
    if(candidates.length>1)throw new OperationRefused("operation_conflict");
    return candidates[0]??null;
  }
  async get(db:PoolClient,input:unknown) {
    const value=key.parse(input);
    const {rows:[row]}=await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3",[value.ownerId,value.jobId,value.artifactId]);
    if(!row)throw new OperationRefused("not_found");
    const body=linkedScopeArtifact.parse(codingJson.read(row.body));
    if(body.ownerId!==value.ownerId || body.jobId!==value.jobId)throw new OperationRefused("operation_conflict");
    return body.version===1 ? runtimeProjection(value.artifactId,body) : this.publicationProjection(db,value.artifactId,body);
  }
  async record(db:PoolClient,input:unknown) {
    const value=codingJobKey.extend({installationId:z.uuid(),observation:runtimeLinkedScope}).parse(input);
    const job=await new JobStore().get(db,value.ownerId,value.jobId,true),observed=value.observation;
    if(job.desired==="stopped" || job.execution.kind!=="recovery_required" || job.execution.operationId!==observed.operationId ||
      observed.jobId!==value.jobId || observed.installationId!==value.installationId)throw new OperationRefused("operation_conflict");
    const operation=await new JobOperations().get(db,{ownerId:value.ownerId,operationId:observed.operationId});
    if(operation.jobId!==value.jobId || operation.state.kind!=="uncertain" || operation.delivered || operation.generation!==observed.generation || operation.attemptId!==observed.attemptId || operation.inputDigest!==observed.inputDigest)throw new OperationRefused("operation_conflict");
    const request=codingToolRequest.parse(operation.input);
    if(request.kind!==operation.kind)throw new OperationRefused("operation_conflict");
    const {rows:[released]}=await db.query(`SELECT c.record FROM birbcrew_ts.job_executions e JOIN birbcrew_ts.job_recovery_cleanups c
      ON c.owner_id=e.owner_id AND c.job_id=e.job_id AND c.generation=e.generation AND c.worker_id=e.worker_id AND c.record=e.state->'cleanup'
      JOIN birbcrew_ts.job_execution_authority a ON a.job_id=e.job_id AND a.generation=e.generation AND a.phase='quiesced'
      WHERE e.owner_id=$1 AND e.job_id=$2 AND e.state->>'kind'='released' ORDER BY e.generation DESC LIMIT 1`,[value.ownerId,value.jobId]);
    if(!released)throw new OperationRefused("recovery_required");
    const cleanup=recoveryCleanupPreparation.parse(released.record);
    if(cleanup.installationId!==value.installationId || cleanup.generation<observed.generation)throw new OperationRefused("operation_conflict");
    const {rows:[row]}=await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3",[value.ownerId,value.jobId,cleanup.attemptsArtifactId]);
    const enumeration=recoveryCleanupArtifact.parse(codingJson.read(row?.body)),attempt=cleanupRuntimeAttempts(enumeration).find(attempt=>attempt.operationId===operation.operationId);
    if(canonicalDigest(enumeration)!==cleanup.attemptsDigest || enumeration.ownerId!==cleanup.ownerId || enumeration.jobId!==cleanup.jobId ||
      enumeration.generation!==cleanup.generation || enumeration.workerId!==cleanup.workerId || enumeration.installationId!==cleanup.installationId ||
      !attempt || attempt.jobId!==operation.jobId || attempt.generation!==operation.generation || attempt.attemptId!==operation.attemptId ||
      attempt.inputDigest!==operation.inputDigest || attempt.toolKind!==operation.kind || attempt.containerName!==`crew-attempt-${operation.attemptId}` ||
      attempt.phase.kind!=="uncertain" || !attempt.phase.termination ||
      canonicalDigest(attempt.phase.termination)!==observed.terminationDigest)throw new OperationRefused("operation_conflict");
    const body=runtimeLinkedScopeArtifact.parse({kind:"linked_operation_scope",version:1,ownerId:value.ownerId,jobId:value.jobId,
      predecessorOperationId:operation.operationId,request,inputDigest:operation.inputDigest,cleanupDigest:cleanup.cleanupDigest,
      physicalScope:observed,warning:duplicationWarning});
    const {rows:prior}=await db.query(`SELECT artifact_id,body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2
      AND body->>'kind'='linked_operation_scope' AND body->>'predecessorOperationId'=$3`,[value.ownerId,value.jobId,operation.operationId]);
    const same=prior.find(row=>canonical(codingJson.read(row.body))===canonical(body));
    if(same)return runtimeProjection(z.uuid().parse(same.artifact_id),body);
    const artifactId=randomUUID();
    await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",[value.ownerId,value.jobId,artifactId,codingJson.stringify(body)]);
    return runtimeProjection(artifactId,body);
  }
  private async publicationProjection(db: PoolClient, artifactId: string, body: z.infer<typeof publicationRenewalScope>) {
    const operations = new JobOperations(), parent = await operations.get(db,{ownerId:body.ownerId,operationId:body.predecessorOperationId});
    const original = publicationRenewalOriginal.parse(parent.prepared);
    if (parent.jobId!==body.jobId) throw new OperationRefused("operation_conflict");
    const observation = original.kind === "push_commit" ? null :
      (await operations.get(db,{ownerId:body.ownerId,operationId:original.observation.producer.operationId})).state;
    const review = publicationRenewalReview({original,scope:body,observation}), scopeDigest=canonicalDigest(body);
    const label = body.operationKind === "push_commit" ? "Push the saved commit" : body.operationKind === "create_draft_pr" ? "Create a separate draft pull request" : "Post a separate PR reply";
    const preview = `${label} for ${review.repository.owner}/${review.repository.name}. Review the complete saved publication before consenting.`;
    return {artifactId,scopeDigest,body,offer:linkedScopeOfferSchema.parse({kind:"publication_available",artifactId,scopeDigest,
      preview,originalBytes:Buffer.byteLength(preview),truncated:false}),artifact:jobArtifactSchema.parse({kind:"publication_recovery_scope",
      artifactId,jobId:body.jobId,operationId:body.predecessorOperationId,scopeDigest,content:body.warning,
      originalBytes:Buffer.byteLength(body.warning),truncated:false,treeDigest:null,review})};
  }
  private async currentPublication(db: PoolClient, operation: Awaited<ReturnType<JobOperations["get"]>>) {
    if(!publicationRenewalEligible(operation) || operation.state.kind!=="uncertain" || operation.delivered)return null;
    const {rows}=await db.query(`SELECT artifact_id,body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2
      AND body->>'kind'='linked_operation_scope' AND body->>'version'='2' AND body->>'predecessorOperationId'=$3 ORDER BY artifact_id`,
      [operation.ownerId,operation.jobId,operation.operationId]);
    const current=[];
    for(const row of rows) {
      const body=publicationRenewalScope.parse(codingJson.read(row.body));
      if(body.ownerId!==operation.ownerId || body.jobId!==operation.jobId)throw new OperationRefused("operation_conflict");
      if(await publicationRenewalOfferCurrent(db,operation,body))current.push(await this.publicationProjection(db,z.uuid().parse(row.artifact_id),body));
    }
    if(current.length>1)throw new OperationRefused("operation_conflict");
    return current[0]??null;
  }
  async recordPublication(db: PoolClient,input: unknown) {
    const body=publicationRenewalScope.parse(input);
    await new JobStore().get(db,body.ownerId,body.jobId,true);
    const operation=await new JobOperations().get(db,{ownerId:body.ownerId,operationId:body.predecessorOperationId});
    const prior=await this.currentPublication(db,operation);
    if(prior) {
      if(canonicalDigest(prior.body.root)!==canonicalDigest(body.root))throw new OperationRefused("operation_conflict");
      return prior;
    }
    if(!await publicationRenewalOfferCurrent(db,operation,body))throw new OperationRefused("operation_conflict");
    const artifactId=randomUUID();
    await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",[body.ownerId,body.jobId,artifactId,codingJson.stringify(body)]);
    return this.publicationProjection(db,artifactId,body);
  }

}
