import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { brokerPublicationGrantRequest, brokerPublicationGrant } from "./job-publication-grant-contract.ts";
import { z } from "zod";
import type { PoolClient } from "pg";
import { canonical } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { JobStore } from "./job-store.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { publicationRenewalOfferCurrent } from "./job-publication-renewal-authority.ts";
import { commandReceiptSchema, jobActionSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { publicationRenewalScope } from "./job-publication-renewal-contract.ts";
import { publicationRenewalOriginal, preparePublicationRenewal, preparePublicationRenewalOffer } from "./job-publication-renewal.ts";

/** Derive frozen child material from one applied owner decision. SQL checks the
 * actual command, card, source and grant independently; this grants no start. */
export function publicationConsentPreparation(input: unknown) {
  const { original,scope,action,receipt } = z.strictObject({ original:publicationRenewalOriginal,
    scope:publicationRenewalScope,action:jobActionSchema,receipt:commandReceiptSchema }).parse(input);
  if(action.kind!=="resolveRecovery" || action.disposition!=="authorize_new_publication" || receipt.outcome.kind!=="applied" ||
    receipt.jobId!==scope.jobId || receipt.payloadDigest!==canonicalDigest(action) || action.operationId!==scope.predecessorOperationId ||
    action.scopeDigest!==canonicalDigest(scope) || canonicalDigest(preparePublicationRenewalOffer({original,child:scope.child,closed:scope.closed,root:scope.root}))!==canonicalDigest(scope))
    throw new Error("publication_consent_conflict");
  const decision=action.workflowApproval;
  if(scope.workflow.kind==="approval_required" ? decision.kind!=="approve" || decision.scopeDigest!==canonicalDigest(scope.workflow.scope) : decision.kind!=="not_required")
    throw new Error("publication_workflow_consent_conflict");
  switch(original.kind) {
    case "push_commit": {
      if(original.workflow.kind==="unchanged")return {prepared:preparePublicationRenewal({kind:original.kind,original,child:scope.child,workflow:original.workflow}),
        grant:{kind:"not_required" as const}};
      const workflow={kind:"approved" as const,scope:original.workflow.scope,grantId:action.cardId,commandId:receipt.commandId,receiptDigest:canonicalDigest(receipt)};
      return {prepared:preparePublicationRenewal({kind:original.kind,original,child:scope.child,workflow}),grant:{kind:"new_workflow_grant" as const,
        grantId:action.cardId,commandId:receipt.commandId,deviceId:receipt.deviceId,sourceEventSequence:receipt.outcome.eventSequence,
        scope:original.workflow.scope,scopeDigest:canonicalDigest(original.workflow.scope),receiptDigest:workflow.receiptDigest}};
    }
    case "create_draft_pr":return {prepared:preparePublicationRenewal({kind:original.kind,original,child:scope.child}),grant:{kind:"not_required" as const}};
    case "reply_to_pr":return {prepared:preparePublicationRenewal({kind:original.kind,original,child:scope.child}),grant:{kind:"not_required" as const}};
    default:{const exhaustive:never=original;return exhaustive;}
  }
}

/** One transaction owns applied receipt, fresh workflow consumption, child
 * intent and truthful original delivery. This class never contacts Root. */
export class JobPublicationConsent {
  async permissionRequest(db:PoolClient,input:unknown) {
    const value=z.strictObject({ownerId:z.string().min(1).max(256),jobId:z.uuid(),operationId:z.uuid()}).parse(input);
    const job=await new JobStore().get(db,value.ownerId,value.jobId,true);
    if(job.desired!=="running" || job.execution.kind!=="idle")throw new OperationRefused("operation_busy");
    const operations=new JobOperations(),child=await operations.get(db,{ownerId:value.ownerId,operationId:value.operationId});
    if(child.jobId!==value.jobId || child.origin.kind!=="owner_linked" || child.backend!=="broker" || child.generation!==null || child.state.kind!=="authorized")
      throw new OperationRefused("operation_conflict");
    const parent=await operations.get(db,{ownerId:value.ownerId,operationId:child.origin.predecessorOperationId});
    const request=brokerPublicationGrantRequest.parse({original:physicalStartTarget.strip().parse(parent),child:{operationId:child.operationId,attemptId:child.attemptId},
      commandId:child.origin.commandId,scopeArtifactId:child.origin.scopeArtifactId,scopeDigest:child.origin.scopeDigest});
    await db.query("SELECT birbcrew_ts.inspect_job_publication_grant($1::jsonb)",[request]);
    return request;
  }
  async savePermission(db:PoolClient,input:unknown) {
    const value=z.strictObject({ownerId:z.string().min(1).max(256),jobId:z.uuid(),operationId:z.uuid(),grant:brokerPublicationGrant}).parse(input);
    const request=await this.permissionRequest(db,{ownerId:value.ownerId,jobId:value.jobId,operationId:value.operationId});
    if(canonicalDigest(brokerPublicationGrantRequest.strip().parse(value.grant))!==canonicalDigest(request))throw new OperationRefused("operation_conflict");
    await db.query("UPDATE birbcrew_ts.job_operations SET linked_permission=$2 WHERE owner_id=$1 AND operation_id=$3",
      [value.ownerId,codingJson.stringify(value.grant),value.operationId]);
    await db.query("UPDATE birbcrew_ts.job_operations SET linked_successor_id=$2 WHERE owner_id=$1 AND operation_id=$3",
      [value.ownerId,value.operationId,request.original.operationId]);
    return value.grant;
  }
  async authorize(db:PoolClient,input:unknown) {
    const value=z.strictObject({ownerId:z.string().min(1).max(256),jobId:z.uuid(),commandId:z.uuid(),scopeArtifactId:z.uuid(),
      scopeDigest:z.string().regex(/^[a-f0-9]{64}$/)}).parse(input);
    await new JobStore().get(db,value.ownerId,value.jobId,true);
    const operations=new JobOperations();
    const {rows:[prior]}=await db.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND owner_command_id=$3",
      [value.ownerId,value.jobId,value.commandId]);
    if(prior) {
      const child=await operations.get(db,{ownerId:value.ownerId,operationId:prior.operation_id});
      if(child.origin.kind!=="owner_linked" || child.backend!=="broker" || child.origin.scopeArtifactId!==value.scopeArtifactId ||
        child.origin.scopeDigest!==value.scopeDigest)throw new OperationRefused("operation_conflict");
      return child;
    }
    const {rows:[command]}=await db.query("SELECT payload,receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3",
      [value.ownerId,value.jobId,value.commandId]);
    const action=jobActionSchema.parse(codingJson.read(command?.payload)),receipt=commandReceiptSchema.parse(codingJson.read(command?.receipt));
    if(action.kind!=="resolveRecovery" || action.disposition!=="authorize_new_publication" || action.scopeArtifactId!==value.scopeArtifactId ||
      action.scopeDigest!==value.scopeDigest || receipt.commandId!==value.commandId)throw new OperationRefused("operation_conflict");
    const {rows:[artifact]}=await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3",
      [value.ownerId,value.jobId,value.scopeArtifactId]);
    const scope=publicationRenewalScope.parse(codingJson.read(artifact?.body));
    if(scope.ownerId!==value.ownerId || scope.jobId!==value.jobId || scope.predecessorOperationId!==action.operationId ||
      canonicalDigest(scope)!==value.scopeDigest)throw new OperationRefused("operation_conflict");
    const parent=await operations.get(db,{ownerId:value.ownerId,operationId:scope.predecessorOperationId});
    if(!await publicationRenewalOfferCurrent(db,parent,scope))throw new OperationRefused("operation_conflict");
    const {prepared,grant}=publicationConsentPreparation({original:parent.prepared,scope,action,receipt});
    if(grant.kind==="new_workflow_grant") {
      await db.query(`INSERT INTO birbcrew_ts.job_workflow_grants(grant_id,owner_id,job_id,card_id,command_id,device_id,source_event_sequence,scope,scope_digest,receipt_digest)
        VALUES($1,$2,$3,$1,$4,$5,$6,$7,$8,$9)`,[grant.grantId,value.ownerId,value.jobId,grant.commandId,grant.deviceId,grant.sourceEventSequence,
        codingJson.stringify(grant.scope),grant.scopeDigest,grant.receiptDigest]);
      await db.query("UPDATE birbcrew_ts.job_workflow_grants SET consumed_by=$2 WHERE grant_id=$1",[grant.grantId,scope.child.operationId]);
    }
    await db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,kind,operation_id,attempt_id,generation,input,input_digest,state,
      origin_kind,owner_command_id,parent_operation_id,scope_artifact_id,scope_digest,cleanup_digest,backend,capability,prepared_json,physical_start_protocol)
      VALUES($1,$2,$3,$4,$5,$6,NULL,$7,$8,'{"kind":"authorized"}','owner_linked',$9,$10,$11,$12,$13,'broker','remote_write',$14,'sql_nonce_v1')`,
      [value.ownerId,value.jobId,parent.episodeId,parent.kind,scope.child.operationId,scope.child.attemptId,codingJson.stringify(parent.input),parent.inputDigest,
        value.commandId,parent.operationId,value.scopeArtifactId,value.scopeDigest,scope.cleanupDigest,canonical(prepared)]);
    return operations.get(db,{ownerId:value.ownerId,operationId:scope.child.operationId});
  }
}
