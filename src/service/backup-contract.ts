import { z } from "zod";

const absolute = z.string().startsWith("/"), digest = z.string().regex(/^[a-f0-9]{64}$/);
export const backupPayload = z.strictObject({ version: z.literal(1), backupId: z.uuid(), createdAt: z.iso.datetime({ offset: true }),
  bytes: z.int().positive().max(1024 ** 4), sha256: digest, keyId: digest });
export const backupUploadConfiguration = z.strictObject({ version: z.literal(1), installationId: z.uuid(),
  region: z.string().regex(/^[a-z]{3}[1-9]$/), bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  credentialsFile: absolute, verificationKeyFile: absolute, cryptoHelper: absolute, lockHelper: absolute,
  outbox: absolute, receipts: absolute });
export const backupVersionId = z.string().min(1).max(1024).refine(value => value !== "null");
export const backupStoredObject = z.strictObject({ key: z.string(), versionId: backupVersionId, bytes: z.int().nonnegative(), sha256: digest });
export const backupUploadReceipt = z.strictObject({ version: z.literal(1), installationId: z.uuid(), backup: backupPayload,
  objects: z.tuple([backupStoredObject, backupStoredObject]), verifiedAt: z.iso.datetime(),
  retirement: z.strictObject({ requestedAt: z.iso.datetime(), completedAt: z.iso.datetime().nullable() }).optional() });
