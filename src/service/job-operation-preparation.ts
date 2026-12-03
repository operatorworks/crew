import { z } from "zod";
import { codingToolKind } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { jobOperationDescriptor } from "./job-tool-catalog.ts";

export const operationPreparation = z.strictObject({ version: z.literal(1), backend: z.literal("runtime"), kind: codingToolKind,
  descriptorDigest: z.string().regex(/^[a-f0-9]{64}$/) });

/** Prepared execution facts are separate from the original model input. Old
 * completed operations retain null preparation rather than invented facts. */
export function prepareWorkspaceOperation(kind: z.infer<typeof codingToolKind>) {
  const descriptor = jobOperationDescriptor(kind);
  const prepared = operationPreparation.parse({ version: 1, backend: descriptor.descriptor.backend, kind, descriptorDigest: descriptor.descriptorDigest });
  return { prepared, preparedDigest: canonicalDigest(prepared) };
}
