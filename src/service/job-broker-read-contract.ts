import { z } from "zod";
import { effectScope } from "./job-operation-contract.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";

/** A persisted admission reduction, never a grant to launch. A later Resume
 * may advance the current epoch without erasing this earlier boundary. */
export const brokerReadSeal = z.strictObject({ version: z.literal(1), scope: effectScope, identity: brokerRegistryIdentity,
  sealedThrough: z.int().min(0).max(Number.MAX_SAFE_INTEGER) });
export const brokerReadSealQuery = brokerReadSeal.omit({ version: true, sealedThrough: true });
export const brokerReadAdmission = z.strictObject({ sealedThrough: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  revision: z.int().min(0).max(Number.MAX_SAFE_INTEGER), pending: z.boolean() });
