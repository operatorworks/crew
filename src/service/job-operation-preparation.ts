import { z } from "zod";
import { workspaceToolKind } from "@birbcrew/client/contract";
import { checkoutOperationPreparation } from "./job-runtime-checkout-contract.ts";
import { freezeOperationPreparation } from "./job-freeze-contract.ts";
import { qualificationOperationPreparation } from "./job-qualification-contract.ts";
import { brokerPrepared } from "./job-broker-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { jobOperationDescriptor } from "./job-tool-catalog.ts";

export const workspaceOperationPreparation = z.strictObject({ version: z.literal(1), backend: z.literal("runtime"), kind: workspaceToolKind,
  descriptorDigest: z.string().regex(/^[a-f0-9]{64}$/) });
export const operationPreparation = z.union([workspaceOperationPreparation, brokerPrepared, checkoutOperationPreparation, freezeOperationPreparation, qualificationOperationPreparation]);

/** Prepared execution facts are separate from the original model input. Old
 * completed operations retain null preparation rather than invented facts. */
export function prepareWorkspaceOperation(kind: z.infer<typeof workspaceToolKind>) {
  const descriptor = jobOperationDescriptor(kind);
  const prepared = workspaceOperationPreparation.parse({ version: 1, backend: descriptor.descriptor.backend, kind, descriptorDigest: descriptor.descriptorDigest });
  return { prepared, preparedDigest: canonicalDigest(prepared) };
}
