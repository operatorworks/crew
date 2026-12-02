import { z } from "zod";
import type { MemberStore } from "./store.ts";
import type { CodingJobProfile } from "./job-activities.ts";
import { configureGo } from "./live-profiles.ts";
import { goModelIdSchema, goProfileIdentity, qualifiedGoDescriptor, type GoCredentialSource } from "./go-models.ts";
import { readModelCatalog } from "./model-catalog.ts";
import { codingJobWorkflowId } from "./job-workflow-protocol.ts";
import { memoryContext } from "./memories.ts";

export class CodingProfileUnavailable extends Error {
  readonly code: "selected_model_unavailable" | "missing_credentials";
  constructor(code: CodingProfileUnavailable["code"]) { super(code); this.name = "CodingProfileUnavailable"; this.code = code; }
}

/** Resolve only the immutable profile and owner context captured at creation.
 * Catalog readiness and descriptor/account identity are checked before reading
 * credentials. No alternate profile or ambient credential source is consulted. */
export function codingGoProfiles({ store, account, credentials, transport = fetch }: {
  store: Pick<MemberStore, "transaction">; account: string; credentials: GoCredentialSource; transport?: typeof fetch;
}): CodingJobProfile {
  z.string().min(1).max(256).parse(account);
  return async (key, saved) => {
    const { models } = await store.transaction(db => readModelCatalog(db));
    const selected = models.find(model => model.profileId === saved.profile);
    if (!selected || selected.readiness !== "ready") throw new CodingProfileUnavailable("selected_model_unavailable");
    const parsed = goModelIdSchema.safeParse(selected.modelId);
    if (!parsed.success || selected.profileId !== goProfileIdentity(account, parsed.data) ||
        selected.descriptorDigest !== qualifiedGoDescriptor(parsed.data).digest || selected.provider !== "opencode-go" || selected.protocol !== "openai-completions") {
      throw new CodingProfileUnavailable("selected_model_unavailable");
    }
    let credential: string | undefined;
    try { credential = await credentials.read(); } catch { throw new CodingProfileUnavailable("missing_credentials"); }
    if (!credential) throw new CodingProfileUnavailable("missing_credentials");
    const profile = await configureGo(credential, transport, parsed.data, codingJobWorkflowId(key.jobId));
    const memory = memoryContext(saved.memorySnapshot.map(entry => ({ memoryId: entry.memory_id, text: entry.body })));
    const instructions = ["You are a BirbCrew coding coworker. Use only the declared tools. The host executes repository operations and applies owner controls.",
      saved.instructions, memory].filter(block => block !== undefined && block !== null).join("\n");
    return { ...profile, instructions };
  };
}
