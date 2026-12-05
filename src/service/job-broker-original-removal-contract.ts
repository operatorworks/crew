import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerTarget } from "./job-broker-contract.ts";
import { brokerRemovalResources, brokerRemovalResourcesMatch, brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);

/** Private Root evidence. This schema does not authorize cleanup: the owner
 * must still compare its exact retired attempt with independently committed
 * SQL completion/ACK and pin the actual resources before persisting a plan. */
export const brokerOriginalRemovalPlan = z.strictObject({ version: z.literal(1), target: brokerTarget, terminalDigest: digest,
  authority: z.strictObject({ kind: z.literal("acknowledged"), completionDigest: digest, acknowledgmentDigest: digest }),
  lease: brokerRemovalResources.shape.lease, handle: brokerRemovalResources.shape.handle, death: brokerRemovalResources.shape.death,
  pins: brokerRemovalResources.shape.pins, evidenceDigest: digest,
}).refine(({ evidenceDigest, ...value }) => evidenceDigest === canonicalDigest(value) &&
  Buffer.byteLength(JSON.stringify({ ...value, evidenceDigest })) <= brokerReadRemovalPolicy.planBytes &&
  value.handle.attemptId === value.target.attemptId && value.lease.jobId === value.target.jobId && brokerRemovalResourcesMatch(value));

export const brokerOriginalRemovalCertificate = z.strictObject({ version: z.literal(1), plan: brokerOriginalRemovalPlan,
  absent: z.strictObject({ scope: z.literal(true), home: z.literal(true), tmp: z.literal(true), output: z.literal(true) }), evidenceDigest: digest,
}).refine(({ evidenceDigest, ...value }) => evidenceDigest === canonicalDigest(value) &&
  Buffer.byteLength(JSON.stringify({ ...value, evidenceDigest })) <= brokerReadRemovalPolicy.physicalBytes);
