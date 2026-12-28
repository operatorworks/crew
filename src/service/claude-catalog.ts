import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import type { MemberProfile } from "./profiles.ts";

const modelId = z.string().max(90).regex(/^claude-[a-z0-9-]+$/);
const familyOf = (id: string) => {
  const families = id.split("-").filter(word => ["fable", "opus", "sonnet", "haiku"].includes(word));
  return families.length === 1 ? families[0] : undefined;
};
const pageSchema = z.object({
  data: z.array(z.object({ id: z.string(), type: z.string(), created_at: z.string(),
    status: z.string().optional(), lifecycle: z.string().optional() })).max(100),
  has_more: z.boolean(), last_id: z.string().nullable(),
});

export async function discoverClaude(apiKey: string, transport: typeof fetch = fetch) {
  const winners = new Map<string, { id: string; timestamp: number }>();
  const url = new URL("https://api.anthropic.com/v1/models?limit=100");
  const signal = AbortSignal.timeout(15000);
  const cursors = new Set<string>();
  for (let page = 0; page < 16; page++) {
    const response = await transport(url, { headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, redirect: "error", signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Claude catalog unavailable");
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    const reader = response.body.getReader();
    for (;;) {
      const {done, value: chunk} = await reader.read();
      if (done) break;
      bytes += chunk.length;
      if (bytes > 512000) { await reader.cancel(); throw new Error("Oversized Claude catalog"); }
      chunks.push(Buffer.from(chunk));
    }
    const result = pageSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
    for (const row of result.data) {
      const family = familyOf(row.id), timestamp = Date.parse(row.created_at);
      if (!family || !modelId.safeParse(row.id).success || row.type !== "model" || !Number.isFinite(timestamp) ||
        !/\d/.test(row.id) || row.id.includes("latest") || (row.status && row.status !== "active") ||
        (row.lifecycle && row.lifecycle !== "active")) continue;
      const prior = winners.get(family);
      if (!prior || timestamp > prior.timestamp || (timestamp === prior.timestamp && row.id > prior.id))
        winners.set(family, { id: row.id, timestamp });
    }
    if (!result.has_more) return [...winners.values()].map(row => row.id).sort();
    if (!result.last_id || cursors.has(result.last_id)) break;
    cursors.add(result.last_id);
    url.searchParams.set("after_id", result.last_id);
  }
  throw new Error("Incomplete Claude catalog");
}

export function claudeBindings(config: Map<string, MemberProfile>) {
  const base = [...config.values()].find(p => p.claude && !p.humanTool && !p.protectedTool && !p.delegateTask);
  if (!base?.claude || base.claude.baseUrl !== "https://api.anthropic.com") return;
  const {accountId, claude} = base;
  const scope = createHash("sha256").update(accountId).digest("hex");
  const configured = `anthropic-${claude.model}.v1`;
  function discoveredName(model: string) {
    const digest = createHash("sha256").update(JSON.stringify([scope, model])).digest("hex").slice(0, 24);
    return `discovered-${model}-${digest}`;
  }
  function bind(name: string, model: string) {
    modelId.parse(model);
    if (name !== discoveredName(model) && name !== `anthropic-${model}.v1`) throw new Error("Invalid Claude binding");
    config.set(name, { accountId, claude: { ...claude, model } });
  }
  return {
    async restore(pool: Pool) {
      const {rows} = await pool.query('SELECT profile,model FROM birbcrew_ts.claude_bindings WHERE scope=$1',[scope]);
      for (const row of rows) bind(row.profile, row.model);
    },
    async refresh(pool: Pool, prepare: (names: string[]) => Promise<void>) {
      let models: string[];
      try { models = await discoverClaude(claude.apiKey); } catch { models = [claude.model]; }
      const names = models.map(model => model === claude.model ? configured : discoveredName(model));
      for (const [i,name] of names.entries()) {
        bind(name, models[i]);
        await pool.query('INSERT INTO birbcrew_ts.claude_bindings(scope,profile,model) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[scope,name,models[i]]);
      }
      await prepare(names);
      await pool.query(`INSERT INTO birbcrew_ts.claude_availability(scope, profiles, expires_at) VALUES($1,$2,now()+interval '3 minutes')
        ON CONFLICT(scope) DO UPDATE SET profiles=excluded.profiles,expires_at=excluded.expires_at`,[scope,names]);
    }
  };
}
