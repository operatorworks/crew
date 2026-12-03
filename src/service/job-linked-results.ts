import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { jobArtifactSchema, artifactIdSchema } from "@birbcrew/client/contract";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { JobOperations, OperationRefused, operationResult } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { runtimeExit } from "./job-runtime-state.ts";
import { appendCodingReference, parseCodingCheckpoint } from "./pi-coding-state.ts";
import { createCodingReference } from "./pi-coding-references.ts";

const target=codingJobKey.extend({operationId:z.uuid()});
const bodyFields=target.extend({kind:z.literal("linked_operation_outcome"),episodeId:z.uuid(),attemptId:z.uuid(),predecessorOperationId:z.uuid(),
  consentCommandId:z.uuid(),scopeDigest:z.string().regex(/^[a-f0-9]{64}$/)});
const completedBody=bodyFields.extend({resultDigest:z.string().regex(/^[a-f0-9]{64}$/),outcome:z.strictObject({kind:z.literal("completed"),result:operationResult,exit:runtimeExit})})
  .refine(value=>canonicalDigest(value.outcome.result)===value.resultDigest);
const cancelledBody=bodyFields.extend({outcome:z.strictObject({kind:z.literal("not_dispatched"),reason:z.literal("owner_stop"),commandId:z.uuid(),cancelledAt:z.iso.datetime()})});
const retention=z.strictObject({kind:z.literal("retained_unknown"),retentionCommandId:z.uuid(),successorOperationId:z.uuid(),
  scopeArtifactId:z.uuid(),scopeDigest:z.string().regex(/^[a-f0-9]{64}$/),cleanupDigest:z.string().regex(/^[a-f0-9]{64}$/),retainedAt:z.iso.datetime()});
const retainedBody=bodyFields.extend({outcome:retention.extend({evidenceDigest:z.string().regex(/^[a-f0-9]{64}$/)})})
  .refine(value=>{const {evidenceDigest,...evidence}=value.outcome;return canonicalDigest(evidence)===evidenceDigest;});
const bodySchema=z.union([completedBody,cancelledBody,retainedBody]);

/** Full immutable outcome plus its real SDK custom reference. No Native call
 * or owner message is invented for an operation that the owner authorized. */
export class JobLinkedResults {
  async get(db:PoolClient,input:unknown) {
    const value=codingJobKey.extend({artifactId:z.uuid()}).parse(input);
    const {rows:[row]}=await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3",[value.ownerId,value.jobId,value.artifactId]);
    if(!row)throw new OperationRefused("not_found");
    const body=bodySchema.parse(codingJson.read(row.body));
    if(body.ownerId!==value.ownerId || body.jobId!==value.jobId)throw new OperationRefused("operation_conflict");
    const content=canonical(body);
    return {body,artifact:jobArtifactSchema.parse({kind:"log",artifactId:value.artifactId,jobId:value.jobId,operationId:body.operationId,
      content,originalBytes:Buffer.byteLength(content),truncated:false,treeDigest:null})};
  }
  async deliver(db:PoolClient,input:unknown) {
    const value=target.parse(input),jobs=new JobStore(),operations=new JobOperations();
    await jobs.get(db,value.ownerId,value.jobId,true);
    const saved=await operations.get(db,{ownerId:value.ownerId,operationId:value.operationId});
    if(saved.jobId!==value.jobId || saved.origin.kind!=="owner_linked")throw new OperationRefused("operation_conflict");
    const identity={...value,kind:"linked_operation_outcome",episodeId:saved.episodeId,attemptId:saved.attemptId,
      predecessorOperationId:saved.origin.predecessorOperationId,consentCommandId:saved.origin.commandId,scopeDigest:saved.origin.scopeDigest};
    const state=saved.state;
    let body:z.infer<typeof bodySchema>|null=state.kind==="completed" ? completedBody.parse({...identity,resultDigest:canonicalDigest(state.result),outcome:{kind:"completed",result:state.result,exit:state.exit}}) :
      state.kind==="cancelled_unstarted" ? cancelledBody.parse({...identity,outcome:{kind:"not_dispatched",reason:"owner_stop",commandId:state.commandId,cancelledAt:state.cancelledAt}}) : null;
    if(state.kind==="uncertain") {
      const {rows:[successor]}=await db.query(`SELECT operation_id,created_at FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2
        AND parent_operation_id=$3 AND origin_kind='owner_linked'`,[value.ownerId,value.jobId,value.operationId]);
      if(!successor)throw new OperationRefused("recovery_required");
      const child=await operations.get(db,{ownerId:value.ownerId,operationId:successor.operation_id});
      if(child.origin.kind!=="owner_linked")throw new OperationRefused("operation_conflict");
      const evidence=retention.parse({kind:"retained_unknown",retentionCommandId:child.origin.commandId,successorOperationId:child.operationId,
        scopeArtifactId:child.origin.scopeArtifactId,scopeDigest:child.origin.scopeDigest,cleanupDigest:child.origin.cleanupDigest,
        retainedAt:z.coerce.date().parse(successor.created_at).toISOString()});
      body=retainedBody.parse({...identity,outcome:{...evidence,evidenceDigest:canonicalDigest(evidence)}});
    }
    if(!body)throw new OperationRefused("operation_conflict");
    const {rows:[row]}=await db.query("SELECT linked_outcome_artifact_id FROM birbcrew_ts.job_operations WHERE operation_id=$1",[saved.operationId]);
    const artifactId=artifactIdSchema.parse(row.linked_outcome_artifact_id??randomUUID());
    if(row.linked_outcome_artifact_id) {
      if(canonical((await this.get(db,{ownerId:value.ownerId,jobId:value.jobId,artifactId})).body)!==canonical(body))throw new OperationRefused("operation_conflict");
    } else {
      await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",[value.ownerId,value.jobId,artifactId,codingJson.stringify(body)]);
      await db.query("UPDATE birbcrew_ts.job_operations SET linked_outcome_artifact_id=$2 WHERE operation_id=$1",[saved.operationId,artifactId]);
    }
    const reference=createCodingReference({jobId:value.jobId,operationId:value.operationId,episodeId:saved.episodeId,attemptId:saved.attemptId,
      predecessorOperationId:saved.origin.predecessorOperationId,consentCommandId:saved.origin.commandId,scopeDigest:saved.origin.scopeDigest,
      timestamp:Date.parse(body.outcome.kind==="completed" ? body.outcome.exit.finishedAt : body.outcome.kind==="not_dispatched" ? body.outcome.cancelledAt : body.outcome.retainedAt),
      outcome:body.outcome.kind==="completed" ? {kind:"completed",result:body.outcome.result,resultArtifactId:artifactId} :
        body.outcome.kind==="not_dispatched" ? {kind:"not_dispatched",reason:"owner_stop"} : {kind:"retained_unknown",evidenceDigest:body.outcome.evidenceDigest}});
    const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,saved.episodeId]);
    const checkpoint=parseCodingCheckpoint(codingJson.read(episode?.checkpoint)),next=appendCodingReference(checkpoint,reference);
    if(saved.delivered) {
      if(canonical(checkpoint)!==canonical(next))throw new OperationRefused("operation_conflict");
      return {artifactId,reference,checkpoint};
    }
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,saved.episodeId,codingJson.stringify(next)]);
    await operations.deliveredLinked(db,value);
    await jobs.append(db,value.ownerId,value.jobId,"tool",{kind:"artifact",artifactId});
    return {artifactId,reference,checkpoint:next};
  }
}
