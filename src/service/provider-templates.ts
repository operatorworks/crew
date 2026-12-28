import {readFile} from "node:fs/promises";
import {providerName,providerTemplate} from "@birbcrew/client/contract";
import {z} from "zod";
import {NativeApiError} from "./device-auth.ts";
import {canonicalDigest} from "./canonical-json.ts";

export const validationOutcome = z.enum(["validated","invalid_credential","unsupported_runtime","unavailable"]);

const manifestEntry = providerTemplate.extend({acpPolicyDigest:z.string().regex(/^[0-9a-f]{64}$/).optional()});
export const resolvedTemplate = providerTemplate.extend({policyDigest:z.string().regex(/^[0-9a-f]{64}$/)});
export type ResolvedTemplate = z.infer<typeof resolvedTemplate>;

export function acpTemplateDigest(template:z.infer<typeof providerTemplate>, acpPolicyDigest:string) {
  return canonicalDigest({...template,acpPolicyDigest});
}

export async function providerTemplates() {
  const path = process.env.CREW_PROVIDER_TEMPLATES;
  if (!path) return [];
  try {
    const list = z.array(manifestEntry).max(128).parse(JSON.parse(await readFile(path, "utf8")));
    if (new Set(list.map(t => t.id)).size !== list.length ||
        new Set(list.map(t => JSON.stringify([t.provider,t.model]))).size !== list.length) throw new Error();
    for (const provider of providerName.options) {
      if (new Set(list.filter(t => t.provider === provider).flatMap(t => t.secretFields)).size > 8) throw new Error();
    }
    return list.flatMap(({acpPolicyDigest,...template}) => {
      if (template.provider !== "opencode") return [{...template,policyDigest:canonicalDigest(template)}];
      return acpPolicyDigest ? [{...template,policyDigest:acpTemplateDigest(template,acpPolicyDigest)}] : [];
    });
  } catch {
    throw new NativeApiError(503, "provider_configuration_unavailable");
  }
}
