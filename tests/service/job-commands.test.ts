import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobStore } from "../../src/service/job-store.ts";
import { NativeApiError } from "../../src/service/device-auth.ts";
import { enrolled,nativeDatabase } from "./native-fixtures.ts";

const conflict=(error: unknown) => error instanceof NativeApiError && error.code === "command_conflict";

test("agent creation receipts cover display name, exact instructions and immutable selected profile atomically",async t => {
  const {store,pool}=await nativeDatabase(t);
  const input={ownerId:randomUUID(),requestId:randomUUID(),engine:"pi" as const,profile:"fixture.v1",displayName:"Ada",instructions:"  keep this\n"};
  const members=await Promise.all([store.spawn(input),store.spawn(input)]);
  assert.equal(members[0].memberId,members[1].memberId);
  assert.equal(members[0].displayName,"Ada");
  for(const change of [{displayName:"Grace"},{instructions:"keep this\n"},{profile:"other.v1"}]) await assert.rejects(store.spawn({...input,...change}),conflict);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.members")).rows[0].n,1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.agent_creation_receipts")).rows[0].n,1);
});

test("job admission retries preserve one job, exact text, immutable memory snapshot, episode, command and wakeup",async t => {
  const {store,pool,auth}=await nativeDatabase(t),a=await enrolled(auth),jobs=new JobStore();
  const member=await store.spawn({ownerId:a.ownerId,requestId:randomUUID(),engine:"pi",profile:"fixture.v1",instructions:"Be precise"});
  await pool.query(`INSERT INTO birbcrew_ts.member_memories(owner_id,member_id,create_request_id,body) VALUES($1,$2,$3,'owner memory')`,[a.ownerId,member.memberId,randomUUID()]);
  const input={jobId:randomUUID(),commandId:randomUUID(),title:"Issue",text:"  é e\u0301 🪶\n"};
  const receipts=await Promise.all(Array.from({length:5},(_,n) => auth.within(a.header,(db,actor) => jobs.create(db,actor,n%2 ? member.memberId : member.memberId.toUpperCase(),input))));
  assert.ok(receipts.every(receipt => JSON.stringify(receipt) === JSON.stringify(receipts[0])));
  assert.equal(receipts[0].outcome.kind,"admitted");
  const row=(await pool.query("SELECT * FROM birbcrew_ts.coding_jobs")).rows[0];
  assert.equal(row.memory_snapshot[0].body,"owner memory");assert.match(row.instructions,/Be precise/);
  assert.equal(row.state.memberId,member.memberId);assert.equal(row.state.work,"blocked");assert.equal(row.state.execution.kind,"idle");
  for(const table of ["coding_jobs","job_episodes","job_commands","job_events","job_wakeups"]) assert.equal((await pool.query(`SELECT count(*)::int AS n FROM birbcrew_ts.${table}`)).rows[0].n,1,table);
  const page=await store.transaction(db => jobs.history(db,a.ownerId,input.jobId,{}));assert.equal(page.events[0].payload.kind,"message");
  assert.deepEqual(page.events[0].payload,{kind:"message",messageId:input.commandId,commandId:input.commandId,text:input.text});
  await assert.rejects(auth.within(a.header,(db,actor) => jobs.create(db,actor,member.memberId,{...input,text:input.text.trim()})),conflict);
  await assert.rejects(auth.within(a.header,(db,actor) => jobs.create(db,actor,member.memberId,{...input,jobId:randomUUID()})),conflict);
  assert.deepEqual(await store.transaction(db => jobs.receipt(db,a.ownerId,input.jobId,input.commandId)),receipts[0]);
});

test("cross-device owner commands remain ordered; foreign owners cannot observe and conflicting reuse fails",async t => {
  const {store,auth,pool}=await nativeDatabase(t),a=await enrolled(auth),b=await enrolled(auth,a.ownerId),foreign=await enrolled(auth),jobs=new JobStore();
  const member=await store.spawn({ownerId:a.ownerId,requestId:randomUUID(),engine:"pi",profile:"fixture.v1"});
  const jobId=randomUUID();await auth.within(a.header,(db,actor) => jobs.create(db,actor,member.memberId,{jobId,commandId:randomUUID(),title:"t",text:"initial"}));
  const commands=Array.from({length:20},(_,n) => ({commandId:randomUUID(),action:{kind:"message",text:`message ${n}`}}));
  const receipts=await Promise.all(commands.map((command,n) => auth.within(n%2 ? a.header:b.header,(db,actor) => jobs.admit(db,actor,jobId,command))));
  assert.deepEqual(receipts.map(r => r.admissionSequence).sort((x,y)=>x-y),Array.from({length:20},(_,n)=>n+2));
  const repeated=await auth.within(b.header,(db,actor)=>jobs.admit(db,actor,jobId,commands[0]));assert.deepEqual(repeated,receipts[0]);
  await assert.rejects(auth.within(a.header,(db,actor)=>jobs.admit(db,actor,jobId,{...commands[0],action:{kind:"stop"}})),conflict);
  await assert.rejects(auth.within(foreign.header,(db,actor)=>jobs.get(db,actor.ownerId,jobId)),error => error instanceof NativeApiError && error.code === "not_found");
  const page=await store.transaction(db=>jobs.history(db,a.ownerId,jobId,{limit:10}));assert.equal(page.events.length,10);assert.equal(page.next,10);
  const more=await store.transaction(db=>jobs.history(db,a.ownerId,jobId,{after:page.next}));assert.equal(more.events.length,11);assert.equal(more.next,null);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
});

test("delayed event commit prevents another writer from committing a later sequence first",async t => {
  const {store,auth,pool}=await nativeDatabase(t),a=await enrolled(auth),jobs=new JobStore();
  const member=await store.spawn({ownerId:a.ownerId,requestId:randomUUID(),engine:"pi",profile:"fixture.v1"});
  const jobId=randomUUID();await auth.within(a.header,(db,actor)=>jobs.create(db,actor,member.memberId,{jobId,commandId:randomUUID(),title:"t",text:"initial"}));
  const db=await pool.connect();await db.query("BEGIN");
  try {
    await jobs.append(db,a.ownerId,jobId,"system",{kind:"message",messageId:"first",commandId:null,text:"first"});
    let settled=false;
    const second=store.transaction(async other=>{await jobs.append(other,a.ownerId,jobId,"system",{kind:"message",messageId:"second",commandId:null,text:"second"});settled=true;});
    await new Promise(resolve=>setTimeout(resolve,50));assert.equal(settled,false);
    assert.equal((await store.transaction(other=>jobs.history(other,a.ownerId,jobId,{}))).events.length,1);
    await db.query("COMMIT");await second;
    assert.deepEqual((await store.transaction(other=>jobs.history(other,a.ownerId,jobId,{}))).events.map(e=>e.sequence),[1,2,3]);
  } finally {await db.query("ROLLBACK");db.release();}
});
