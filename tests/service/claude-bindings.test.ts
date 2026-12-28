import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startClaudeFixtureProvider } from "../fixtures/engines/claude/index.mts";
import { runClaudeTurn } from "../../src/service/claude.ts";
import test from "node:test";
import { nativeDatabase } from "./native-fixtures.ts";
import { claudeBindings } from "../../src/service/claude-catalog.ts";
import type { MemberProfile } from "../../src/service/profiles.ts";

test("rotating the Claude catalog preserves historical execution and scopes fallback to the configured account", {timeout:45000}, async t => {
  const {pool} = await nativeDatabase(t);
  const base = (accountId: string) => new Map<string, MemberProfile>([["anthropic-claude-sonnet-1.v1", {
    accountId, claude: { apiKey:"fixture", baseUrl:"https://api.anthropic.com", model:"claude-sonnet-1" }
  }]]);
  const profiles = base("first");
  let release = "claude-sonnet-4-6";
  const catalog = claudeBindings(profiles, async () => !release ? new Response(null,{status:403}) : Response.json({
    data:[{id:release,type:"model",line:"sonnet",lifecycle:"active",created_at:"2026-05-01T00:00:00Z"}], has_more:false,last_id:null
  }))!;
  const prepared: string[] = [];
  const prepare = async (names: string[]) => {
    for (const name of names) {
      assert.equal(profiles.get(name)?.claude?.model,release || "claude-sonnet-1");
      assert.equal(profiles.get(name)?.protectedTool,undefined);
      prepared.push(name);
    }
  };
  for (release of ["claude-sonnet-4-6","claude-sonnet-5",""]) {
    await catalog.refresh(pool,prepare);
    const {rows} = await pool.query("SELECT profiles FROM birbcrew_ts.claude_availability");
    assert.deepEqual(rows[0].profiles,[!release ? prepared[1] : prepared.at(-1)]);
  }
  const restored = base("first");
  await claudeBindings(restored, async () => { throw new Error("unexpected discovery"); })!.restore(pool);
  assert.equal(restored.get(prepared[0])?.claude?.model,"claude-sonnet-4-6");
  assert.equal(restored.get(prepared[1])?.claude?.model,"claude-sonnet-5");
  const observed: string[] = [];
  const fixture = await startClaudeFixtureProvider(undefined,undefined,undefined,model => observed.push(model));
  t.after(fixture.close);
  const stateDir = await mkdtemp(join(tmpdir(),"crew-discovered-claude-"));
  t.after(() => rm(stateDir,{recursive:true,force:true}));
  const selected = restored.get(prepared[0])!.claude!;
  await runClaudeTurn({threadId:randomUUID(),runId:randomUUID(),checkpoint:null,text:"remember cedar",signal:AbortSignal.any([t.signal,AbortSignal.timeout(15000)])},
    {...selected,ownerId:"fixture",memberId:randomUUID(),stateDir,baseUrl:fixture.url});
  assert.deepEqual(observed,["claude-sonnet-4-6"]);
  const other = base("second");
  await claudeBindings(other)!.restore(pool);
  assert.equal(other.size,1);
});

test("an older in-flight refresh cannot bring a withdrawn model back after another worker publishes", async t => {
  const {pool} = await nativeDatabase(t);
  const prepared = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const routes = (revision: number) => claudeBindings(new Map<string, MemberProfile>([["anthropic-claude-sonnet-1.v1", {
    accountId:"fixture",claude:{apiKey:"fixture",model:"claude-sonnet-1",baseUrl:"https://api.anthropic.com"}
  }]]), async () => Response.json({has_more:false,last_id:null,data:[
    {id:"claude-sonnet-"+revision,line:"sonnet",type:"model",lifecycle:"active",created_at:"2026-01-01T00:00:00Z"}
  ]}))!;
  const slow = routes(2).refresh(pool, async () => { prepared.resolve(); await resume.promise; });
  await prepared.promise;
  let current: string[] = [];
  try { await routes(3).refresh(pool, async names => { current = names; }); }
  finally { resume.resolve(); await slow; }
  const {rows:[published]} = await pool.query("SELECT profiles FROM birbcrew_ts.claude_availability");
  assert.deepEqual(published.profiles,current);
});
