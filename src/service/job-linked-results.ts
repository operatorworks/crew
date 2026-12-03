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
const bodySchema=target.extend({kind:z.literal("linked_operation_outcome"),episodeId:z.uuid(),attemptId:z.uuid(),predecessorOperationId:z.uuid(),
  consentCommandId:z.uuid(),scopeDigest:z.string().regex(/^[a-f0-9]{64}$/),resultDigest:z.string().regex(/^[a-f0-9]{64}$/),outcome:z.strictObject({kind:z.literal("completed"),result:operationResult,exit:runtimeExit})})
  .refine(value=>canonicalDigest(value.outcome.result)===value.resultDigest);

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
    if(saved.jobId!==value.jobId || saved.origin.kind!=="owner_linked" || saved.generation===null || saved.state.kind!=="completed")throw new OperationRefused("operation_conflict");
    const body=bodySchema.parse({...value,kind:"linked_operation_outcome",episodeId:saved.episodeId,attemptId:saved.attemptId,
      predecessorOperationId:saved.origin.predecessorOperationId,consentCommandId:saved.origin.commandId,scopeDigest:saved.origin.scopeDigest,
      resultDigest:canonicalDigest(saved.state.result),outcome:{kind:"completed",result:saved.state.result,exit:saved.state.exit}});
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
      timestamp:Date.parse(saved.state.exit.finishedAt),outcome:{kind:"completed",result:saved.state.result,resultArtifactId:artifactId}});
    const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,saved.episodeId]);
    const checkpoint=parseCodingCheckpoint(codingJson.read(episode?.checkpoint)),next=appendCodingReference(checkpoint,reference);
    if(saved.delivered) {
      if(canonical(checkpoint)!==canonical(next))throw new OperationRefused("operation_conflict");
      return {artifactId,reference,checkpoint};
    }
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,saved.episodeId,codingJson.stringify(next)]);
    await operations.delivered(db,{...value,generation:saved.generation,attemptId:saved.attemptId});
    await jobs.append(db,value.ownerId,value.jobId,"tool",{kind:"artifact",artifactId});
    return {artifactId,reference,checkpoint:next};
  }
}
