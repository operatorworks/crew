import { createHash } from "node:crypto";
import { z } from "zod";
import { effectScope } from "./job-operation-contract.ts";
import { jobOperationDescriptors, operationBackend } from "./job-tool-catalog.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/), uuid = z.uuid().overwrite(value => value.toLowerCase());
export const physicalStartProtocol = z.enum(["legacy_runtime","sql_nonce_v1"]);
export const physicalStartTarget = effectScope.extend({ ownerId: z.string().min(1).max(256), operationId: uuid, attemptId: uuid,
  backend: operationBackend, inputDigest: digest, preparedDigest: digest });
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
export const physicalStartCatalogDigest = createHash("sha256").update(jobOperationDescriptors
  .toSorted((a,b) => Buffer.compare(Buffer.from(a.kind),Buffer.from(b.kind)))
  .map(value => `${value.kind}:${value.descriptorDigest}\n`).join("")).digest("hex");
