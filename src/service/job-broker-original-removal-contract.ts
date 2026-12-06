import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerTarget } from "./job-broker-contract.ts";
import { brokerRemovalResources, brokerRemovalResourcesMatch, brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const publicationChainRemovalAuthority=z.strictObject({kind:z.literal("closed_publication_chain"),
  leaf:brokerTarget,chainDigest:digest,completionDigest:digest,acknowledgmentDigest:digest});

/** Private Root evidence. This schema does not authorize cleanup: the owner
 * must compare the exact attempt with its independently committed SQL ACK or
 * a fully acknowledged successful descendant, then pin the actual resources. */
export const brokerOriginalRemovalPlan = z.strictObject({ version: z.literal(1), target: brokerTarget, terminalDigest: digest,
  authority: z.discriminatedUnion("kind",[
    z.strictObject({ kind: z.literal("acknowledged"), completionDigest: digest, acknowledgmentDigest: digest }),
    publicationChainRemovalAuthority,
  ]),
  lease: brokerRemovalResources.shape.lease, handle: brokerRemovalResources.shape.handle, death: brokerRemovalResources.shape.death,
  pins: brokerRemovalResources.shape.pins, evidenceDigest: digest,
}).refine(({ evidenceDigest, ...value }) => evidenceDigest === canonicalDigest(value) &&
  Buffer.byteLength(JSON.stringify({ ...value, evidenceDigest })) <= brokerReadRemovalPolicy.planBytes &&
  value.handle.attemptId === value.target.attemptId && value.lease.jobId === value.target.jobId && brokerRemovalResourcesMatch(value) &&
  (value.authority.kind!=="closed_publication_chain" || value.authority.leaf.ownerId===value.target.ownerId &&
    value.authority.leaf.jobId===value.target.jobId && value.authority.leaf.operationId!==value.target.operationId &&
    value.authority.leaf.attemptId!==value.target.attemptId && value.authority.leaf.generation>value.target.generation));

export const brokerOriginalRemovalCertificate = z.strictObject({ version: z.literal(1), plan: brokerOriginalRemovalPlan,
  absent: z.strictObject({ scope: z.literal(true), home: z.literal(true), tmp: z.literal(true), output: z.literal(true) }), evidenceDigest: digest,
}).refine(({ evidenceDigest, ...value }) => evidenceDigest === canonicalDigest(value) &&
  Buffer.byteLength(JSON.stringify({ ...value, evidenceDigest })) <= brokerReadRemovalPolicy.physicalBytes);
