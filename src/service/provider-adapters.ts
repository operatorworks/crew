import {readFile,access} from "node:fs/promises";
import {constants} from "node:fs";
import {z} from "zod";
import {providerTemplate} from "@birbcrew/client/contract";
import {textPathSchema} from "./text-profile-validation.ts";
import {codexExecutable} from "./codex-executable.ts";
import {codexApiAccount,claudeAccount} from "./accounts.ts";
import {goModelIdSchema,qualifiedGoDescriptor} from "./go-models.ts";
import {assertCursorPolicySupport} from "./cursor-policy-support.ts";

export type Template = z.infer<typeof providerTemplate>;

// This file belongs to the read-only runner image. Only the operator chooses
// the executable, its credential variable names and the authenticated route.
const acpPolicy = z.strictObject({
  model:z.string().min(1),executable:textPathSchema,
  upstream:z.enum(["openai","anthropic"]),upstreamModel:z.string().min(1).max(128),
  credentialField:z.string(),environment:z.record(z.string().regex(/^[A-Z][A-Z0-9_]+_(?:KEY|TOKEN)$/),z.string()),
});
export async function approvedAcp(template: Template) {
  const policies = z.array(acpPolicy).max(128).parse(JSON.parse(await readFile("/etc/crew/provider-acp.json","utf8")));
  const policy = policies.find(p => p.model === template.model);
  if (!policy || !template.secretFields.includes(policy.credentialField)) throw new Error("unsupported_runtime");
  const fields = new Set(Object.values(policy.environment));
  if (fields.size !== template.secretFields.length || !template.secretFields.every(field => fields.has(field))) throw new Error("unsupported_runtime");
  await access(policy.executable,constants.X_OK);
  return policy;
}

export async function checkRunnerTemplate(template: Template) {
  if (template.provider !== "opencode" && (template.secretFields.length !== 1 || template.secretFields[0] !== "apiKey")) throw new Error("unsupported_runtime");
  switch (template.provider) {
    case "openai":
      codexApiAccount.parse({provider:"openai-api",account:"managed",model:template.model});
      await access(codexExecutable(),constants.X_OK);
      break;
    case "anthropic":
      claudeAccount.parse({provider:"anthropic-api",account:"managed",model:template.model});
      break;
    case "opencode-go": qualifiedGoDescriptor(goModelIdSchema.parse(template.model)); break;
    case "cursor": await assertCursorPolicySupport("/tmp/crew-provider-check"); break;
    case "opencode": await approvedAcp(template); break;
  }
}
