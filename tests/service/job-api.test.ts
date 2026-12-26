import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { CrewClient } from "@birbcrew/client";
import { createDeviceGateway } from "../../src/service/device-api.ts";
import { ModelCatalog } from "../../src/service/model-catalog.ts";
import { goModelIdSchema } from "../../src/service/go-models.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";

async function fixture(t:Parameters<typeof nativeDatabase>[0]) {
  const f=await nativeDatabase(t),actor=await enrolled(f.auth),second=await enrolled(f.auth,actor.ownerId),foreign=await enrolled(f.auth);
  let available=true;
  const catalog=new ModelCatalog(f.store,"native-api-fixture",[...goModelIdSchema.options],{read:async()=>"synthetic-fixture"},async()=>Response.json({data:available ? goModelIdSchema.options.map(id=>({id})) : []}));
  const choices=await catalog.refresh();
  const server=createDeviceGateway(f.store);server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();assert.ok(address && typeof address!=="string");const baseUrl=`http://127.0.0.1:${address.port}`;
  const client=(bearer=actor.bearer)=>new CrewClient({baseUrl,token:bearer,allowInsecureLoopback:true});
  const raw=(path:string,method="GET",body?:unknown,authorization=actor.header)=>fetch(baseUrl+path,{method,headers:{Authorization:authorization,"Content-Type":"application/json"},...(body===undefined ? {} : {body:JSON.stringify(body)})});
  return {...f,actor,second,foreign,client,raw,choices,unavailable:async()=>{available=false;await catalog.refresh();}};
}

test("the portable client creates qualified Pi agents with exact cross-device receipts and native owner-scoped listings",async t=>{
  const f=await fixture(t),input={requestId:randomUUID(),engine:"pi" as const,profile:f.choices[0].profileId,displayName:"Ada 🪶",instructions:"  Exact e\u0301 instructions.\n"};
  const [first,second]=await Promise.all([f.client().createMember(input),f.client(f.second.bearer).createMember(input)]);
  assert.equal(first.memberId,second.memberId);assert.equal(first.displayName,input.displayName);assert.equal(first.profile,input.profile);
  assert.equal((await f.raw("/v1/members","POST",{...input,displayName:"Changed"})).status,409);
  assert.equal((await f.raw("/v1/members","POST",{...input,requestId:randomUUID(),engine:"codex"})).status,409);
  assert.equal((await f.raw("/v1/members","POST",{...input,requestId:randomUUID(),ownerId:f.foreign.ownerId})).status,400);
  const hosted=await f.store.spawn({ownerId:f.actor.ownerId,requestId:randomUUID(),engine:"codex",profile:"fixture.v1"});
  assert.deepEqual(new Set((await f.client().listModels()).models.map(model=>model.profileId)),new Set(f.choices.map(model=>model.profileId)));
  const other=await f.client().createMember({...input,requestId:randomUUID(),profile:f.choices[1].profileId,displayName:"Other model"});
  const page=await f.client().listMembers({limit:1});assert.equal(page.members.length,1);assert.ok(page.next);
  const rest=await f.client().listMembers({limit:2,after:page.next});assert.equal(rest.members.length,2);assert.equal(rest.next,null);
  assert.deepEqual(new Set([...page.members,...rest.members].map(member=>member.memberId)),new Set([first.memberId,other.memberId,hosted.memberId]));
  assert.deepEqual((await f.client(f.foreign.bearer).listMembers()).members,[]);
  await f.unavailable();assert.equal((await f.client().createMember(input)).memberId,first.memberId);
  assert.equal((await f.raw("/v1/members","POST",{...input,requestId:randomUUID()})).status,409);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.members WHERE engine='pi'")).rows[0].n,2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n,0);
});

test("the portable client admits exact job commands, reconciles across devices, and pages public observation without launching work",async t=>{
  const f=await fixture(t),client=f.client(),member=await client.createMember({requestId:randomUUID(),engine:"pi",profile:f.choices[0].profileId});
  const input={jobId:randomUUID(),commandId:randomUUID(),title:"Issue",text:"  Preserve e\u0301 🪶\n"};
  const receipts=await Promise.all([client.createJob(member.memberId,input),f.client(f.second.bearer).createJob(member.memberId,input)]);
  assert.deepEqual(receipts[0],receipts[1]);assert.equal(receipts[0].outcome.kind,"admitted");
  assert.deepEqual(await f.client(f.second.bearer).jobCommandStatus(input.jobId,input.commandId),receipts[0]);
  const command={commandId:randomUUID(),action:{kind:"message" as const,text:"\u0001".repeat(65_536)}};
  const admitted=await client.jobCommand(input.jobId,command);assert.equal(admitted.outcome.kind,"admitted");
  assert.equal((await f.raw(`/v1/jobs/${input.jobId}/commands`,"POST",{...command,action:{kind:"message",text:"Changed"}})).status,409);
  const snapshot=await client.job(input.jobId);assert.equal(snapshot.messages.length,2);assert.equal(snapshot.messages[0].text,input.text);assert.equal(snapshot.messages[1].text,command.action.text);
  assert.equal(snapshot.cursor,snapshot.job.latestEventSequence);assert.equal(snapshot.omittedMessages,0);
  const page=await client.jobHistory(input.jobId,{limit:1});assert.equal(page.events.length,1);assert.equal(page.next,1);
  const later=await client.jobHistory(input.jobId,{after:page.next,limit:1});assert.equal(later.events[0].sequence,2);assert.equal(later.next,null);
  assert.equal((await client.listJobs({limit:1})).jobs[0].jobId,input.jobId);
  assert.equal((await f.raw(`/v1/jobs/${input.jobId}?limit=1`)).status,400);
  assert.equal((await f.raw(`/v1/jobs/${input.jobId}/history?limit=1&limit=2`)).status,400);
  assert.equal((await f.raw(`/v1/jobs/${input.jobId}/history?after=-1`)).status,400);
  for(const path of [`/v1/jobs/${input.jobId}`,`/v1/jobs/${input.jobId}/history`,`/v1/jobs/${input.jobId}/commands/${input.commandId}`])assert.equal((await f.raw(path,"GET",undefined,f.foreign.header)).status,404);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_wakeups")).rows[0].n,1);
  await f.auth.within(f.second.header,db=>f.auth.revoke(db,f.actor.ownerId,f.actor.deviceId));
  assert.equal((await f.raw(`/v1/jobs/${input.jobId}`)).status,401);
  assert.equal((await f.client(f.second.bearer).job(input.jobId)).job.jobId,input.jobId);
});

test("job artifact routes return validated public content and refuse private or cross-owner evidence",async t=>{
  const f=await fixture(t),client=f.client(),member=await client.createMember({requestId:randomUUID(),engine:"pi",profile:f.choices[0].profileId});
  const jobId=randomUUID();await client.createJob(member.memberId,{jobId,commandId:randomUUID(),title:"Artifacts",text:"Start"});
  const artifactId=randomUUID(),body={kind:"log",artifactId,jobId,operationId:randomUUID(),content:"Exact output",originalBytes:12,truncated:false,treeDigest:null};
  await f.pool.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",[f.actor.ownerId,jobId,artifactId,JSON.stringify(body)]);
  assert.deepEqual(await client.jobArtifact(jobId,artifactId),body);
  const privateId=randomUUID();await f.pool.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",[f.actor.ownerId,jobId,privateId,JSON.stringify({kind:"recovery_cleanup_attempts",privateInstallation:"synthetic-private"})]);
  assert.equal((await f.raw(`/v1/jobs/${jobId}/artifacts/${privateId}`)).status,404);
  assert.equal((await f.raw(`/v1/jobs/${jobId}/artifacts/${artifactId}`,"GET",undefined,f.foreign.header)).status,404);
});
