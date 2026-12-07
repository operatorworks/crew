import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerWatchTarget } from "./job-watch-broker-contract.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { brokerRemovalResources,brokerRemovalResourcesMatch,brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";

import { brokerWatchUnclaimedRemovalPlan,brokerWatchUnclaimedRemovalCertificate } from "./job-watch-unclaimed-removal-contract.ts";

const digest=z.string().regex(/^[a-f0-9]{64}$/);
export const brokerWatchUnclaimedCancellationReceipt=z.strictObject({version:z.literal(1),kind:z.literal("unclaimed_cancelled"),
  target:brokerWatchTarget,identity:brokerRegistryIdentity,state:z.literal("discarded")});
export const brokerWatchRemovalAuthority=z.strictObject({inspectionDigest:digest,acknowledgmentDigest:digest.nullable(),claimDigest:digest.nullable()});
export const brokerWatchStartedRemovalPlan=z.strictObject({version:z.literal(1),target:brokerWatchTarget,terminalDigest:digest,
  authority:brokerWatchRemovalAuthority,...brokerRemovalResources.shape,evidenceDigest:digest}).refine(({evidenceDigest,...value})=>
    evidenceDigest===canonicalDigest(value) && Buffer.byteLength(JSON.stringify({...value,evidenceDigest}))<=brokerReadRemovalPolicy.planBytes &&
    value.handle.attemptId===value.target.readId && value.handle.views.mode==="read_only" && value.lease.jobId===value.target.jobId && brokerRemovalResourcesMatch(value));
export const brokerWatchStartedRemovalCertificate=z.strictObject({version:z.literal(1),plan:brokerWatchStartedRemovalPlan,
  absent:z.strictObject({scope:z.literal(true),home:z.literal(true),tmp:z.literal(true),output:z.literal(true)}),evidenceDigest:digest})
  .refine(({evidenceDigest,...value})=>evidenceDigest===canonicalDigest(value));
export const brokerWatchRemovalPlan=z.union([brokerWatchStartedRemovalPlan,brokerWatchUnclaimedRemovalPlan]);
export const brokerWatchRemovalCertificate=z.union([brokerWatchStartedRemovalCertificate,brokerWatchUnclaimedRemovalCertificate]);
export const brokerWatchPhysicalRemoval=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("removing"),plan:brokerWatchRemovalPlan}),
  z.strictObject({kind:z.literal("removed"),certificate:brokerWatchRemovalCertificate}),
]).refine(value=>Buffer.byteLength(JSON.stringify(value))<=brokerReadRemovalPolicy.physicalBytes);
