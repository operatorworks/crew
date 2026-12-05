import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { pushReadObservation, pushReadObservationMatches, pushReadPermission, pushReadPermissionTarget, pushReadTarget } from "./job-push-readback-contract.ts";
import { brokerCredentialMaterial } from "./job-broker-credential-contract.ts";
import { brokerWorkerPrograms } from "./job-broker-program-contract.ts";

export const maximumPushReadWorkerInputBytes = 2 * 1024 ** 2;
export const pushReadWorkerDiagnostic = z.strictObject({ event: z.literal("crew.broker.read_worker_refused"), code: z.literal("broker_read_unproven") });
export const pushReadWorkerInput = z.strictObject({ version: z.literal(1), permission: pushReadPermission,
  credentials: brokerCredentialMaterial, programs: brokerWorkerPrograms, maxBytes: z.int().min(1048576).max(5 * 1024 ** 3) })
  .refine(value => value.credentials.kind === value.permission.plan.transport);
export const pushReadWorkerOutput = z.strictObject({ version: z.literal(1), target: pushReadTarget, observation: pushReadObservation });
export function pushReadWorkerOutputMatches(input: z.infer<typeof pushReadWorkerInput>, output: z.infer<typeof pushReadWorkerOutput>) {
  return canonicalDigest(output.target) === canonicalDigest(pushReadPermissionTarget(input.permission)) &&
    pushReadObservationMatches(input.permission.plan, output.observation);
}
