import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobObservation } from "../../src/service/job-observation.ts";
import { watchFixture } from "./job-watch-fixture.ts";

test("PR observation and bounded repair status advance the public cursor without changing owner decision revisions",async t=>{
  const f=await watchFixture(t),observation=new JobObservation(),key={ownerId:f.key.ownerId,jobId:f.key.jobId};
  const snapshot=()=>f.auth.withinSnapshot(f.actor.header,db=>observation.snapshot(db,key));
  const initial=await snapshot();assert.equal(initial.watch?.lastCheckedAt,null);assert.equal(initial.watch?.repair.kind,"watching");
  await f.record();const observed=await snapshot();assert.ok(observed.watch?.lastCheckedAt);assert.ok(observed.cursor>initial.cursor);
  assert.equal(observed.job.revision,initial.job.revision);assert.equal(observed.watch?.repair.kind,"retry_wait");
  await f.due();const read=await f.record(),admitted=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));
  assert.equal(admitted.kind,"cycle");if(admitted.kind!=="cycle")assert.fail();
  const queued=await snapshot();assert.deepEqual(queued.watch?.repair,{kind:"repairing",phase:"queued",origin:"automatic",deadline:admitted.cycle.deadline});
  await f.store.transaction(db=>f.watch.cycleBoundary(db,{...f.key,cycleId:admitted.cycle.cycleId,kind:"stop",reason:"timed_out"}));
  const stopping=await snapshot();assert.equal(stopping.watch?.repair.kind,"repairing");
  if(stopping.watch?.repair.kind!=="repairing")assert.fail();assert.equal(stopping.watch.repair.phase,"stopping");
  await f.store.transaction(db=>f.watch.finish(db,{...f.key,cycleId:admitted.cycle.cycleId,completion:{outcome:"timed_out"}}));
  const retry=await snapshot();assert.equal(retry.watch?.repair.kind,"retry_wait");assert.equal(retry.watch?.lastRepairOutcome,"timed_out");
  assert.ok(retry.cursor>queued.cursor);assert.equal(retry.job.revision,initial.job.revision);
  assert.doesNotMatch(JSON.stringify(retry.watch),/Untrusted|registration|policyDigest|operationId|nonce/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
});

test("a public budget wait gives its reset time and owner intent takes priority while waiting for a fresh read",async t=>{
  const f=await watchFixture(t),observation=new JobObservation(),key={ownerId:f.key.ownerId,jobId:f.key.jobId};
  await f.record();
  for(const outcome of ["completed","timed_out","tool_limit"] as const){
    await f.due();const read=await f.record(),admitted=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));
    assert.equal(admitted.kind,"cycle");if(admitted.kind!=="cycle")assert.fail();
    await f.store.transaction(db=>f.watch.finish(db,{...f.key,cycleId:admitted.cycle.cycleId,completion:{outcome}}));
  }
  await f.due();const read=await f.record();
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}))).kind,"budget_wait");
  const parked=await f.auth.withinSnapshot(f.actor.header,db=>observation.snapshot(db,key));assert.equal(parked.watch?.repair.kind,"budget_wait");
  assert.equal(parked.watch?.lastRepairOutcome,"tool_limit");
  if(parked.watch?.repair.kind!=="budget_wait")assert.fail();assert.ok(Date.parse(parked.watch.repair.at)>Date.now());
  const commandId=randomUUID();await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"message",text:"One bounded owner batch."}}));
  await f.store.transaction(db=>f.commands.applyMessage(db,{...key,commandId}));
  const owner=await f.auth.withinSnapshot(f.actor.header,db=>observation.snapshot(db,key));assert.equal(owner.watch?.repair.kind,"awaiting_read");
  assert.ok(owner.cursor>parked.cursor);
});

test("public watch health retains the last successful read and recovery remains held ahead of budget reset",async t=>{
  const f=await watchFixture(t),observation=new JobObservation(),key={ownerId:f.key.ownerId,jobId:f.key.jobId};await f.record();
  const success=await f.auth.withinSnapshot(f.actor.header,db=>observation.snapshot(db,key));
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  const read=await f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"poll"}));assert.equal(read.kind,"reserved");if(read.kind!=="reserved")assert.fail();
  await f.store.transaction(db=>f.watch.recordReadFailure(db,{...f.key,readId:read.read.readId,reason:"rate_limited",retryAfterMs:60000}));
  const failure=await f.auth.withinSnapshot(f.actor.header,db=>observation.snapshot(db,key));
  assert.equal(failure.watch?.readFailure,"rate_limited");assert.equal(failure.watch?.lastCheckedAt,success.watch?.lastCheckedAt);
  assert.ok(failure.watch && Date.parse(failure.watch.nextCheckAt)>Date.now()+59000);
  // Controlled journal state tests display precedence, not physical recovery authority.
  await f.pool.query("UPDATE birbcrew_ts.job_watch_findings SET resolution='recovery_required',evidence=$1",[JSON.stringify({controlledOperation:randomUUID()})]);
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET mode='budget_wait',budget_reset_at=clock_timestamp()-interval '1 second'");
  const held=await f.auth.withinSnapshot(f.actor.header,db=>observation.snapshot(db,key));assert.equal(held.watch?.repair.kind,"recovery_required");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
});
