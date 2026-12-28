import assert from "node:assert/strict";
import test from "node:test";
import { discoverClaude } from "../../src/service/claude-catalog.ts";

test("ranks accessible Claude families across pages and refreshes without version pins",async () => {
  const families = ["sonnet","fable","opus","haiku"];
  for (const release of [2,3]) {
    const list = await discoverClaude("fixture", async url => {
      const next = new URL(String(url)).searchParams.get("after_id") === "cursor";
      const version = next ? release : 1;
      const data = families.map(f => ({type:"model",line:f,lifecycle:"active",id:`claude-${f}-${version}`,created_at:`2026-01-0${version}T00:00:00Z`}));
      return Response.json({data:[...data,{...data[0],id:"claude-sonnet-99",lifecycle:"retired",created_at:"2027-01-01T00:00:00Z"}],has_more:!next,last_id:"cursor"});
    });
    assert.deepEqual(list,families.map(f => `claude-${f}-${release}`).sort());
  }
});
test("rejects an incomplete catalog", async () => {
  await assert.rejects(discoverClaude("fixture",async () => Response.json({data:[],has_more:true,last_id:"same"})));
});
