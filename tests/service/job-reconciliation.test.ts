import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobReconciler } from "../../src/service/job-reconciliation.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";

test("the durable wake outbox preserves newer admissions, lost replies, and recovery holds", async t => {
  const { store, pool, auth } = await nativeDatabase(t), actor = await enrolled(auth), jobs = new JobStore();
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
  const jobId = randomUUID(), key = { ownerId: actor.ownerId, jobId };
  await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId: randomUUID(), title: "Wake", text: "Start" }));
  const observed: number[] = [];
  const lost = new JobReconciler(store, async value => { observed.push(value.revision); throw new Error("Wake accepted, reply lost"); });
  assert.deepEqual(await lost.flush(), { attempted: 1, acknowledged: 0, unavailable: 1 });
  const newer = new JobReconciler(store, async value => {
    observed.push(value.revision);
    await auth.within(actor.header, (db, device) => jobs.admit(db, device, jobId, { commandId: randomUUID(), action: { kind: "message", text: "Steer" } }));
  });
  assert.deepEqual(await newer.flush(), { attempted: 1, acknowledged: 0, unavailable: 0 });
  const ack = new JobReconciler(store, async value => { assert.deepEqual(value, { ...key, revision: 2 }); observed.push(value.revision); });
  assert.deepEqual(await ack.flush(), { attempted: 1, acknowledged: 1, unavailable: 0 });
  assert.deepEqual(observed, [1, 1, 2]);
  await assert.rejects(store.transaction(async db => { await jobs.wake(db, actor.ownerId, jobId); throw new Error("Rollback automatic finding"); }), /Rollback/);
  assert.deepEqual(await ack.flush(), { attempted: 0, acknowledged: 0, unavailable: 0 });
  assert.equal(await store.transaction(db => jobs.wake(db, actor.ownerId, jobId)), 3);
  await pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  const frozen = new JobReconciler(store, async () => { throw new Error("Frozen installations must not wake workflows"); });
  assert.deepEqual(await frozen.flush(), { attempted: 0, acknowledged: 0, unavailable: 0 });
  assert.equal((await pool.query("SELECT revision::int FROM birbcrew_ts.job_wakeups WHERE job_id=$1", [jobId])).rows[0].revision, 3);
  await pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
  assert.equal((await store.transaction(db => jobs.get(db, actor.ownerId, jobId))).latestEventSequence, 2);
});

test("a Stop committed before its wake acknowledgment does not strand an already completed workflow", async t => {
  for (const timing of ["before wake", "during wake", "newer revision during wake"] as const) await t.test(timing, async t => {
    const { store, pool, auth } = await nativeDatabase(t), actor = await enrolled(auth), jobs = new JobStore(), commands = new JobCommands();
    const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
    const jobId = randomUUID(), commandId = randomUUID();
    await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId: randomUUID(), title: "Terminal wake", text: "Start" }));
    await auth.within(actor.header, (db, device) => jobs.admit(db, device, jobId, { commandId, action: { kind: "stop" } }));
    const finish = () => store.transaction(db => commands.applyControl(db, { ownerId: actor.ownerId, jobId, commandId }));
    if (timing === "before wake") await finish();
    const reconciler = new JobReconciler(store, async () => {
      await finish();
      if (timing === "newer revision during wake") await store.transaction(db => jobs.wake(db, actor.ownerId, jobId));
      throw new Error("The workflow completed before the wake acknowledgment arrived");
    });
    assert.deepEqual(await reconciler.flush(), { attempted: 1, acknowledged: timing === "newer revision during wake" ? 0 : 1, unavailable: 0 });
    if (timing === "newer revision during wake") {
      assert.equal((await pool.query("SELECT revision::int FROM birbcrew_ts.job_wakeups WHERE job_id=$1", [jobId])).rows[0].revision, 3);
      assert.deepEqual(await reconciler.flush(), { attempted: 1, acknowledged: 1, unavailable: 0 });
    }
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_wakeups WHERE job_id=$1", [jobId])).rows[0].n, 0);
    assert.equal((await store.transaction(db => jobs.receipt(db, actor.ownerId, jobId, commandId))).outcome.kind, "applied");
  });
});
