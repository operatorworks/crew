import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { jobWatchPolicy } from "../../src/service/job-watch-contract.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { jobWatchFeedbackSource } from "../../src/service/job-watch-feedback.ts";
import { jobWatchCollection } from "../../src/service/job-github-watch-contract.ts";
import { watchFixture } from "./job-watch-fixture.ts";

test("publication reads require an explicitly named reserved repair write",async t=>{
  const f=await watchFixture(t);
  await assert.rejects(f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"publication"})));
  await assert.rejects(f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"publication",operationId:randomUUID()})),
    /publication observation has no matching repair operation/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_reads")).rows[0].n,0);
});

test("duplicate polls and concurrent admission coalesce feedback into one recoverable cycle and one wake",async t=>{
  const f=await watchFixture(t),read=await f.record();
  const before=await f.store.transaction(db=>f.watch.get(db,f.key));
  await Promise.all(Array.from({length:6},()=>f.store.transaction(db=>f.watch.recordRead(db,{...f.key,readId:read.readId,collection:f.collection}))));
  assert.deepEqual(await f.store.transaction(db=>f.watch.get(db,f.key)),before);
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}))).kind,"not_due");
  await f.due();
  const fresh=await f.record(),revision=(await f.pool.query("SELECT last_admission FROM birbcrew_ts.coding_jobs WHERE job_id=$1",[f.key.jobId])).rows[0].last_admission;
  const admissions=await Promise.all(Array.from({length:6},()=>f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}))));
  const cycles=admissions.flatMap(result=>result.kind==="cycle"?[result.cycle.cycleId]:[]);
  assert.equal(cycles.length,6);assert.equal(new Set(cycles).size,1);
  assert.equal(Number((await f.pool.query("SELECT last_admission FROM birbcrew_ts.coding_jobs WHERE job_id=$1",[f.key.jobId])).rows[0].last_admission),Number(revision)+1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n,1);
  const findings=await f.pool.query("SELECT resolution,active_cycle_id,source FROM birbcrew_ts.job_watch_findings ORDER BY feed");
  assert.equal(findings.rows.length,2);assert.ok(findings.rows.every(row=>row.resolution==="pending"&&row.active_cycle_id===cycles[0]));
  const sources=findings.rows.map(row=>jobWatchFeedbackSource.parse(codingJson.read(row.source)));
  assert.equal(sources.find(source=>source.feed==="review")?.value.body,"Untrusted owner-authored review\u0001");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
});

test("concurrent read reservations join one identity without a coding slot",async t=>{
  const f=await watchFixture(t);
  const values=await Promise.all(Array.from({length:8},()=>f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"repair_dispatch"}))));
  const ids=values.flatMap(value=>value.kind==="reserved"?[value.read.readId]:[]);
  assert.equal(ids.length,8);assert.equal(new Set(ids).size,1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_reads")).rows[0].n,1);
});

test("timeout keeps findings pending; unchanged polls do not retry until a durable retry timer and fresh dispatch read",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const read=await f.record();
  const first=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));assert.equal(first.kind,"cycle");if(first.kind!=="cycle")assert.fail();
  await f.store.transaction(db=>f.watch.finish(db,{...f.key,cycleId:first.cycle.cycleId,completion:{outcome:"timed_out"}}));
  const restored=new JobWatch(),saved=await f.store.transaction(db=>restored.get(db,f.key));
  assert.ok(saved.retryDueAt);assert.equal(saved.coalesceDueAt,null);assert.equal(saved.activeCycleId,null);
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  const unchanged=await f.record(f.collection,"poll");
  assert.equal((await f.store.transaction(db=>restored.admit(db,{...f.key,readId:unchanged.readId}))).kind,"not_due");
  await f.due("retry");
  assert.equal((await f.store.transaction(db=>restored.admit(db,{...f.key,readId:unchanged.readId}))).kind,"fresh_read_required");
  const fresh=await f.record(),next=await f.store.transaction(db=>restored.admit(db,{...f.key,readId:fresh.readId}));
  assert.equal(next.kind,"cycle");if(next.kind!=="cycle")assert.fail();assert.notEqual(next.cycle.cycleId,first.cycle.cycleId);assert.equal(next.cycle.causeKind,"retry");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE resolution<>'pending'")).rows[0].n,0);
});

test("rolling repair budget notifies once and reset restores eligibility without bypassing Pause or model readiness",async t=>{
  const f=await watchFixture(t);await f.record();const consumed:string[]=[];
  for(let index=0;index<3;index++){
    await f.due(index===0?"coalesce":"retry");const read=await f.record(),result=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));
    assert.equal(result.kind,"cycle");if(result.kind!=="cycle")assert.fail();consumed.push(result.cycle.cycleId);
    await f.store.transaction(db=>f.watch.finish(db,{...f.key,cycleId:result.cycle.cycleId,completion:{outcome:"timed_out"}}));
  }
  await f.due("retry");const read=await f.record();assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}))).kind,"budget_wait");
  const repeated=await f.record();await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:repeated.readId}));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_notifications WHERE kind='budget_wait'")).rows[0].n,1);
  await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '25 hours'");await f.due("budget_reset");
  await f.control("pause");const paused=await f.record();
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:paused.readId}))).kind,"held");
  await f.control("resume");await f.pool.query("UPDATE birbcrew_ts.model_readiness SET checked_at=clock_timestamp()-interval '16 minutes'");
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:paused.readId}))).kind,"held");
  await f.pool.query("UPDATE birbcrew_ts.model_readiness SET checked_at=clock_timestamp()");const fresh=await f.record();
  const reset=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}));assert.equal(reset.kind,"cycle");if(reset.kind!=="cycle")assert.fail();
  assert.equal(reset.cycle.causeKind,"budget_reset");assert.ok(!consumed.includes(reset.cycle.cycleId));
});

test("per-cycle maximum token/tool reservations are durable and one push cannot be spent twice",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const read=await f.record(),admission=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));
  assert.equal(admission.kind,"cycle");if(admission.kind!=="cycle")assert.fail();const scope={...f.key,cycleId:admission.cycle.cycleId},reservationId=randomUUID();
  for(let count=0;count<2;count++)assert.equal((await f.store.transaction(db=>f.watch.reserveBudget(db,{...scope,reservationId,kind:"model",amount:64000}))).kind,"reserved");
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...scope,reservationId:randomUUID(),kind:"model",amount:1})),{kind:"exhausted",reason:"token_limit"});
  assert.equal((await f.store.transaction(db=>f.watch.reserveBudget(db,{...scope,reservationId:randomUUID(),kind:"tool",amount:100}))).kind,"reserved");
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...scope,reservationId:randomUUID(),kind:"tool",amount:1})),{kind:"exhausted",reason:"tool_limit"});
  const pushId=randomUUID();for(let count=0;count<2;count++)assert.equal((await f.store.transaction(db=>f.watch.reserveBudget(db,{...scope,reservationId:pushId,kind:"push",amount:1}))).kind,"reserved");
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...scope,reservationId:randomUUID(),kind:"push",amount:1})),{kind:"exhausted",reason:"push_limit"});
  const saved=await f.store.transaction(db=>f.watch.cycle(db,scope));assert.equal(saved.reservedTokens,64000);assert.equal(saved.reservedTools,100);assert.equal(saved.pushOperationId,pushId);
});

test("pending owner steering and installation hold prevent automatic admission while retaining findings",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const read=await f.record();
  await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,f.key.jobId,{commandId:randomUUID(),action:{kind:"message",text:"Owner priority"}}));
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}))).kind,"held");
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1",[randomUUID()]);
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}))).kind,"held");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE resolution='pending'")).rows[0].n,2);
});

test("merge cancels a queued repair and sends one terminal notification; a running repair retains cancellation ownership",async t=>{
  for(const running of [false,true])await t.test(String(running),async t=>{
    const f=await watchFixture(t);await f.record();await f.due();const read=await f.record(),admission=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));
    assert.equal(admission.kind,"cycle");if(admission.kind!=="cycle")assert.fail();
    if(running)await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET state='running' WHERE cycle_id=$1",[admission.cycle.cycleId]);
    const collection={...f.collection,feeds:{...f.collection.feeds,pull:{...f.collection.feeds.pull,state:"closed" as const,merged_at:new Date().toISOString()}}};
    const merged=await f.record(collection);
    await f.store.transaction(db=>f.watch.recordRead(db,{...f.key,readId:merged.readId,collection}));
    const saved=await f.store.transaction(db=>f.watch.get(db,f.key)),cycle=await f.store.transaction(db=>f.watch.cycle(db,{...f.key,cycleId:admission.cycle.cycleId}));
    assert.equal(saved.lifecycle,"merged");assert.equal((await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId))).work,"merged");
    assert.equal(cycle.state,running?"cancel_requested":"cancelled");assert.equal(saved.activeCycleId,running?cycle.cycleId:null);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_notifications WHERE kind='merged'")).rows[0].n,1);
  });
});

test("an edited review shares the original coalescence deadline with failed CI and produces one current digest set",async t=>{
  const f=await watchFixture(t);await f.record();const before=await f.store.transaction(db=>f.watch.get(db,f.key));
  const edited={...f.collection,feeds:{...f.collection.feeds,reviews:f.collection.feeds.reviews.map(value=>({...value,body:"Edited feedback"}))}};
  await f.record(edited);assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).coalesceDueAt,before.coalesceDueAt);
  await f.due();const read=await f.record(edited),admission=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));
  assert.equal(admission.kind,"cycle");if(admission.kind!=="cycle")assert.fail();
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycle_findings WHERE cycle_id=$1",[admission.cycle.cycleId])).rows[0].n,2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE resolution='superseded'")).rows[0].n,1);
});

test("Stop discards an in-flight observation idempotently and prevents another poll without modifying the PR",async t=>{
  const f=await watchFixture(t),pending=await f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"repair_dispatch"}));
  assert.equal(pending.kind,"reserved");if(pending.kind!=="reserved")assert.fail();
  await f.control("stop");
  for(let index=0;index<2;index++)await f.store.transaction(db=>f.watch.recordRead(db,{...f.key,readId:pending.read.readId,collection:f.collection}));
  const saved=await f.store.transaction(db=>f.watch.get(db,f.key));assert.equal(saved.lifecycle,"stopped");assert.equal(saved.activeReadId,null);
  assert.equal((await f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"repair_dispatch"}))).kind,"ended");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n,0);
});

test("repair admission requires the newest bound head and addressed review content stays addressed across a push",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const old=await f.record();
  // Controlled prior resolution evidence isolates carry-over semantics. Actual
  // repair evidence admission is qualified with the execution integration.
  await f.pool.query("UPDATE birbcrew_ts.job_watch_findings SET resolution='addressed',evidence=$1 WHERE feed='review'",[JSON.stringify({controlledEvidence:true})]);
  const head="c".repeat(40),changed={...f.collection,feeds:{...f.collection.feeds,pull:{...f.collection.feeds.pull,head:{...f.collection.feeds.pull.head,sha:head}},
    checks:f.collection.feeds.checks.map(value=>({...value,id:21,head_sha:head,url:value.url.replace('/20','/21')}))}};
  await f.record(changed);
  assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:old.readId}))).kind,"fresh_read_required");
  const fresh=await f.record(changed),result=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}));
  assert.equal(result.kind,"cycle");if(result.kind!=="cycle")assert.fail();assert.equal(result.cycle.headSha,head);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE feed='review' AND resolution='addressed'")).rows[0].n,2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycle_findings WHERE cycle_id=$1",[result.cycle.cycleId])).rows[0].n,1);
});

test("budget reset does not change recovery-required finding resolution",async t=>{
  const f=await watchFixture(t);await f.record();
  await f.pool.query("UPDATE birbcrew_ts.job_watch_findings SET resolution='recovery_required',evidence=$1",[JSON.stringify({controlledOperation:randomUUID()})]);
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET coalesce_due_at=NULL,mode='budget_wait' WHERE watch_id=$1",[f.key.watchId]);await f.due("budget_reset");
  const fresh=await f.record(),result=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}));assert.equal(result.kind,"no_findings");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE resolution='recovery_required'")).rows[0].n,2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n,0);
});

test("settled read errors keep last good observations, back off, and notify once without authorizing repair",async t=>{
  const f=await watchFixture(t),review={...f.collection.feeds.reviews[0],body:"x".repeat(100_000)};
  const collection=jobWatchCollection.parse({...f.collection,feeds:{...f.collection.feeds,reviews:[review]},cache:{...f.collection.cache,
    pages:[{feed:"reviews",path:"/repos/crew-fixture/repository/pulls/17/reviews?per_page=100&page=1",etag:'"owned-large-page"',lastModified:null,link:null,value:[review]}]}});
  await f.record(collection);const before=await f.store.transaction(db=>f.watch.get(db,f.key));
  assert.ok(Buffer.byteLength(JSON.stringify(before.cache))>100_000);
  for(let index=0;index<4;index++){
    const reserved=await f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"repair_dispatch"}));assert.equal(reserved.kind,"reserved");if(reserved.kind!=="reserved")assert.fail();
    const input={...f.key,readId:reserved.read.readId,reason:"rate_limited",retryAfterMs:180_000};
    await f.store.transaction(db=>f.watch.recordReadFailure(db,input));const saved=await f.store.transaction(db=>f.watch.get(db,f.key));
    await f.store.transaction(db=>f.watch.recordReadFailure(db,input));assert.deepEqual(await f.store.transaction(db=>f.watch.get(db,f.key)),saved);
    assert.equal(saved.lastSuccessAt,before.lastSuccessAt);assert.deepEqual(saved.cache,before.cache);assert.equal(saved.errorCount,index+1);
    assert.ok(Date.parse(saved.nextPollAt)-Date.now()>170_000);
    assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:reserved.read.readId}))).kind,"not_due");
  }
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_notifications WHERE kind='github_unavailable'")).rows[0].n,1);
  const good=await f.record(collection),saved=await f.store.transaction(db=>f.watch.get(db,f.key));assert.equal(saved.errorCount,0);assert.equal(saved.lastError,null);
  assert.equal((await f.store.transaction(db=>f.watch.read(db,{...f.key,readId:good.readId}))).request,null);
  assert.ok((await f.pool.query("SELECT max(octet_length(request::text))::int AS bytes FROM birbcrew_ts.job_watch_reads")).rows[0].bytes<1024);
});

test("a closed unmerged PR remains distinct from a merge",async t=>{
  const f=await watchFixture(t);await f.record({...f.collection,feeds:{...f.collection.feeds,pull:{...f.collection.feeds.pull,state:"closed",merged_at:null}}});
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).lifecycle,"closed_unmerged");
  assert.equal((await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId))).work,"closed_unmerged");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_notifications WHERE kind='merged'")).rows[0].n,0);
});

test("one repair admits a bounded feedback batch and retains the remaining pending findings",async t=>{
  const f=await watchFixture(t),prototype=f.collection.feeds.reviews[0];assert.ok(prototype);
  const count=jobWatchPolicy.findingsPerCycle+2;
  const reviews=Array.from({length:count},(_,index)=>({...prototype,id:1000+index,body:`Investigate finding ${index}`,
    html_url:`https://github.com/crew-fixture/repository/pull/17#pullrequestreview-${1000+index}`}));
  const collection=jobWatchCollection.parse({...f.collection,feeds:{...f.collection.feeds,reviews,checks:[]}});
  await f.record(collection);await f.due();const fresh=await f.record(collection);
  const admitted=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}));assert.equal(admitted.kind,"cycle");if(admitted.kind!=="cycle")assert.fail();
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycle_findings WHERE cycle_id=$1",[admitted.cycle.cycleId])).rows[0].n,jobWatchPolicy.findingsPerCycle);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE resolution='pending' AND active_cycle_id IS NULL")).rows[0].n,2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
});
