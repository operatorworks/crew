import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerWatchTarget, brokerWatchClaim } from "./job-watch-broker-contract.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { githubWatchCollectionInput } from "./job-github-watch-contract.ts";
import { jobWatchRegistration } from "./job-watch-contract.ts";

const digest=z.string().regex(/^[a-f0-9]{64}$/),timestamp=z.iso.datetime();
export const brokerWatchInspectionRequest=z.strictObject({target:brokerWatchTarget,identity:brokerRegistryIdentity});
export const brokerWatchInspection=brokerWatchInspectionRequest.extend({state:z.enum(["reserved","applied","discarded"]),
  request:githubWatchCollectionInput.nullable(),cacheDigest:digest,registration:jobWatchRegistration,startEligible:z.boolean(),
  claim:brokerWatchClaim.nullable(),claimedAt:timestamp.nullable(),observationDigest:digest.nullable(),acknowledgedRetirementDigest:digest.nullable(),
  retirement:z.strictObject({certificateDigest:digest,retiredAt:timestamp}).nullable()}).refine(value=>
  value.target.ownerId===value.registration.ownerId && value.target.jobId===value.registration.jobId &&
  canonicalDigest(value.registration)===value.target.registrationDigest &&
  (value.state==="reserved")===(value.request!==null) && (value.claim!==null)===(value.claimedAt!==null) &&
  (value.retirement===null || value.claim!==null) && (value.state!=="applied" || value.observationDigest!==null) &&
  (!value.startEligible || value.state==="reserved") &&
  (value.request===null || (canonicalDigest(value.request)===value.target.requestDigest && canonicalDigest(value.request.cache)===value.cacheDigest &&
    canonicalDigest(value.request.binding)===canonicalDigest(value.registration.binding))) &&
  (value.claim===null || canonicalDigest(value.claim.target)===canonicalDigest(value.target)));
export const brokerWatchStartDecision=z.strictObject({kind:z.enum(["claimed","spent"]),claim:brokerWatchClaim,claimedAt:timestamp});
export const brokerWatchRetirementRequest=z.strictObject({claim:brokerWatchClaim,certificateDigest:digest,acknowledgmentDigest:digest.nullable()});
