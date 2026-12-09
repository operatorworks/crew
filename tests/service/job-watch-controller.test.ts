import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { JobWatchController } from "../../src/service/job-watch-controller.ts";
import { BrokerClientRefused } from "../../src/service/job-broker-client.ts";
import { brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { brokerRegistryIdentity } from "../../src/service/job-broker-process-contract.ts";
import { brokerWatchClaim } from "../../src/service/job-watch-broker-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { qualifyNativeCheckout, checkoutScenarios } from "./job-publication-checkout-fixture.ts";
import { watchFixture } from "./job-watch-fixture.ts";
import type { z } from "zod";

type Target=z.infer<typeof brokerWatchTarget>;
const digest="e".repeat(64);

// SQL/controller behavior with a controlled Root peer. The owned VM journey
// separately qualifies actual first claims, worker execution, and removal.
test("a timer poll applies one observation and retires it without a model or coding slot",async t=>{
  const f=await watchFixture(t);let dispatches=0,retirements=0;
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  const controller=new JobWatchController(f.store,{
    async watchStatus(){assert.fail("A normal tick must use dispatch");},async watchDispatch(target){dispatches++;return {kind:"settled",target:brokerWatchTarget.parse(target),observation:{kind:"complete",collection:f.collection}};},
    async watchRetire(input){const target=brokerWatchTarget.parse(input);retirements++;
      assert.equal((await f.pool.query("SELECT state FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[target.readId])).rows[0].state,"applied");
      return {kind:"removed",target,certificateDigest:digest};},async watchCancel(){assert.fail("A live poll does not cancel Root");},
  });
  assert.equal((await controller.tick(f.key)).kind,"waiting");
  const parked=await controller.tick(f.key);assert.equal(parked.kind,"waiting");if(parked.kind!=="waiting")assert.fail();assert.ok(parked.delayMs>1000);
  assert.equal(dispatches,1);assert.equal(retirements,1);
  assert.equal((await f.pool.query("SELECT retirement_digest FROM birbcrew_ts.job_watch_reads")).rows[0].retirement_digest,digest);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
});

test("a lost removal reply survives controller restart after the active read was cleared",async t=>{
  const f=await watchFixture(t);let dispatches=0,retirements=0;let selected:Target|null=null;
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  const broker={async watchStatus(){assert.fail("A normal tick must use dispatch");},async watchDispatch(input:unknown){const target=brokerWatchTarget.parse(input);selected=target;dispatches++;
    return {kind:"settled" as const,target,observation:{kind:"complete" as const,collection:f.collection}};},
    async watchRetire(input:unknown){const target=brokerWatchTarget.parse(input);assert.deepEqual(target,selected);retirements++;
      if(retirements===1)throw new Error("Lost Root removal reply");return {kind:"removed" as const,target,certificateDigest:digest};},
    async watchCancel(){assert.fail();}};
  await assert.rejects(new JobWatchController(f.store,broker).tick(f.key),/Lost Root removal reply/);
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).activeReadId,null);
  assert.equal((await f.store.transaction(db=>f.watch.retirementTargets(db,f.key))).length,1);
  await new JobWatchController(f.store,broker).tick(f.key);
  assert.equal(dispatches,1);assert.equal(retirements,2);
  assert.deepEqual(await f.store.transaction(db=>f.watch.retirementTargets(db,f.key)),[]);
  assert.ok(selected);const target:Target=selected;
  await assert.rejects(f.store.transaction(db=>f.watch.acknowledgeRetirement(db,{target,certificateDigest:"f".repeat(64)})));
  await assert.rejects(f.store.transaction(db=>f.watch.acknowledgeRetirement(db,{target:{...target,readId:randomUUID()},certificateDigest:digest})));
});

test("Root capacity preserves the same pending read and a settled rate limit backs off without inference",async t=>{
  const f=await watchFixture(t);let selected:Target|null=null,calls=0;
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  const broker={async watchStatus(){assert.fail("A normal tick must use dispatch");},async watchDispatch(input:unknown){const target=brokerWatchTarget.parse(input);calls++;
    if(calls===1){selected=target;throw new BrokerClientRefused("broker_busy");}assert.deepEqual(target,selected);
    return {kind:"settled" as const,target,observation:{kind:"deferred" as const,reason:"rate_limited" as const,retryAfterMs:600000}};},
    async watchRetire(input:unknown){return {kind:"removed" as const,target:brokerWatchTarget.parse(input),certificateDigest:digest};},async watchCancel(){assert.fail();}};
  await new JobWatchController(f.store,broker).tick(f.key);
  const pending=await f.store.transaction(db=>f.watch.get(db,f.key));assert.ok(pending.activeReadId);
  await new JobWatchController(f.store,broker).tick(f.key);
  const saved=await f.store.transaction(db=>f.watch.get(db,f.key));assert.equal(saved.activeReadId,null);assert.equal(saved.lastError,"rate_limited");
  assert.ok(Date.parse(saved.nextPollAt)>Date.now()+590000);assert.equal(calls,2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
});

test("Stop cancels and retires the saved read before its watch workflow ends",async t=>{
  const f=await watchFixture(t);let selected:Target|null=null,cancelled=false;
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  const broker={async watchStatus(){assert.fail("A normal tick must use dispatch");},async watchDispatch(input:unknown){const target=brokerWatchTarget.parse(input);selected=target;return {kind:"pending" as const,target};},
    async watchCancel(input:unknown){const target=brokerWatchTarget.parse(input);assert.deepEqual(target,selected);cancelled=true;return {kind:"pending" as const,target};},
    async watchRetire(input:unknown){assert.equal(cancelled,true);return {kind:"removed" as const,target:brokerWatchTarget.parse(input),certificateDigest:digest};}};
  const controller=new JobWatchController(f.store,broker);await controller.tick(f.key);await f.control("stop");
  assert.equal((await controller.tick(f.key)).kind,"terminal");assert.equal(cancelled,true);
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).lifecycle,"stopped");
  assert.deepEqual(await f.store.transaction(db=>f.watch.retirementTargets(db,f.key)),[]);
});

test("a fresh dispatch observation is retired before one durable follow-up is admitted",async t=>{
  const f=await watchFixture(t);let dispatches=0;
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  await f.record(f.collection,"poll");await f.due();
  // The preceding observation is an already-retired controlled historical read.
  await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET retirement_digest=$1 WHERE state='applied'",[digest]);
  const broker={async watchStatus(){assert.fail("A normal tick must use dispatch");},async watchDispatch(input:unknown){const target=brokerWatchTarget.parse(input);dispatches++;return {kind:"settled" as const,target,
    observation:{kind:"complete" as const,collection:f.collection}};},async watchRetire(input:unknown){return {kind:"removed" as const,target:brokerWatchTarget.parse(input),certificateDigest:digest};},async watchCancel(){assert.fail();}};
  const controller=new JobWatchController(f.store,broker);await controller.tick(f.key);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n,0);
  await new JobWatchController(f.store,broker).tick(f.key);await controller.tick(f.key);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n,1);assert.equal(dispatches,1);
  assert.ok((await f.store.transaction(db=>new JobWatch().get(db,f.key))).activeCycleId);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
});

test("authenticated owner steering wakes a parked watch and makes coding work eligible again",async t=>{
  const f=await watchFixture(t),commandId=randomUUID();
  await f.auth.within(f.actor.header,(db,device)=>f.jobs.admit(db,device,f.key.jobId,{commandId,action:{kind:"message",text:"Prioritize the failing test"}}));
  const wake=await f.pool.query("SELECT revision FROM birbcrew_ts.job_watch_wakeups WHERE watch_id=$1",[f.key.watchId]);assert.equal(wake.rowCount,1);
  await f.store.transaction(db=>f.commands.applyMessage(db,{ownerId:f.key.ownerId,jobId:f.key.jobId,commandId}));
  assert.equal((await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId))).work,"implementing");
});

test("installation restore retires fenced Source watch claims and resumes polling on the fresh broker",async t=>{
  let exercised=false;
  await qualifyNativeCheckout(t,checkoutScenarios[0],undefined,async({f,watch})=>{
    exercised=true;
    const watches=new JobWatch(),starts=new JobPhysicalStarts(f.pool);
    const watchKey={ownerId:watch.ownerId,jobId:watch.jobId,watchId:watch.watchId};
    const {rows:[control]}=await f.pool.query<{installation_id:string;instance_id:string}>("SELECT installation_id,instance_id FROM birbcrew_ts.recovery_control WHERE singleton");
    const sourceIdentity=brokerRegistryIdentity.parse({installationId:control.installation_id,instanceId:control.instance_id,policyDigest:"1".repeat(64)});
    // First seed a pre-restore applied repair_dispatch Source read awaiting retirement;
    // after restore it must NOT satisfy Target repair admission without a fresh read.
    await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
    const priorRepair=await f.store.transaction(db=>watches.reserveRead(db,{...watchKey,purpose:"repair_dispatch"}));
    assert.equal(priorRepair.kind,"reserved");if(priorRepair.kind!=="reserved")assert.fail();
    const priorTarget=brokerWatchTarget.parse({...watchKey,readId:priorRepair.read.readId,sequence:priorRepair.read.sequence,
      requestDigest:priorRepair.read.requestDigest,registrationDigest:canonicalDigest(watch.registration)});
    const priorClaim=brokerWatchClaim.parse({version:1,target:priorTarget,identity:sourceIdentity,slot:1,epoch:1,nonce:"a".repeat(64),handleDigest:"b".repeat(64)});
    assert.equal((await starts.claimWatchRead(priorClaim)).kind,"claimed");
    await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET state='applied',completed_at=clock_timestamp() WHERE read_id=$1",[priorRepair.read.readId]);
    await f.pool.query("UPDATE birbcrew_ts.job_watches SET active_read_id=NULL,next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);

    const reserved=await f.store.transaction(db=>watches.reserveRead(db,{...watchKey,purpose:"poll"}));
    assert.equal(reserved.kind,"reserved");if(reserved.kind!=="reserved")assert.fail();

    const restore=await controlledRestore(t,f.pool);await restore.accept();
    const history=await restore.historyBinding();await restore.recovery.bindRestoredHistory(history,async()=>history.observations);
    const repository=watch.registration.binding.repository;
    const plan=[{repository,repositoryId:99,principalId:123,jobs:[{jobId:watch.jobId,branch:`codex/crew-${watch.jobId}`,commit:null,pulls:[]}]}];
    await restore.recovery.inventoryRestoredGitHub(plan,async()=>({
      repository:{id:99,full_name:"Acme/Widget",html_url:"https://github.com/Acme/Widget",default_branch:"main"},
      principal:{id:123,login:"fixture-principal"},branches:[],pulls:[],
    }));
    await restore.recovery.resume(restore.hooks,restore.manifest);

    // Source's reserved read was discarded and its fenced Source claim + read retirement digests were recorded.
    const {rows:[readRow]}=await f.pool.query("SELECT state,retirement_digest FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[reserved.read.readId]);
    assert.equal(readRow.state,"discarded");assert.match(readRow.retirement_digest,/^[a-f0-9]{64}$/);
    const {rows:[claimRow]}=await f.pool.query("SELECT retired_at,certificate_digest FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[priorRepair.read.readId]);
    assert.ok(claimRow.retired_at);assert.match(claimRow.certificate_digest,/^[a-f0-9]{64}$/);
    assert.deepEqual(await f.store.transaction(db=>watches.retirementTargets(db,watchKey)),[]);
    // Pre-restore Source repair_dispatch read must NOT admit a Target repair cycle.
    assert.deepEqual(await f.store.transaction(db=>watches.admitLatestRead(db,watchKey)),{kind:"fresh_read_required"});

    // Target's fresh broker can now reserve and claim a new watch read on the new target instance.
    await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
    const nextReserved=await f.store.transaction(db=>watches.reserveRead(db,{...watchKey,purpose:"poll"}));
    assert.equal(nextReserved.kind,"reserved");if(nextReserved.kind!=="reserved")assert.fail();
    const {rows:[targetCtrl]}=await f.pool.query<{installation_id:string;instance_id:string}>("SELECT installation_id,instance_id FROM birbcrew_ts.recovery_control WHERE singleton");
    assert.notEqual(targetCtrl.instance_id,control.instance_id);
    const freshTarget=brokerWatchTarget.parse({...watchKey,readId:nextReserved.read.readId,sequence:nextReserved.read.sequence,
      requestDigest:nextReserved.read.requestDigest,registrationDigest:canonicalDigest(watch.registration)});
    const decision=await starts.claimWatchRead(brokerWatchClaim.parse({version:1,target:freshTarget,
      identity:{installationId:targetCtrl.installation_id,instanceId:targetCtrl.instance_id,policyDigest:"4".repeat(64)},
      slot:0,epoch:1,nonce:"5".repeat(64),handleDigest:"6".repeat(64)}));
    assert.equal(decision.kind,"claimed");
  },{metadataBody:"Owned restore watch retirement fixture",minimalWatch:true});
  assert.equal(exercised,true);
});
