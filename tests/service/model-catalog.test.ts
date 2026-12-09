import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod,mkdtemp,rm,symlink,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GoCredentialFile, goProfileIdentity, qualifiedGoDescriptor, goModelIdSchema } from "../../src/service/go-models.ts";
import { ModelCatalog,readModelCatalog } from "../../src/service/model-catalog.ts";
import { configureGo } from "../../src/service/live-profiles.ts";
import { runPiTurn,runPiSegment } from "../../src/service/pi.ts";
import { nativeDatabase } from "./native-fixtures.ts";

const base="https://opencode.ai/inference/go/openai/v1";

test("two pinned genuine SDK model descriptors have distinct profile identities and no endpoint override",() => {
  for(const id of goModelIdSchema.options) {
    const descriptor=qualifiedGoDescriptor(id);
    assert.equal(descriptor.model.id,id);assert.equal(descriptor.model.api,"openai-completions");
    assert.equal(descriptor.model.baseUrl,base);assert.match(descriptor.digest,/^[a-f0-9]{64}$/);
  }
  assert.notEqual(goProfileIdentity("a","glm-5.3"),goProfileIdentity("a","glm-5.3-flash"));
  assert.notEqual(goProfileIdentity("a","glm-5.3"),goProfileIdentity("b","glm-5.3"));
});

test("catalog intersects operator allowance, exact authenticated availability and freshness without fallback",async t => {
  const {store,pool}=await nativeDatabase(t);
  let models=[...goModelIdSchema.options],broken=false,calls=0;
  const transport: typeof fetch=async (input,init) => {
    const req=new Request(input,init);calls++;
    assert.equal(req.url,base+"/models");assert.equal(req.redirect,"error");assert.equal(req.headers.get("Authorization"),"Bearer synthetic-fixture");
    if(broken) throw new Error("synthetic-fixture must not escape");
    return Response.json({data:models.map(id=>({id}))});
  };
  const catalog=new ModelCatalog(store,"fixture",["glm-5.3","glm-5.3-flash"],{read:async()=>"synthetic-fixture"},transport);
  const first=await catalog.refresh();assert.equal(calls,1);assert.ok(first.every(x=>x.readiness === "ready"));
  models=["glm-5.3"];
  const second=await catalog.refresh();assert.equal(second.find(x=>x.modelId === "glm-5.3-flash")?.readiness,"model_removed");
  assert.equal(second[0].profileId,first[0].profileId);
  const limited=await new ModelCatalog(store,"fixture",["glm-5.3"],{read:async()=>"synthetic-fixture"},transport).refresh();
  assert.equal(limited.find(x=>x.modelId === "glm-5.3-flash")?.readiness,"operator_disabled");
  await pool.query("UPDATE birbcrew_ts.model_readiness SET checked_at=clock_timestamp()-interval '16 minutes'");
  const stale=await store.transaction(db=>readModelCatalog(db));assert.ok(stale.models.every(x=>x.readiness !== "ready"));
  broken=true;const unavailable=await catalog.refresh();assert.ok(unavailable.every(x=>x.readiness === "catalog_unavailable"));
  assert.equal(JSON.stringify(unavailable).includes("synthetic-fixture"),false);
  const missing=await new ModelCatalog(store,"fixture",["glm-5.3"],{read:async()=>undefined},async()=>{throw new Error("must not call");}).refresh();
  assert.equal(missing.find(x=>x.modelId === "glm-5.3")?.readiness,"missing_credentials");
});

test("Go credentials require a bounded owner-only regular file; no symlink or profile sourcing",async t => {
  const dir=await mkdtemp(join(tmpdir(),"crew-key-fixture-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,"key");await writeFile(path,"synthetic-fixture\n",{mode:0o600});
  assert.equal(await new GoCredentialFile(path).read(),"synthetic-fixture");
  assert.equal(await new GoCredentialFile(undefined).read(),undefined);
  const link=join(dir,"link");await symlink(path,link);await assert.rejects(new GoCredentialFile(link).read(),/unavailable or invalid/);
  await chmod(path,0o644);await assert.rejects(new GoCredentialFile(path).read(),/unavailable or invalid/);
  await chmod(path,0o600);await writeFile(path,"a".repeat(4097));await assert.rejects(new GoCredentialFile(path).read(),/unavailable or invalid/);
  await writeFile(path,"key\nsecond line");await assert.rejects(new GoCredentialFile(path).read(),/unavailable or invalid/);
});

for(const modelId of goModelIdSchema.options) test(`real confined Pi SDK streams ${modelId} with host-fixed job session and exact response identity`,async()=>{
  const calls: Request[]=[],session="coding-job:"+randomUUID();let echo:string=modelId;let toolRequest:string|undefined;
  const transport: typeof fetch=async (input,init)=>{
    const req=new Request(input,init);calls.push(req);
    assert.equal(req.redirect,"error");assert.equal(req.headers.get("authorization"),"Bearer synthetic-fixture");
    if(req.url === base+"/models") return Response.json({data:[{id:modelId}]});
    assert.equal(req.url,base+"/chat/completions");assert.equal(req.method,"POST");
    assert.equal(req.headers.get("x-opencode-session"),session);
    const body=await req.json();assert.equal(body.model,modelId);
    const frame={id:"fixture",object:"chat.completion.chunk",created:1,model:echo,
      choices:[{index:0,delta:toolRequest ? {tool_calls:[{index:0,id:"fixture-call",type:"function",function:{name:"record_work_item",arguments:JSON.stringify({operation_id:toolRequest,note:"synthetic fixture"})}}]} : {content:"verified"},finish_reason:toolRequest ? "tool_calls" : "stop"}],usage:{prompt_tokens:12,completion_tokens:3,total_tokens:15}};
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`,{headers:{"Content-Type":"text/event-stream"}});
  };
  const profile=await configureGo("synthetic-fixture",transport,modelId,session);
  const run=()=>runPiTurn({threadId:randomUUID(),runId:randomUUID(),text:"fixture",signal:AbortSignal.timeout(15_000),checkpoint:null},profile);
  const first=await run();assert.equal(first.text,"verified");
  assert.equal(first.usage.state,"reported");if(first.usage.state === "reported") {assert.equal(first.usage.inputTokens,12);assert.equal(first.usage.outputTokens,3);}
  assert.equal((await run()).text,"verified");
  toolRequest=randomUUID();
  const segment=await runPiSegment({threadId:randomUUID(),runId:toolRequest,text:"propose",signal:AbortSignal.timeout(15_000),checkpoint:null},profile);
  assert.equal(segment.kind,"pending");if(segment.kind === "pending") assert.equal(segment.proposal.nativeCallId,"fixture-call");
  toolRequest=undefined;
  echo="wrong-model";await assert.rejects(run(),/did not confirm the approved response model/);
  assert.equal(calls.filter(x=>x.url.endsWith("/chat/completions")).length,4);
});
