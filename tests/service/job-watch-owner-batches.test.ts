import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { watchFixture } from "./job-watch-fixture.ts";

test("applied owner messages coalesce into one bounded batch even without feedback",async t=>{
  const f=await watchFixture(t),empty={...f.collection,feeds:{...f.collection.feeds,reviews:[],checks:[]}};
  const stale=await f.record(empty),key={ownerId:f.key.ownerId,jobId:f.key.jobId};
  const commands:string[]=[];
  for(const text of ["Investigate my selected change.","Keep the exact pasted text 🪶\nAnd these instructions."]){
    const commandId=randomUUID();commands.push(commandId);
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"message",text}}));
    await f.store.transaction(db=>f.commands.applyMessage(db,{...key,commandId}));
  }
  const latest=commands.at(-1);assert.ok(latest);
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).ownerBatchCommandId,latest);
  for(const commandId of commands)await f.store.transaction(db=>f.commands.applyMessage(db,{...key,commandId}));
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).ownerBatchCommandId,latest);
  assert.equal((await f.store.transaction(db=>f.watch.schedule(db,f.key))).purpose,"repair_dispatch");
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:stale.readId}))).kind,"fresh_read_required");
  const {rows:[create]}=await f.pool.query("SELECT command_id FROM birbcrew_ts.job_commands WHERE job_id=$1 AND payload->>'kind'='create'",[key.jobId]);
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_watches SET owner_batch_command_id=$1 WHERE watch_id=$2",[create.command_id,f.key.watchId]),
    /watch batch requires an applied owner message/);
  await f.control("pause");const fresh=await f.record(empty);
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}))).kind,"held");
  await f.control("resume");
  await f.pool.query("UPDATE birbcrew_ts.model_readiness SET checked_at=clock_timestamp()-interval '20 minutes'");
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}))).kind,"held");
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).ownerBatchCommandId,latest);
  await f.pool.query("UPDATE birbcrew_ts.model_readiness SET checked_at=clock_timestamp()");
  const cycle=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}));
  assert.equal(cycle.kind,"cycle");if(cycle.kind!=="cycle")assert.fail();
  assert.equal(cycle.cycle.causeKind,"owner_batch");assert.equal(cycle.cycle.causeKey,`owner:${latest}`);
  assert.equal(cycle.cycle.maxTokens,64000);assert.equal(cycle.cycle.maxTools,100);
  const duration=Date.parse(cycle.cycle.deadline)-Date.parse(cycle.cycle.consumedAt);
  assert.ok(duration>=20*60_000 && duration<=20*60_000+100);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycle_findings")).rows[0].n,0);
  const replay=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}));
  assert.deepEqual(replay,cycle);assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).ownerBatchCommandId,null);
  // Controlled SQL reads cannot grant an execution without an actual Root claim.
  assert.equal((await f.store.transaction(db=>f.watch.beginCycle(db,key))).kind,"fresh_read_required");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n,0);
});

test("a maintenance hold retains owner batch intent and Stop ends it without inference",async t=>{
  const f=await watchFixture(t),key={ownerId:f.key.ownerId,jobId:f.key.jobId},commandId=randomUUID();await f.record();
  await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"message",text:"One bounded owner batch."}}));
  await f.store.transaction(db=>f.commands.applyMessage(db,{...key,commandId}));
  const fresh=await f.record();
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1",[randomUUID()]);
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}))).kind,"held");
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).ownerBatchCommandId,commandId);
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
  await f.control("stop");
  assert.equal((await f.store.transaction(db=>f.watch.schedule(db,f.key))).terminal,true);
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}))).kind,"held");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
});
