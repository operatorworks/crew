import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InstallationMaintenance, maintenanceAdmissionOpen } from "../../src/service/installation-maintenance.ts";
import { acquireRecoveryNativeLease, requireRecoveryActive } from "../../src/service/recovery-admission.ts";
import { JobWatchController } from "../../src/service/job-watch-controller.ts";
import { brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { JobWatchReconciler } from "../../src/service/job-watch-reconciliation.ts";
import { JobReconciler } from "../../src/service/job-reconciliation.ts";
import { nativeDatabase } from "./native-fixtures.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { watchFixture } from "./job-watch-fixture.ts";

test("operator maintenance commands persist their identity and return a bounded wrong-release failure", async t => {
  const { pool } = await nativeDatabase(t), directory = await mkdtemp(join(tmpdir(), "crew-maintenance-cli-"));
  const holdId = randomUUID(), command = promisify(execFile), module = join(directory, "operator.mjs");
  const connectionString = pool.options.connectionString; assert.equal(typeof connectionString, "string");
  try {
    await writeFile(join(directory, "database.json"), JSON.stringify({ connectionString }), { mode: 0o600 });
    await writeFile(module, `import {readFile} from 'node:fs/promises';
import pg from ${JSON.stringify(new URL("../../node_modules/pg/lib/index.js", import.meta.url).href)};
import {InstallationRecovery} from ${JSON.stringify(new URL("../../src/service/recovery.ts", import.meta.url).href)};
import {FileRecoveryFence} from ${JSON.stringify(new URL("../../src/service/recovery-fence.ts", import.meta.url).href)};
const pool=new pg.Pool(JSON.parse(await readFile(new URL('./database.json',import.meta.url),'utf8')));
export const operator={recovery:new InstallationRecovery(pool,new FileRecoveryFence(${JSON.stringify(join(directory, "unused-fence"))})),
 pins:{},hooks:{},close:()=>pool.end()};`, { mode: 0o600 });
    const cli = new URL("../../src/service/recovery-cli.ts", import.meta.url).pathname;
    const invoke = (...args: string[]) => command(process.execPath, [cli, args[0], module, ...args.slice(1)], { timeout: 15000, env: { PATH: "/usr/bin:/bin" } });
    const begun = await invoke("maintenance-begin", holdId, "backup");
    assert.deepEqual(JSON.parse(begun.stdout), { phase: "held", holdId, purpose: "backup" });
    assert.deepEqual(JSON.parse((await invoke("maintenance-status")).stdout), JSON.parse(begun.stdout));
    await assert.rejects(invoke("maintenance-release", randomUUID()), (error: unknown) => {
      assert.ok(error instanceof Error && "stderr" in error && typeof error.stderr === "string");
      assert.deepEqual(JSON.parse(error.stderr), { status: "failed", message: "Recovery operation failed; keep the installation held and inspect private operator diagnostics." });
      return true;
    });
    assert.equal(JSON.parse((await invoke("maintenance-status")).stdout).phase, "held");
    assert.equal(JSON.parse((await invoke("maintenance-release", holdId)).stdout).phase, "open");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("maintenance blocks new inference while existing results settle without changing owner intent", async t => {
  const f = await modelFixture(t), maintenance = new InstallationMaintenance(f.pool);
  const member = await f.store.spawn({ ownerId: f.actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
  const queued = { ownerId: f.actor.ownerId, jobId: randomUUID() };
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.create(db, actor, member.memberId,
    { jobId: queued.jobId, commandId: randomUUID(), title: "Queued", text: "Wait before execution" }));
  const first = { holdId: randomUUID(), purpose: "backup" };
  await maintenance.begin(first); assert.deepEqual(await maintenance.begin(first), await maintenance.status());
  assert.equal(await maintenanceAdmissionOpen(f.pool), false);
  await assert.rejects(maintenance.begin({ holdId: randomUUID(), purpose: "rollback" }), /Another maintenance/);
  await assert.rejects(maintenance.release(randomUUID()), /does not match/);
  await assert.rejects(f.store.transaction(db => f.models.reserve(db, f.input)), { code: "55000" });
  await assert.rejects(f.store.transaction(db => f.executions.acquire(db, queued)), { code: "55000" });
  await assert.rejects(f.auth.within(f.actor.header, (db, actor) => f.jobs.create(db, actor, member.memberId,
    { jobId: randomUUID(), commandId: randomUUID(), title: "Held", text: "No admission" })), { status: 503, code: "installation_maintenance" });
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].count), 1);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).desired, "running");
  assert.equal(f.requests(), 0);
  await maintenance.release(first.holdId); await maintenance.release(first.holdId);
  const started = await f.start(), second = { holdId: randomUUID(), purpose: "backup" };
  await maintenance.begin(second);
  await f.store.transaction(db => f.models.recordText(db, { ...started.target, text: "Native" }));
  await f.store.transaction(db => f.models.complete(db, started.completion));
  assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_model_segments")).rows[0].kind, "completed");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).desired, "running");
  assert.equal(f.requests(), 1);
  const before = Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_wakeups")).rows[0].count);
  const wakes: unknown[] = [];
  assert.equal((await new JobReconciler(f.store, async input => { wakes.push(input); }).flush()).attempted, 0);
  assert.equal(wakes.length, 0);
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_wakeups")).rows[0].count), before);
  await maintenance.release(second.holdId);
  assert.equal((await f.store.transaction(db => f.executions.acquire(db, queued))).kind, "acquired");
  await assert.rejects(maintenance.begin(first), /cannot be reused/);
  await assert.rejects(maintenance.release(first.holdId), /does not match/);
});

test("a reserved model cannot cross its first-start boundary during maintenance", async t => {
  const f = await modelFixture(t), maintenance = new InstallationMaintenance(f.pool), holdId = randomUUID();
  const reserved = await f.store.transaction(db => f.models.reserve(db, f.input));
  const target = { ...f.scope, segmentId: reserved.segmentId };
  await maintenance.begin({ holdId, purpose: "backup" });
  await assert.rejects(f.store.transaction(db => f.models.claimStart(db, target)), { code: "55000" });
  assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_model_segments")).rows[0].kind, "reserved");
  await maintenance.release(holdId);
  assert.equal((await f.store.transaction(db => f.models.claimStart(db, target))).kind, "start");
  assert.equal(f.requests(), 0);
});

test("a maintenance hold admits no new Native lease and lets an existing lifetime drain", async t => {
  const { pool } = await nativeDatabase(t), maintenance = new InstallationMaintenance(pool);
  const existing = await pool.connect(), next = await pool.connect(), holdId = randomUUID();
  try {
    await existing.query("BEGIN"); await acquireRecoveryNativeLease(existing);
    await maintenance.begin({ holdId, purpose: "backup" });
    await requireRecoveryActive(existing); assert.equal((await existing.query("SELECT 1 AS alive")).rows[0].alive, 1);
    await next.query("BEGIN");
    await assert.rejects(acquireRecoveryNativeLease(next), /maintenance holds new native/);
    await next.query("ROLLBACK"); await existing.query("ROLLBACK");
    await maintenance.release(holdId);
    await next.query("BEGIN"); await acquireRecoveryNativeLease(next);
  } finally { await existing.query("ROLLBACK"); await next.query("ROLLBACK"); existing.release(); next.release(); }
});

test("maintenance parks watch observation and preserves wake intent while allowing owner Stop", async t => {
  const f = await watchFixture(t), maintenance = new InstallationMaintenance(f.pool), holdId = randomUUID();
  await maintenance.begin({ holdId, purpose: "backup" });
  let calls = 0;
  const unused = async (): Promise<never> => { calls++; throw new Error("Unexpected watch effect during maintenance"); };
  const result = await new JobWatchController(f.store, { watchStatus: unused, watchDispatch: unused, watchRetire: unused, watchCancel: unused }).tick(f.key);
  assert.equal(result.kind, "waiting"); assert.equal(calls, 0);
  await assert.rejects(f.store.transaction(db => f.watch.reserveRead(db, { ...f.key, purpose: "repair_dispatch" })), { code: "55000" });
  await f.pool.query(`INSERT INTO birbcrew_ts.job_watch_wakeups(owner_id,job_id,watch_id,revision) VALUES($1,$2,$3,1)
    ON CONFLICT DO NOTHING`, [f.key.ownerId, f.key.jobId, f.key.watchId]);
  assert.equal((await new JobWatchReconciler(f.store, unused).flush()).attempted, 0);
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_watch_wakeups")).rows[0].count), 1);
  await f.control("stop");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).desired, "stopped");
  assert.equal((await maintenance.status()).phase, "held");
});

test("maintenance drains a dispatched observation and retries its retirement without another dispatch", async t => {
  const f = await watchFixture(t), maintenance = new InstallationMaintenance(f.pool), holdId = randomUUID();
  let dispatches = 0, statuses = 0, retirements = 0, completed = false;
  const certificateDigest = "e".repeat(64);
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1", [f.key.watchId]);
  const controller = new JobWatchController(f.store, {
    async watchDispatch(input) { dispatches++; return { kind: "pending", target: brokerWatchTarget.parse(input) }; },
    async watchStatus(input) {
      statuses++; const target = brokerWatchTarget.parse(input);
      return completed ? { kind: "settled", target, observation: { kind: "complete", collection: f.collection } } : { kind: "pending", target };
    },
    async watchRetire(input) {
      retirements++; if (retirements === 1) throw new Error("Lost maintenance retirement reply");
      return { kind: "removed", target: brokerWatchTarget.parse(input), certificateDigest };
    },
    async watchCancel() { assert.fail("Maintenance must let an existing bounded read drain"); },
  });
  await controller.tick(f.key);
  const before = await f.store.transaction(db => f.watch.get(db, f.key)); assert.ok(before.activeReadId);
  await maintenance.begin({ holdId, purpose: "backup" });
  await controller.tick(f.key); assert.equal(statuses, 1); assert.equal(dispatches, 1);
  completed = true;
  await assert.rejects(controller.tick(f.key), /Lost maintenance retirement reply/);
  await controller.tick(f.key); await controller.tick(f.key);
  const saved = await f.store.transaction(db => f.watch.get(db, f.key));
  assert.equal(saved.activeReadId, null); assert.equal(saved.lifecycle, "open"); assert.equal(saved.readSequence, before.readSequence);
  assert.deepEqual((await f.pool.query("SELECT state,retirement_digest FROM birbcrew_ts.job_watch_reads")).rows,
    [{ state: "applied", retirement_digest: certificateDigest }]);
  assert.equal(dispatches, 1); assert.equal(statuses, 2); assert.equal(retirements, 2);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).desired, "running");
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_watch_cycles")).rows[0].count), 0);
  assert.equal((await maintenance.status()).phase, "held"); await maintenance.release(holdId);
});

test("maintenance never dispatches an existing reservation that has no Root attempt", async t => {
  const f = await watchFixture(t), maintenance = new InstallationMaintenance(f.pool);
  await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1", [f.key.watchId]);
  const reserved = await f.store.transaction(db => f.watch.reserveRead(db, { ...f.key, purpose: "poll" }));
  assert.equal(reserved.kind, "reserved"); if (reserved.kind !== "reserved") assert.fail();
  await maintenance.begin({ holdId: randomUUID(), purpose: "backup" });
  let statuses = 0;
  const unused = async (): Promise<never> => { assert.fail("No physical watch mutation is admitted"); };
  const controller = new JobWatchController(f.store, { watchDispatch: unused, watchRetire: unused, watchCancel: unused,
    async watchStatus(input) { statuses++; const target = brokerWatchTarget.parse(input); assert.equal(target.readId, reserved.read.readId); return { kind: "pending", target }; },
  });
  await controller.tick(f.key); await controller.tick(f.key);
  assert.equal(statuses, 2);
  assert.equal((await f.store.transaction(db => f.watch.get(db, f.key))).activeReadId, reserved.read.readId);
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_watch_read_claims")).rows[0].count), 0);
});
