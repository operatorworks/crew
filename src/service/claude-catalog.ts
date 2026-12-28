import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import type { MemberProfile } from "./profiles.ts";

const modelId = z.string().max(90).regex(/^claude-[a-z0-9-]+$/);
const families = new Set(["fable", "opus", "sonnet", "haiku"]);
const pageSchema = z.object({
  data: z.array(z.object({ id: z.string(), type: z.string(), created_at: z.string(),
    line: z.string().nullish(), lifecycle: z.string().nullish() })).max(100),
  has_more: z.boolean(), last_id: z.string().nullable(),
});

export async function discoverClaude(apiKey: string, transport: typeof fetch = fetch) {
  const lines = new Map<string, { id: string; timestamp: number }[]>();
  const url = new URL("https://api.anthropic.com/v1/models?limit=100");
  const signal = AbortSignal.timeout(15000);
  let missingMetadata = false;
  const cursors = new Set<string>();
  for (let page = 0; page < 16; page++) {
    const response = await transport(url, { headers: { "x-api-key": apiKey, "anthropic-version": "2026-10-21" }, redirect: "error", signal });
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
      if (!row.line || !row.lifecycle) missingMetadata = true;
      const timestamp = Date.parse(row.created_at);
      if (!row.line || !families.has(row.line) || row.lifecycle !== "active" || row.type !== "model" ||
        !modelId.safeParse(row.id).success || !Number.isFinite(timestamp) || row.id.endsWith("-latest")) continue;
      const releases = lines.get(row.line) ?? [];
      releases.push({id:row.id,timestamp});
      lines.set(row.line,releases);
    }
    if (!result.has_more) {
      if (!lines.size && missingMetadata) throw new Error("Claude release metadata unavailable");
      // Anthropic lists newest first. An epoch date denotes an unknown release date.
      return [...lines.values()].map(releases => releases.some(row => row.timestamp === 0) ? releases[0].id :
        releases.sort((a,b) => b.timestamp-a.timestamp || b.id.localeCompare(a.id))[0].id).sort();
    }
    if (!result.last_id || cursors.has(result.last_id)) break;
    cursors.add(result.last_id);
    url.searchParams.set("after_id", result.last_id);
  }
  throw new Error("Incomplete Claude catalog");
}

export function claudeBindings(config: Map<string, MemberProfile>, transport: typeof fetch = fetch) {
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
    const binding = { accountId, claude: { ...claude, model } };
    const existing = config.get(name);
    if (existing) {
      if (!isDeepStrictEqual(existing, binding)) throw new Error("Conflicting Claude binding");
      return;
    }
    config.set(name, binding);
  }
  return {
    async restore(pool: Pool) {
      const {rows} = await pool.query('SELECT profile,model FROM birbcrew_ts.claude_bindings WHERE scope=$1',[scope]);
      for (const row of rows) bind(row.profile, row.model);
    },
    async refresh(pool: Pool, prepare: (names: string[]) => Promise<void>) {
      const {rows:[attempt]} = await pool.query("SELECT nextval('birbcrew_ts.claude_refresh_generation') AS generation");
      let complete = true;
      let models: string[];
      try { models = await discoverClaude(claude.apiKey, transport); } catch { complete = false; models = [claude.model]; }
      const names = models.map(model => model === claude.model ? configured : discoveredName(model));
      for (const [i,name] of names.entries()) {
        bind(name, models[i]);
        await pool.query('INSERT INTO birbcrew_ts.claude_bindings(scope,profile,model) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[scope,name,models[i]]);
      }
      await prepare(names);
      // After expiry, a failed discovery may renew only routes the last inventory retained.
      await pool.query(`INSERT INTO birbcrew_ts.claude_availability(scope, profiles, expires_at,generation,complete) VALUES($1,$2,now()+interval '3 minutes',$3,$4)
        ON CONFLICT(scope) DO UPDATE SET profiles=excluded.profiles,expires_at=excluded.expires_at,
        generation=excluded.generation,complete=excluded.complete
        WHERE claude_availability.generation<excluded.generation AND (excluded.complete OR NOT claude_availability.complete
          OR (claude_availability.expires_at<=now() AND excluded.profiles <@ claude_availability.profiles))`,
        [scope,names,attempt.generation,complete]);
    }
  };
}
