import { randomUUID } from "node:crypto";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerPublicationGrantInspection, brokerPublicationOwnerAdoption, brokerPublicationOwnerInspection, brokerPublicationControlInspection } from "../../src/service/job-publication-grant-contract.ts";
import { syntheticPushReadback } from "./job-push-readback-fixture.ts";

/** Controlled grant metadata for binding and transaction failure tests only.
 * It proves neither committed owner consent nor real physical closure. */
export function syntheticPublicationGrant(input:{generation?:number}={}) {
  const {permission}=syntheticPushReadback();
  const original={...permission.original,generation:input.generation??permission.original.generation};
  const identity={installationId:permission.installationId,instanceId:permission.instanceId,policyDigest:"a".repeat(64)};
  const reviewedScope={version:1,identity,original,originalEvidenceDigest:permission.originalEvidenceDigest,
    closureDigest:"b".repeat(64),readerClosureDigest:"c".repeat(64),workspaceLeaseDigest:permission.workspaceLeaseDigest,noWritersDigest:"d".repeat(64)};
  const request={original,child:{operationId:randomUUID(),attemptId:randomUUID()},commandId:randomUUID(),scopeArtifactId:randomUUID(),scopeDigest:"e".repeat(64)};
  const body={...request,version:1,kind:"publication_recovery_grant",identity,preparedDigest:"f".repeat(64),cleanupDigest:"0".repeat(64),
    contentAnchor:"1".repeat(64),closedScopeDigest:canonicalDigest(reviewedScope),consentDigest:"2".repeat(64)};
  return {request,inspection:brokerPublicationGrantInspection.parse({version:1,grant:{...body,grantDigest:canonicalDigest(body)},reviewedScope})};
}

export function syntheticPublicationOwner() {
  const {inspection:{grant}}=syntheticPublicationGrant({generation:1});
  const adoption=brokerPublicationOwnerAdoption.parse({version:2,kind:"publication_owner",ownerId:grant.original.ownerId,jobId:grant.original.jobId,
    previousGeneration:grant.original.generation,adoptionId:randomUUID(),workerId:randomUUID(),child:grant.child,grantDigest:grant.grantDigest});
  return {adoption,inspection:brokerPublicationOwnerInspection.parse({version:2,adoption,identity:grant.identity,grant,
    ancestors:[{target:grant.original,grantDigest:grant.grantDigest}]})};
}

export function syntheticPublicationControl() {
  const {adoption,inspection:owner}=syntheticPublicationOwner();
  const scope={jobId:adoption.jobId,generation:adoption.previousGeneration+1};
  return {scope,inspection:brokerPublicationControlInspection.parse({version:2,kind:"publication_owner_control",scope,
    adoption,identity:owner.identity,grant:owner.grant})};
}
