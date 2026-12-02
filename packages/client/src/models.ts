import { z } from "zod";
import { digestSchema, utf8Text } from "./jobs.ts";

export const qualifiedModelSchema = z.strictObject({ profileId: utf8Text(128).min(1), engine: z.literal("pi"),
  provider: z.literal("opencode-go"), modelId: z.enum(["glm-5.3", "glm-5.3-flash"]),
  descriptorDigest: digestSchema, protocol: z.literal("openai-completions"),
  readiness: z.enum(["ready", "missing_credentials", "catalog_unavailable", "model_removed", "descriptor_drift", "inference_rejected", "operator_disabled"]),
  checkedAt: z.iso.datetime() });
export const modelRoutes = {
  listModels: { method: "GET", path: "/v1/models", response: z.strictObject({ models: z.array(qualifiedModelSchema).max(2) }), statuses: [200], command: false, native: true },
} as const;
export type QualifiedModel = z.infer<typeof qualifiedModelSchema>;
