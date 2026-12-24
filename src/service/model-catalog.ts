import { z } from "zod";
import { qualifiedModelSchema, type QualifiedModel } from "@birbcrew/client/contract";
import type { PoolClient } from "pg";
import { goEndpoint, userAgent } from "./accounts.ts";
import { qualifiedGoDescriptor, goProfileIdentity, goModelIdSchema, type GoCredentialSource, type GoModelId } from "./go-models.ts";
import type { MemberStore } from "./store.ts";

const catalog = z.object({data:z.array(z.object({id:z.string().max(256)})).max(4096)});
export class ModelCatalog {
  readonly store: MemberStore;
  readonly account: string;
  readonly allowlist: readonly GoModelId[];
  readonly credentials: GoCredentialSource;
  readonly transport: typeof fetch;
  constructor(store: MemberStore, account: string, allowlist: readonly GoModelId[],
    credentials: GoCredentialSource, transport: typeof fetch = fetch) {
    this.store=store; this.account=account; this.allowlist=[...allowlist]; this.credentials=credentials; this.transport=transport;
    z.string().min(1).max(256).parse(account);
    z.array(goModelIdSchema).max(2).refine(ids => new Set(ids).size === ids.length).parse(allowlist);
  }
  async refresh(): Promise<QualifiedModel[]> {
    let reason: QualifiedModel["readiness"] = "missing_credentials";
    let available = new Set<string>();
    const key = await this.credentials.read();
    if (key) {
      reason = "catalog_unavailable";
      try {
        const response = await this.transport(goEndpoint + "/models", { redirect:"error", signal:AbortSignal.timeout(20_000),
          headers:{Authorization:"Bearer " + key,"User-Agent":userAgent} });
        if (response.status === 200) {
          available = new Set((await readGoCatalog(response)).data.map(model => model.id));
          reason = "model_removed";
        } else { await response.body?.cancel(); }
      } catch { /* Retain a bounded readiness code, never provider bodies or credential errors. */ }
    }
    const checkedAt = new Date().toISOString();
    const models = goModelIdSchema.options.map(modelId => {
      const descriptor = qualifiedGoDescriptor(modelId);
      return qualifiedModelSchema.parse({profileId:goProfileIdentity(this.account,modelId),engine:"pi",provider:"opencode-go",modelId,
        descriptorDigest:descriptor.digest,protocol:"openai-completions",checkedAt,
        readiness:!this.allowlist.includes(modelId) ? "operator_disabled" : available.has(modelId) ? "ready" : reason});
    });
    await this.store.transaction(async db => {
      // A single catalog writer replaces readiness as one snapshot, removing retired profiles.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('go-model-catalog',0))");
      await db.query("DELETE FROM birbcrew_ts.model_readiness WHERE provider='opencode-go'");
      for (const model of models) await db.query(`INSERT INTO birbcrew_ts.model_readiness(profile_id,descriptor,checked_at)
        VALUES($1,$2,$3)`, [model.profileId,JSON.stringify(model),checkedAt]);
    });
    return models;
  }
}
export async function readGoCatalog(response: Response) {
  if (response.status !== 200) { await response.body?.cancel().catch(() => {}); throw new Error("Go catalog unavailable"); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing catalog");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1_048_576) throw new Error("Oversized catalog");
      chunks.push(value);
    }
    return catalog.parse(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))));
  } catch { throw new Error("Go catalog invalid or unavailable");
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export async function readModelCatalog(db: Pick<PoolClient,"query">) {
  const {rows} = await db.query<{descriptor:unknown; stale:boolean}>(`SELECT descriptor,
    checked_at<clock_timestamp()-interval '15 minutes' AS stale FROM birbcrew_ts.model_readiness ORDER BY profile_id`);
  return {models:rows.map(row => {
    const model = qualifiedModelSchema.parse(row.descriptor);
    return row.stale && model.readiness === "ready" ? {...model,readiness:"catalog_unavailable" as const} : model;
  })};
}
