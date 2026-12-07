import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";
import { drainMaintenanceWatches } from "../../src/service/installation-maintenance-watches.ts";
import { brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { watchFixture } from "./job-watch-fixture.ts";

async function reserve(f:Awaited<ReturnType<typeof watchFixture>>){
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[f.key.watchId]);
  const value=await f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"poll"}));
  assert.equal(value.kind,"reserved");if(value.kind!=="reserved")assert.fail();
  return brokerWatchTarget.parse({...f.key,readId:value.read.readId,sequence:value.read.sequence,
    requestDigest:value.read.requestDigest,registrationDigest:canonicalDigest(f.registration)});
}

// These peers control only Root replies. Actual pre-claim and claimed readers
// are covered by the owned VM proof and its kernel-backed retirement checks.
test("maintenance discards an unclaimed read and retains its cleanup without stopping the watch",async t=>{
  const f=await watchFixture(t),target=await reserve(f),maintenance=new InstallationMaintenance(f.pool),holdId=randomUUID(),digest="d".repeat(64);
  await maintenance.begin({holdId,purpose:"backup"});let cancels=0,statuses=0;
  const broker={async watchCancel(input:unknown){assert.deepEqual(brokerWatchTarget.parse(input),target);cancels++;
      const {rows:[row]}=await f.pool.query("SELECT state,maintenance_hold_id FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[target.readId]);
      assert.deepEqual(row,{state:"discarded",maintenance_hold_id:holdId});return {kind:"pending" as const,target};},
    async watchStatus(input:unknown){assert.deepEqual(brokerWatchTarget.parse(input),target);statuses++;return {kind:"removed" as const,target,certificateDigest:digest};},
    async watchRetire():Promise<never>{assert.fail("Already removed Root history requires no new physical removal");}};
  assert.deepEqual(await drainMaintenanceWatches({store:f.store,broker,holdId}),{examined:1,interrupted:1,remaining:0});
  assert.deepEqual(await drainMaintenanceWatches({store:f.store,broker,holdId}),{examined:0,interrupted:0,remaining:0});
  assert.equal(cancels,1);assert.equal(statuses,1);
  const watch=await f.store.transaction(db=>f.watch.get(db,f.key));assert.equal(watch.lifecycle,"open");assert.equal(watch.activeReadId,null);
  assert.equal((await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId))).desired,"running");
  assert.equal((await f.pool.query("SELECT retirement_digest FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[target.readId])).rows[0].retirement_digest,digest);
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET maintenance_hold_id=NULL WHERE read_id=$1",[target.readId]),{code:"55000"});
});

test("a wrong target or released maintenance identity cannot cancel a later reservation",async t=>{
  const f=await watchFixture(t),target=await reserve(f),maintenance=new InstallationMaintenance(f.pool),holdId=randomUUID();
  await maintenance.begin({holdId,purpose:"backup"});
  await assert.rejects(f.store.transaction(db=>f.watch.interruptUnclaimedForMaintenance(db,{target,holdId:randomUUID()})),{code:"operation_conflict"});
  await assert.rejects(f.store.transaction(db=>f.watch.interruptUnclaimedForMaintenance(db,
    {target:{...target,requestDigest:"0".repeat(64)},holdId})),{code:"operation_conflict"});
  assert.equal((await f.store.transaction(db=>f.watch.read(db,{...f.key,readId:target.readId}))).state,"reserved");
  await f.store.transaction(db=>f.watch.interruptUnclaimedForMaintenance(db,{target,holdId}));
  await maintenance.release(holdId);const later=await reserve(f);assert.notEqual(later.readId,target.readId);
  await assert.rejects(f.store.transaction(db=>f.watch.interruptUnclaimedForMaintenance(db,{target:later,holdId})),{code:"operation_conflict"});
  assert.equal((await f.store.transaction(db=>f.watch.read(db,{...f.key,readId:later.readId}))).state,"reserved");
  assert.equal((await f.pool.query("SELECT maintenance_hold_id FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[later.readId])).rows[0].maintenance_hold_id,null);
});

test("a late drain cleans only its saved target and never reserves work after hold release",async t=>{
  const f=await watchFixture(t),target=await reserve(f),maintenance=new InstallationMaintenance(f.pool),holdId=randomUUID(),digest="e".repeat(64);
  await maintenance.begin({holdId,purpose:"backup"});
  const broker={async watchCancel(){await maintenance.release(holdId);return {kind:"pending" as const,target};},
    async watchStatus(){return {kind:"removed" as const,target,certificateDigest:digest};},
    async watchRetire():Promise<never>{assert.fail();}};
  await assert.rejects(drainMaintenanceWatches({store:f.store,broker,holdId}),/lost its maintenance hold/);
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_watch_reads")).rows[0].count),1);
  assert.equal((await maintenance.status()).phase,"open");
  assert.equal((await f.pool.query("SELECT retirement_digest FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[target.readId])).rows[0].retirement_digest,digest);
  assert.equal((await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId))).desired,"running");
});
