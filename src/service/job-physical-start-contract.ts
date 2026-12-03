import { z } from "zod";
import { effectScope, physicalBackend } from "./job-operation-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/), uuid = z.uuid().overwrite(value => value.toLowerCase());
export const physicalStartProtocol = z.enum(["legacy_runtime","sql_nonce_v1"]);
export const physicalStartTarget = effectScope.extend({ ownerId: z.string().min(1).max(256), operationId: uuid, attemptId: uuid,
  backend: physicalBackend, inputDigest: digest, preparedDigest: digest });
export const physicalStartRequest = physicalStartTarget.extend({ installationId: uuid, instanceId: uuid, nonce: digest });
export const physicalStartReceipt = physicalStartRequest.extend({ version: z.literal(1), catalogDigest: digest, claimedAt: z.iso.datetime() });
export const physicalStartDecision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("claimed"), receipt: physicalStartReceipt }),
  z.strictObject({ kind: z.literal("spent"), receipt: physicalStartReceipt }),
]);
export const physicalStartInspection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unclaimed") }),
  z.strictObject({ kind: z.literal("spent"), receipt: physicalStartReceipt }),
]);
