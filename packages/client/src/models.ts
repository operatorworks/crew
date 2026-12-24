import { z } from "zod";
import { digestSchema, utf8Text } from "./jobs.ts";

export const qualifiedModelSchema = z.strictObject({ profileId: utf8Text(128).min(1), engine: z.enum(["pi","llama.cpp"]),
  provider: z.enum(["opencode-go","spark-local"]), modelId: z.enum(["glm-5.3", "glm-5.3-flash","qwen4-code"]),
  descriptorDigest: digestSchema, protocol: z.literal("openai-completions"),
  readiness: z.enum(["ready", "missing_credentials", "catalog_unavailable", "model_removed", "descriptor_drift", "inference_rejected", "operator_disabled"]),
  checkedAt: z.iso.datetime() }).refine(v => v.engine==="pi"
    ? v.provider==="opencode-go" && v.modelId!=="qwen4-code"
    : v.provider==="spark-local" && v.modelId==="qwen4-code" && v.profileId==="spark-qwen4-code");
export const modelRoutes = {
  listModels: { method: "GET", path: "/v1/models", response: z.strictObject({ models: z.array(qualifiedModelSchema).max(3) }), statuses: [200], command: false, native: true },
} as const;
export type QualifiedModel = z.infer<typeof qualifiedModelSchema>;
