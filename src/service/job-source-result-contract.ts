import { z } from "zod";
import { restoredOperationObservation } from "./job-restored-history-contract.ts";
import { restoredAuthorityFloor } from "./job-authority-import-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const jobSourceEvidence = z.strictObject({ version: z.literal(1), acceptanceKey: z.string().max(64),
  original: restoredOperationObservation, importDigest: digest, floor: restoredAuthorityFloor });
/** SQL owns the review projection, including its lossless stored JSON encoding.
 * Its digest is the same opaque evidence digest shown on the owner card. */
export const jobSourceFinalization = z.strictObject({ version: z.literal(1), kind: z.literal("owner_adopted_source"),
  commandId: z.uuid(), cardId: z.uuid(), cardVersion: z.int().positive(), jobRevision: z.int().nonnegative(),
  evidenceDigest: digest, completionDigest: digest, resultDigest: digest, reviewMaterial: z.json() });
