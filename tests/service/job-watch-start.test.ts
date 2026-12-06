import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { brokerRegistryIdentity } from "../../src/service/job-broker-process-contract.ts";
import { brokerWatchClaim } from "../../src/service/job-watch-broker-contract.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { qualifyNativeCheckout, checkoutScenarios } from "./job-publication-checkout-fixture.ts";
import { watchFixture } from "./job-watch-fixture.ts";

test("a watch row without acknowledged publication history cannot authorize a physical read",async t=>{
  const f=await watchFixture(t),starts=new JobPhysicalStarts(f.pool);
  const read=await f.store.transaction(db=>f.watch.reserveRead(db,{...f.key,purpose:"repair_dispatch"}));
  assert.equal(read.kind,"reserved");if(read.kind!=="reserved")assert.fail();
  const {rows:[epoch]}=await f.pool.query(`SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton`);
  const claim=brokerWatchClaim.parse({version:1,target:{...f.key,readId:read.read.readId,sequence:read.read.sequence,
    requestDigest:read.read.requestDigest,registrationDigest:canonicalDigest(f.registration)},identity:{...epoch,policyDigest:"e".repeat(64)},
    slot:0,epoch:1,nonce:randomBytes(32).toString("hex"),handleDigest:randomBytes(32).toString("hex")});
  const frontier=await starts.inspectWatchFrontier(claim.identity);
  assert.deepEqual(frontier.slots,Array.from({length:4},(_,slot)=>({slot,epoch:0,claim:null,retirement:null})));
  await assert.rejects(starts.inspectWatchFrontier({...claim.identity,instanceId:randomUUID()}),PhysicalStartRefused);
  await assert.rejects(starts.claimWatchRead(claim),PhysicalStartRefused);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_read_claims")).rows[0].n,0);
});

// Publication provenance is the real Native/SQL acknowledged history. Handles,
// nonces and removal certificates below are controlled SQL inputs; this test
// does not claim to launch or remove a physical worker.
test("watch launch authority commits once, preserves spent claims, and requires result acknowledgment before slot reuse",async t=>{
  let exercised=false;
  await qualifyNativeCheckout(t,checkoutScenarios[0],undefined,async ({f,watch})=>{
    exercised=true;
    const starts=new JobPhysicalStarts(f.pool),watches=new JobWatch(),key={ownerId:watch.ownerId,jobId:watch.jobId,watchId:watch.watchId};
    const {rows:[epoch]}=await f.pool.query(`SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton`);
    const identity=brokerRegistryIdentity.parse({...epoch,policyDigest:"e".repeat(64)});
    const beforeRequests=f.requests(),beforeSegments=(await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n;
    async function reserve(slotEpoch:number) {
      const result=await f.store.transaction(db=>watches.reserveRead(db,{...key,purpose:"repair_dispatch"}));
      assert.equal(result.kind,"reserved");if(result.kind!=="reserved")assert.fail();
      return brokerWatchClaim.parse({version:1,target:{...key,readId:result.read.readId,sequence:result.read.sequence,
        requestDigest:result.read.requestDigest,registrationDigest:canonicalDigest(watch.registration)},identity,slot:0,epoch:slotEpoch,
        nonce:randomBytes(32).toString("hex"),handleDigest:randomBytes(32).toString("hex")});
    }
    async function settle(claim:ReturnType<typeof brokerWatchClaim.parse>) {
      await f.store.transaction(db=>watches.recordReadFailure(db,{...key,readId:claim.target.readId,reason:"github_unavailable",retryAfterMs:0}));
      return starts.inspectWatchRead({target:claim.target,identity});
    }
    const first=await reserve(1),probe={target:first.target,identity};
    const material=await starts.inspectWatchRead(probe);
    assert.equal(material.startEligible,true);assert.equal(material.claim,null);assert.ok(material.request);
    assert.equal(canonicalDigest(material.request),first.target.requestDigest);
    await assert.rejects(starts.claimWatchRead({...first,target:{...first.target,registrationDigest:"0".repeat(64)}}),PhysicalStartRefused);
    await assert.rejects(starts.claimWatchRead({...first,identity:{...identity,instanceId:randomUUID()}}),PhysicalStartRefused);
    const {rows:[saved]}=await f.pool.query("SELECT request FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[first.target.readId]);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET request=jsonb_set(request,'{cacheDigest}',to_jsonb(repeat('0',64))) WHERE read_id=$1",[first.target.readId]);
    await assert.rejects(starts.claimWatchRead(first),PhysicalStartRefused);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET request=$2 WHERE read_id=$1",[first.target.readId,JSON.stringify(saved.request)]);
    const claims=await Promise.all([starts.claimWatchRead(first),starts.claimWatchRead({...first,nonce:randomBytes(32).toString("hex")})]);
    assert.deepEqual(claims.map(result=>result.kind).sort(),["claimed","spent"]);
    const winner=claims.find(result=>result.kind==="claimed");assert.ok(winner);
    assert.ok(claims.every(result=>canonicalDigest(result.claim)===canonicalDigest(winner.claim)));
    const claim=winner.claim,certificateDigest="a".repeat(64);
    await assert.rejects(starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:null}),PhysicalStartRefused);
    for(const sql of [
      "UPDATE birbcrew_ts.job_watch_read_claims SET claim=jsonb_set(claim,'{nonce}',to_jsonb(repeat('0',64)))",
      "DELETE FROM birbcrew_ts.job_watch_read_claims",
      "TRUNCATE birbcrew_ts.job_watch_read_claims",
    ])await assert.rejects(f.pool.query(sql),{code:"23514"});
    const acknowledged=await settle(claim);assert.equal(acknowledged.state,"discarded");assert.ok(acknowledged.observationDigest);
    const next=await reserve(2);
    await assert.rejects(starts.claimWatchRead(next),PhysicalStartRefused);
    await assert.rejects(starts.claimWatchRead({...next,slot:1}),PhysicalStartRefused);
    await assert.rejects(starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:"0".repeat(64)}),PhysicalStartRefused);
    const retired=await starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:acknowledged.observationDigest});
    assert.ok(retired.retirement);
    assert.deepEqual(await starts.retireWatchRead({claim,certificateDigest,acknowledgmentDigest:acknowledged.observationDigest}),retired);
    await assert.rejects(starts.retireWatchRead({claim,certificateDigest:"b".repeat(64),acknowledgmentDigest:acknowledged.observationDigest}),PhysicalStartRefused);
    assert.equal((await starts.claimWatchRead({...claim,nonce:randomBytes(32).toString("hex")})).kind,"spent");
    await assert.rejects(starts.claimWatchRead({...next,epoch:1}),PhysicalStartRefused);

    // A decision generated by SQL must never escape a failed COMMIT.
    await f.pool.query("CREATE TABLE birbcrew_ts.fixture_watch_commits(read_id uuid PRIMARY KEY)");
    await f.pool.query("INSERT INTO birbcrew_ts.fixture_watch_commits VALUES($1)",[claim.target.readId]);
    await f.pool.query(`ALTER TABLE birbcrew_ts.job_watch_read_claims ADD CONSTRAINT fixture_watch_commit
      FOREIGN KEY(read_id) REFERENCES birbcrew_ts.fixture_watch_commits(read_id) DEFERRABLE INITIALLY DEFERRED`);
    await assert.rejects(starts.claimWatchRead(next),PhysicalStartRefused);
    assert.equal((await starts.inspectWatchRead({target:next.target,identity})).claim,null);
    await f.pool.query("INSERT INTO birbcrew_ts.fixture_watch_commits VALUES($1)",[next.target.readId]);
    assert.equal((await starts.claimWatchRead(next)).kind,"claimed");
    const nextAck=await settle(next);
    await starts.retireWatchRead({claim:next,certificateDigest:"c".repeat(64),acknowledgmentDigest:nextAck.observationDigest});
    const frontier=await starts.inspectWatchFrontier(identity);
    assert.equal(frontier.slots[0]?.epoch,2);assert.deepEqual(frontier.slots[0]?.claim,next);
    assert.equal(frontier.slots[0]?.retirement?.certificateDigest,"c".repeat(64));
    await f.pool.query("ALTER TABLE birbcrew_ts.job_watch_read_claims DROP CONSTRAINT fixture_watch_commit");

    const held=await reserve(3);
    await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton",[randomUUID()]);
    assert.equal((await starts.inspectWatchRead({target:held.target,identity})).startEligible,false);
    await assert.rejects(starts.claimWatchRead(held),PhysicalStartRefused);
    assert.equal((await starts.claimWatchRead(claim)).kind,"spent");
    await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL WHERE singleton");
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:randomUUID(),action:{kind:"stop"}}));
    assert.equal((await starts.inspectWatchRead({target:held.target,identity})).startEligible,false);
    await assert.rejects(starts.claimWatchRead(held),PhysicalStartRefused);
    assert.equal(f.requests(),beforeRequests);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,beforeSegments);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_read_claims")).rows[0].n,2);
  });
  assert.equal(exercised,true);
});
