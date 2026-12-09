import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { pushReadObservation, pushReadObservationMatches, pushReadPermission, pushReadPermissionTarget, pushReadTarget,
  metadataReadPermission, metadataReadRecipe, metadataReadRecipeMatchesPermission, metadataReadObservation, metadataReadObservationMatches } from "./job-publication-readback-contract.ts";
import { brokerMetadataFactsMatch } from "./job-broker-facts.ts";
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
export const metadataReadWorkerInput = z.strictObject({version:z.literal(2),permission:metadataReadPermission,recipe:metadataReadRecipe,
  credentials:brokerCredentialMaterial.options[1],programs:brokerWorkerPrograms,maxBytes:pushReadWorkerInput.shape.maxBytes})
  .refine(value=>metadataReadRecipeMatchesPermission(value.permission,value.recipe));
export const publicationReadWorkerInput = z.discriminatedUnion("version",[pushReadWorkerInput,metadataReadWorkerInput]);
export const metadataReadWorkerOutput = z.strictObject({version:z.literal(2),target:pushReadTarget,observation:metadataReadObservation});
export const publicationReadWorkerOutput = z.discriminatedUnion("version",[pushReadWorkerOutput,metadataReadWorkerOutput]);
export function publicationReadWorkerOutputMatches(input:z.infer<typeof publicationReadWorkerInput>,output:z.infer<typeof publicationReadWorkerOutput>) {
  if(input.version===1)return output.version===1 && pushReadWorkerOutputMatches(input,output);
  return output.version===2 && canonicalDigest(output.target)===canonicalDigest(pushReadPermissionTarget(input.permission)) &&
    metadataReadObservationMatches(input.permission,output.observation) &&
    (output.observation.kind!=="verified" || brokerMetadataFactsMatch({recipe:input.recipe,facts:output.observation.facts}));
}
