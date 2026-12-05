import { z } from "zod";
import { publicationToolRequests, qualificationCheckSchema, utf8Text } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartTarget, physicalStartReceipt } from "./job-physical-start-contract.ts";
import { runtimeQualificationDispatch } from "./job-qualification-contract.ts";
import { commandProgressFrame } from "./job-tool-progress-protocol.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const target = physicalStartTarget.extend({ backend: z.literal("runtime") });
const runRequest = publicationToolRequests.qualify_candidate.extend({ check: qualificationCheckSchema.options[0] });
export const qualificationWorkerInput = runtimeQualificationDispatch.safeExtend({ version: z.literal(1), kind: z.literal("qualify_candidate"),
  nonce: digest, request: runRequest });
export const qualificationWorkerPermit = z.strictObject({ version: z.literal(1), target, containerId: digest, start: physicalStartReceipt });
export const checkedQualificationWorkerInput = z.strictObject({ input: qualificationWorkerInput, permit: qualificationWorkerPermit }).refine(value => {
  const { input, permit } = value, identity = input.prepared.source.read.expectedIdentity;
  return canonicalDigest(target.strip().parse(input)) === canonicalDigest(permit.target) &&
    canonicalDigest(target.strip().parse(permit.start)) === canonicalDigest(permit.target) && permit.start.nonce === input.nonce &&
    permit.start.installationId === identity.installationId && permit.start.instanceId === identity.instanceId;
});
export const qualificationCommandResult = z.strictObject({ kind: z.literal("command"), purpose: z.literal("test"),
  exitCode: z.int().min(0).max(255).nullable(), signal: utf8Text(128).nullable(), timedOut: z.boolean(),
  stdout: commandProgressFrame.shape.stdout, stderr: commandProgressFrame.shape.stderr })
  .refine(value => (value.exitCode === null) !== (value.signal === null) && Buffer.byteLength(JSON.stringify(value)) <= 32768);
export const qualificationWorkerOutput = z.strictObject({ version: z.literal(1), kind: z.literal("qualify_candidate"), target,
  nonce: digest, containerId: digest, startDigest: digest, command: qualificationCommandResult })
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 32768);
export function qualificationWorkerResult(value: z.infer<typeof checkedQualificationWorkerInput>, command: unknown) {
  return qualificationWorkerOutput.parse({ version: 1, kind: "qualify_candidate", target: value.permit.target, nonce: value.input.nonce,
    containerId: value.permit.containerId, startDigest: canonicalDigest(value.permit.start), command });
}
