import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { pushReadTarget } from "./job-publication-readback-contract.ts";
import { brokerPublicationClosedScope, publicationRenewalChild } from "./job-publication-renewal-contract.ts";

const digest=z.string().regex(/^[a-f0-9]{64}$/),uuid=z.uuid().overwrite(value=>value.toLowerCase());
export const brokerPublicationGrantRequest=z.strictObject({original:pushReadTarget.shape.original,child:publicationRenewalChild,
  commandId:uuid,scopeArtifactId:uuid,scopeDigest:digest});
/** Persisted on the retained original. No future generation, gate nonce,
 * credential, full preparation or ancestor list belongs in this grant. */
export const brokerPublicationGrant=z.strictObject({...brokerPublicationGrantRequest.shape,version:z.literal(1),
  kind:z.literal("publication_recovery_grant"),identity:brokerRegistryIdentity,preparedDigest:digest,
  cleanupDigest:digest,contentAnchor:digest,closedScopeDigest:digest,consentDigest:digest,grantDigest:digest,
}).refine(({grantDigest,...body})=>grantDigest===canonicalDigest(body) &&
  [body.child.operationId,body.child.attemptId].every(id=>id!==body.original.operationId && id!==body.original.attemptId) &&
  Buffer.byteLength(JSON.stringify({...body,grantDigest}))<=8192);
export const brokerPublicationGrantInspection=z.strictObject({version:z.literal(1),grant:brokerPublicationGrant,reviewedScope:brokerPublicationClosedScope})
  .refine(value=>canonicalDigest(value.reviewedScope)===value.grant.closedScopeDigest &&
    canonicalDigest(value.reviewedScope.identity)===canonicalDigest(value.grant.identity) &&
    canonicalDigest(value.reviewedScope.original)===canonicalDigest(value.grant.original));

/** The existing adopt surface gains an explicit owner variant. The runtime
 * and allocator still receive their unchanged ordinary adoption request. */
export const brokerPublicationOwnerAdoption=z.strictObject({version:z.literal(2),kind:z.literal("publication_owner"),
  ownerId:pushReadTarget.shape.original.shape.ownerId,jobId:uuid,previousGeneration:z.int().positive().max(Number.MAX_SAFE_INTEGER-1),
  adoptionId:uuid,workerId:uuid,child:publicationRenewalChild,grantDigest:digest});
export const brokerPublicationOwnerInspection=z.strictObject({version:z.literal(2),adoption:brokerPublicationOwnerAdoption,
  identity:brokerRegistryIdentity,grant:brokerPublicationGrant,
  ancestors:z.array(z.strictObject({target:pushReadTarget.shape.original,grantDigest:digest})).min(1).max(4095),
}).refine(value=>value.adoption.ownerId===value.grant.original.ownerId && value.adoption.jobId===value.grant.original.jobId &&
  canonicalDigest(value.adoption.child)===canonicalDigest(value.grant.child) && value.adoption.grantDigest===value.grant.grantDigest &&
  canonicalDigest(value.identity)===canonicalDigest(value.grant.identity) &&
  new Set(value.ancestors.map(value=>value.target.operationId)).size===value.ancestors.length &&
  value.ancestors.every(ancestor=>ancestor.target.ownerId===value.adoption.ownerId && ancestor.target.jobId===value.adoption.jobId) &&
  value.ancestors.at(-1)?.grantDigest===value.grant.grantDigest &&
  canonicalDigest(value.ancestors.at(-1)?.target)===canonicalDigest(value.grant.original));

/** Historical exact-chain fact. It cannot replace current named execution or
 * physical absence checks and is never persisted as a settlement cache. */
export const brokerPublicationChainInspection=z.strictObject({version:z.literal(1),identity:brokerRegistryIdentity,
  selected:pushReadTarget.shape.original,ancestors:brokerPublicationOwnerInspection.shape.ancestors,
  leaf:pushReadTarget.shape.original,completionDigest:digest,acknowledgmentDigest:digest,
}).refine(value=>value.ancestors.some(ancestor=>canonicalDigest(ancestor.target)===canonicalDigest(value.selected)) &&
  new Set(value.ancestors.map(ancestor=>ancestor.target.operationId)).size===value.ancestors.length &&
  value.ancestors.every(ancestor=>ancestor.target.ownerId===value.selected.ownerId && ancestor.target.jobId===value.selected.jobId && ancestor.target.operationId!==value.leaf.operationId) &&
  value.leaf.ownerId===value.selected.ownerId && value.leaf.jobId===value.selected.jobId);

/** Reduction only: the actual committed owner slot can be sealed after a
 * partial adoption even when Pause/Stop makes active adoption ineligible. */
export const brokerPublicationControlInspection=z.strictObject({version:z.literal(2),kind:z.literal("publication_owner_control"),
  scope:z.strictObject({jobId:uuid,generation:z.int().positive().max(Number.MAX_SAFE_INTEGER)}),
  adoption:brokerPublicationOwnerAdoption,identity:brokerRegistryIdentity,grant:brokerPublicationGrant,
}).refine(value=>value.scope.jobId===value.adoption.jobId && value.scope.generation===value.adoption.previousGeneration+1 &&
  value.adoption.ownerId===value.grant.original.ownerId && value.adoption.jobId===value.grant.original.jobId &&
  canonicalDigest(value.adoption.child)===canonicalDigest(value.grant.child) && value.adoption.grantDigest===value.grant.grantDigest &&
  canonicalDigest(value.identity)===canonicalDigest(value.grant.identity));
