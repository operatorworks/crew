import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createJobObserver } from "@birbcrew/client/agui";
import { CrewClient } from "@birbcrew/client";
import { EventSchemas } from "@ag-ui/core/schemas";
import { EventType as E, type Event } from "@ag-ui/core";
import { jobSnapshotSchema } from "@birbcrew/client/contract";
import { createDeviceGateway } from "../../src/service/device-api.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";
import { until } from "../proof/delegation-control-fixture.mts";

async function withFixture(t:Parameters<typeof nativeDatabase>[0],run:(f:Awaited<ReturnType<typeof fixture>>)=>Promise<void>) {
  const f=await fixture(t);
  try {await run(f);} finally {await f.close();}
}
async function fixture(t:Parameters<typeof nativeDatabase>[0]) {
  const f=await nativeDatabase(t),actor=await enrolled(f.auth),second=await enrolled(f.auth,actor.ownerId),foreign=await enrolled(f.auth),jobs=new JobStore();
  const member=await f.store.spawn({ownerId:actor.ownerId,requestId:randomUUID(),engine:"pi",profile:"fixture.v1"});
  const server=createDeviceGateway(f.store);server.listen(0,"127.0.0.1");await once(server,"listening");
  const address=server.address();assert.ok(address && typeof address!=="string");const baseUrl=`http://127.0.0.1:${address.port}`;
  const client=new CrewClient({baseUrl,token:actor.bearer,allowInsecureLoopback:true}),jobId=randomUUID(),key={ownerId:actor.ownerId,jobId};
  await client.createJob(member.memberId,{jobId,commandId:randomUUID(),title:"Observed job",text:"Exact e\u0301 🪶 owner message"});
  const observers:Array<{agent:ReturnType<typeof createJobObserver>;done:Promise<unknown>}>=[];
  const attach=(bearer=actor.bearer,after?:number)=>{
    const agent=createJobObserver({baseUrl,token:bearer,allowInsecureLoopback:true,jobId,after}),events:Event[]=[],outcomes:string[]=[];
    const pending=agent.runAgent({}, {onEvent({event}){events.push(EventSchemas.parse(event));},onRunFinishedEvent({outcome}){outcomes.push(outcome);}});
    const done=pending.then(()=>undefined,(error:unknown)=>error);observers.push({agent,done});
    return {agent,events,outcomes,done,snapshot:()=>jobSnapshotSchema.parse(agent.state)};
  };
  const body={threadId:jobId,runId:randomUUID(),messages:[],tools:[],context:[],state:{},forwardedProps:{}};
  const raw=(input:unknown=body,query="",header=actor.header)=>fetch(baseUrl+`/v1/jobs/${jobId}/events`+query,{method:"POST",headers:{Authorization:header,"Content-Type":"application/json"},body:JSON.stringify(input)});
  return {...f,actor,second,foreign,jobs,key,client,baseUrl,server,attach,body,raw,async close(){
    for(const observer of observers)observer.agent.abortRun();
    await Promise.all(observers.map(observer=>observer.agent.detachActiveRun()));
    server.closeAllConnections();await server.stopped();await new Promise<void>(resolve=>server.close(()=>resolve()));await Promise.allSettled(observers.map(observer=>observer.done));
  }};
}
const state=(events:Event[])=>events.filter(event=>event.type===E.STATE_SNAPSHOT).map(event=>jobSnapshotSchema.parse(event.snapshot));

test("two official observers agree across committed tails, a delayed commit, a fresh join and terminal Stop",async t=>withFixture(t,async f=>{
  const a=f.attach(),b=f.attach(f.second.bearer);
  await until(()=>Promise.resolve(state(a.events).length && state(b.events).length || undefined),"Initial official job observers",5000);
  assert.equal(a.events[0].type,E.RUN_STARTED);assert.equal(a.events[1].type,E.MESSAGES_SNAPSHOT);assert.equal(a.snapshot().cursor,1);
  const message={commandId:randomUUID(),action:{kind:"message" as const,text:"  Next boundary e\u0301\n"}};
  await f.client.jobCommand(f.key.jobId,message);
  await until(()=>Promise.resolve(a.snapshot().cursor===2 && b.snapshot().cursor===2 || undefined),"Committed owner message on both observers",5000);
  let entered!:()=>void,commit!:()=>void;const ready=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{commit=resolve;});
  const writer=f.store.transaction(async db=>{await f.jobs.append(db,f.key.ownerId,f.key.jobId,"model",{kind:"message",messageId:"recorded-model",commandId:null,text:"Committed model text"});entered();await gate;});
  try {await ready;await delay(650);assert.equal(a.snapshot().cursor,2);assert.equal(b.snapshot().cursor,2);} finally {commit();await writer;}
  await until(()=>Promise.resolve(a.snapshot().cursor===3 && b.snapshot().cursor===3 || undefined),"Delayed commit becomes visible",5000);
  const c=f.attach(f.second.bearer,3);await until(()=>Promise.resolve(state(c.events).length || undefined),"Fresh official observer joins",5000);
  assert.deepEqual(a.snapshot().messages,b.snapshot().messages);assert.deepEqual(a.snapshot().messages,c.snapshot().messages);
  assert.deepEqual(a.snapshot().job,c.snapshot().job);
  a.agent.abortRun();await a.agent.detachActiveRun();await a.done;assert.equal((await f.client.job(f.key.jobId)).job.desired,"running");
  // Exercise terminal command application without proposing or executing a model.
  const commands=new JobCommands();await f.store.transaction(async db=>{
    await commands.initialize(db,f.key,{api:"fixture",provider:"fixture",id:"fixture"});
    for(const command of await commands.pending(db,f.key))await commands.applyMessage(db,{...f.key,commandId:command.receipt.commandId});
  });
  const stop=await f.client.jobCommand(f.key.jobId,{commandId:randomUUID(),action:{kind:"stop"}});
  await f.store.transaction(db=>commands.applyControl(db,{...f.key,commandId:stop.commandId}));
  await Promise.all([b.done,c.done]);assert.deepEqual(b.outcomes,["cancelled"]);assert.deepEqual(c.outcomes,["cancelled"]);
  assert.equal(b.snapshot().job.execution.kind,"stopped");assert.equal(c.snapshot().job.execution.kind,"stopped");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n,0);
}));

test("observation accepts only empty official run input and rejects stale cursors and foreign owners before streaming",async t=>withFixture(t,async f=>{
  for(const body of [{...f.body,threadId:randomUUID()},{...f.body,state:{desired:"running"}},{...f.body,forwardedProps:{ownerId:f.actor.ownerId}},
    {...f.body,messages:[{id:randomUUID(),role:"user",content:"Execute this"}]},{...f.body,tools:[{name:"run_command",description:"Untrusted",parameters:{}}]},
    {...f.body,context:[{description:"Owner",value:"Untrusted"}]}])assert.equal((await f.raw(body)).status,400);
  assert.equal((await f.raw(f.body,"?after=0")).status,410);
  assert.equal((await f.raw(f.body,"?after=-1")).status,400);
  assert.equal((await f.raw(f.body,"?after=1&after=1")).status,400);
  assert.equal((await f.raw(f.body,"",f.foreign.header)).status,404);
  assert.equal((await f.raw(f.body,"","Bearer static-token")).status,401);
  assert.equal((await f.client.job(f.key.jobId)).cursor,1);
  assert.equal(f.server.observerStats().observers,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n,0);
}));

test("a lagging observer recovers from a fresh snapshot and device revocation closes only its own stream",async t=>withFixture(t,async f=>{
  const old=f.attach();await until(()=>Promise.resolve(state(old.events).length || undefined),"Initial observation",5000);
  await f.store.transaction(async db=>{for(let i=0;i<260;i++)await f.jobs.append(db,f.key.ownerId,f.key.jobId,"model",{kind:"message",messageId:`recorded-${i}`,commandId:null,text:`Recorded ${i}`});});
  await until(()=>Promise.resolve(old.events.some(event=>event.type===E.RUN_ERROR && event.code==="CURSOR_EXPIRED") || undefined),"Bounded tail expiry",5000);await old.done;
  const a=f.attach(),b=f.attach(f.second.bearer);await until(()=>Promise.resolve(state(a.events).length && state(b.events).length || undefined),"Canonical recovery on both devices",5000);
  assert.equal(a.snapshot().cursor,261);assert.equal(a.snapshot().messages.length,100);assert.equal(a.snapshot().omittedMessages,161);
  const start=Date.now();await f.auth.within(f.second.header,db=>f.auth.revoke(db,f.actor.ownerId,f.actor.deviceId));
  await Promise.race([a.done,delay(4500).then(()=>{throw new Error("Revoked job observation did not close");})]);assert.ok(Date.now()-start<4500);
  assert.equal((await f.auth.within(f.second.header,db=>f.jobs.get(db,f.key.ownerId,f.key.jobId))).desired,"running");
  const next=randomUUID();await f.store.transaction(db=>f.jobs.append(db,f.key.ownerId,f.key.jobId,"model",{kind:"message",messageId:next,commandId:null,text:"Other device remains connected"}));
  await until(()=>Promise.resolve(b.snapshot().messages.at(-1)?.messageId===next || undefined),"Remaining device stays connected",5000);
}));

test("the documented Last-Event-ID header enforces cursor expiry and rejects conflicting query cursors",async t=>withFixture(t,async f=>{
  const request=(cursor:string,query="")=>fetch(f.baseUrl+`/v1/jobs/${f.key.jobId}/events`+query,{method:"POST",signal:AbortSignal.timeout(5000),headers:{Authorization:f.actor.header,"Content-Type":"application/json","Last-Event-ID":cursor},body:JSON.stringify(f.body)});
  assert.equal((await request("0")).status,410);
  assert.equal((await request("-1")).status,400);
  assert.equal((await request("01")).status,400);
  assert.equal((await request("1","?after=0")).status,400);
  const response=await request("1","?after=1");assert.equal(response.status,200);await response.body?.cancel();
  assert.equal((await f.client.job(f.key.jobId)).cursor,1);
}));

test("official observers retain exact messages at the maximum encoded canonical window",async t=>withFixture(t,async f=>{
  const a=f.attach();await until(()=>Promise.resolve(state(a.events).length || undefined),"Initial large-window observer",5000);
  const text="e\u0301 🪶\u0001".repeat(4000);
  await f.store.transaction(async db=>{for(let i=0;i<100;i++)await f.jobs.append(db,f.key.ownerId,f.key.jobId,"model",{kind:"message",messageId:`large-${i}`,commandId:null,text});});
  await until(()=>Promise.resolve(a.snapshot().cursor===101 || undefined),"Maximum encoded window on an official observer",5000);
  const b=f.attach();await until(()=>Promise.resolve(state(b.events).length || undefined),"Second official large-window observer",5000);
  assert.deepEqual(a.snapshot().messages,b.snapshot().messages);assert.ok(a.snapshot().messages.length>0 && a.snapshot().messages.length<100);
  assert.equal(a.snapshot().omittedMessages,101-a.snapshot().messages.length);assert.ok(a.snapshot().messages.every(message=>message.text===text));
  assert.ok(Buffer.byteLength(JSON.stringify([a.snapshot().messages,a.snapshot().activeTools,a.snapshot().cards]))<=1_048_576);
}));
