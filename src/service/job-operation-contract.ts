import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const physicalBackend = z.enum(["runtime", "broker", "allocator"]);
export const effectScope = z.strictObject({ jobId: z.uuid().overwrite(value => value.toLowerCase()),
  generation: z.int().positive().max(Number.MAX_SAFE_INTEGER) });
export const operationResult = z.strictObject({ text: z.string().refine(value => Buffer.byteLength(value) <= 32768, "Tool result exceeds 32 KiB"), isError: z.boolean() });
export const containerExitEvidence = z.strictObject({ containerId: digest, finishedAt: z.iso.datetime(), exitCode: z.int().min(0).max(255),
  noDescendants: z.literal(true), evidenceDigest: digest });
export const workerTermination = z.strictObject({ workerId: z.uuid(), terminatedAt: z.iso.datetime(), evidenceDigest: digest });

export const containerCompletion = z.strictObject({ kind: z.literal("completed"), result: operationResult, exit: containerExitEvidence });
