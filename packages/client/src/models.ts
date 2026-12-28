import { z } from "zod";
import { digestSchema, utf8Text } from "./jobs.ts";

export const qualifiedModelSchema = z.strictObject({ profileId: utf8Text(128).min(1), engine: z.literal("pi"),
  provider: z.literal("opencode-go"), modelId: z.enum(["glm-5.3", "glm-5.3-flash"]),
  descriptorDigest: digestSchema, protocol: z.literal("openai-completions"),
  readiness: z.enum(["ready", "missing_credentials", "catalog_unavailable", "model_removed", "descriptor_drift", "inference_rejected", "operator_disabled"]),
  checkedAt: z.iso.datetime() });
const registeredProfile = z.strictObject({
  engine: z.enum(["pi", "claude", "codex", "cursor", "opencode"]),
  profile: utf8Text(128).min(1),
  provider: utf8Text(32).min(1).optional(), model: utf8Text(128).min(1).optional(),
});

const hostedTurn = z.strictObject({
  conversationId: z.uuid(), requestId: z.uuid(), status: z.enum(["accepted","running","waiting","completed","failed","uncertain","cancelled","cancellation_requested"]),
  reply: utf8Text(65536).optional(),
});
const hostedPath = "/v1/members/{memberId}/conversations/{conversationId}/requests/{requestId}";
export const modelRoutes = {
  sendHostedTurn: {method:"PUT", path:hostedPath, body:z.strictObject({text:utf8Text(65536).min(1)}), response:hostedTurn, statuses:[202], command:true, native:true},
  hostedTurn: {method:"GET", path:hostedPath, response:hostedTurn, statuses:[200], command:false, native:true},
  listHostedProfiles: {method:"GET", path:"/v1/hosted-profiles", response:z.strictObject({registeredProfiles:z.array(registeredProfile)}), statuses:[200], command:false, native:true},
  listModels: { method: "GET", path: "/v1/models", response: z.strictObject({ models: z.array(qualifiedModelSchema).max(2) }), statuses: [200], command: false, native: true },
} as const;
export type QualifiedModel = z.infer<typeof qualifiedModelSchema>;
