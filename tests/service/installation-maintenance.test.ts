import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InstallationMaintenance, maintenanceAdmissionOpen } from "../../src/service/installation-maintenance.ts";
import { maintenanceDrainStatus, drainMaintenanceStep } from "../../src/service/installation-maintenance-drain.ts";
import { acquireRecoveryNativeLease, requireRecoveryActive } from "../../src/service/recovery-admission.ts";
import { JobWatchController } from "../../src/service/job-watch-controller.ts";
import { brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { JobWatchReconciler } from "../../src/service/job-watch-reconciliation.ts";
import { JobReconciler } from "../../src/service/job-reconciliation.ts";
import { nativeDatabase } from "./native-fixtures.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { watchFixture } from "./job-watch-fixture.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { parseCodingProposal } from "../../src/service/job-tool-catalog.ts";
import { runtimeDispatch, runtimeAcknowledgment, type RuntimeWorkspaceAttempt } from "../../src/service/job-runtime-state.ts";
import { workspaceToolKind } from "@birbcrew/client/contract";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { readyCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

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
    // maintenance-status reports the hold together with the installation identity (recovery.identity()).
    const identity = (await pool.query(`SELECT installation_id AS "installationId", instance_id AS "instanceId", phase AS "recoveryPhase",
      (SELECT system_identifier::text FROM pg_control_system()) AS "systemIdentifier" FROM birbcrew_ts.recovery_control WHERE singleton`)).rows[0];
    const held = { ...JSON.parse(begun.stdout), ...identity };
    assert.deepEqual(JSON.parse((await invoke("maintenance-status")).stdout), held);
    await assert.rejects(invoke("maintenance-release", randomUUID()), (error: unknown) => {
      assert.ok(error instanceof Error && "stderr" in error && typeof error.stderr === "string");
      assert.deepEqual(JSON.parse(error.stderr), { status: "failed", message: "Recovery operation failed; keep the installation held and inspect private operator diagnostics." });
      return true;
    });
    assert.deepEqual(JSON.parse((await invoke("maintenance-status")).stdout), held);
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
  const { pool, store } = await nativeDatabase(t), maintenance = new InstallationMaintenance(pool);
  const existing = await pool.connect(), next = await pool.connect(), holdId = randomUUID();
  try {
    await existing.query("BEGIN"); await acquireRecoveryNativeLease(existing);
    await maintenance.begin({ holdId, purpose: "backup" });
    const pending = await maintenanceDrainStatus({ store, holdId });
    assert.equal(pending.nativeBarrierAvailable, false);
    assert.ok(Object.values(pending.pending).every(count => count === 0), "An empty job queue does not prove the existing Native lifetime has closed");
    await assert.rejects(maintenanceDrainStatus({ store, holdId: randomUUID() }), { code: "recovery_required" });
    await requireRecoveryActive(existing); assert.equal((await existing.query("SELECT 1 AS alive")).rows[0].alive, 1);
    await next.query("BEGIN");
    await assert.rejects(acquireRecoveryNativeLease(next), /maintenance holds new native/);
    await next.query("ROLLBACK"); await existing.query("ROLLBACK");
    assert.equal((await maintenanceDrainStatus({ store, holdId })).nativeBarrierAvailable, true);
    const generation = randomUUID();
    await pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [generation]);
    await assert.rejects(maintenanceDrainStatus({ store, holdId }), { code: "recovery_required" });
    await assert.rejects(maintenanceDrainStatus({ store, holdId, timeline: { phase: "frozen", generation: randomUUID() } }), { code: "recovery_required" });
    assert.equal((await maintenanceDrainStatus({ store, holdId, timeline: { phase: "frozen", generation } })).nativeBarrierAvailable, true);
    await pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
    await maintenance.release(holdId);
    await assert.rejects(maintenanceDrainStatus({ store, holdId }), { code: "recovery_required" });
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

test("an existing Native response drains during maintenance and its proposed command is never dispatched", async t => {
  const arrived = Promise.withResolvers<void>(), response = Promise.withResolvers<void>();
  const f = await controllerFixture(t, true, (output, message) => {
    assert.equal(message.stopReason, "toolUse");
    arrived.resolve(); void response.promise.then(() => output.push({ type: "done", reason: "toolUse", message }));
  });
  const maintenance = new InstallationMaintenance(f.pool), holdId = randomUUID(), controller = f.controller();
  const unusedWatch = async (): Promise<never> => { throw new Error("No watch read exists in this Native drain fixture"); };
  const drain = () => drainMaintenanceStep({ store: f.store, controller, holdId, context: f.context,
    broker: { watchStatus: unusedWatch, watchRetire: unusedWatch, watchCancel: unusedWatch } });
  const running = controller.tick(f.key, f.context); void running.catch(() => {});
  try {
    await Promise.race([arrived.promise, running.then(async result => {
      assert.fail(JSON.stringify({ returnedBeforeNative: true, result, requests: f.requests(),
        maintenance: await maintenance.status(), events: f.events,
        segments: (await f.pool.query("SELECT state->>'kind' AS kind,state->>'reason' AS reason FROM birbcrew_ts.job_model_segments")).rows }));
    })]);
    await maintenance.begin({ holdId, purpose: "backup" });
    const busy = await drain();
    assert.equal(busy.busy, 1); assert.equal(busy.sqlDrained, false);
    assert.ok(busy.status.pending.models > 0);
    assert.equal(busy.status.nativeBarrierAvailable, true, "Coding Native work has its own SQL/model-worker lifetime, separate from the member Native admission barrier");
    response.resolve();
    await running;
    assert.equal(f.requests(), 1); assert.equal((await f.job()).desired, "running");
    assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
    assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].count), 0);
    const { rows } = await f.pool.query(`SELECT o.operation_id,o.attempt_id,o.state,o.physical_start_nonce,i.hold_id
      FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.maintenance_operation_interruptions i USING(operation_id)`);
    assert.equal(rows.length, 1, JSON.stringify({
      operations: (await f.pool.query("SELECT state FROM birbcrew_ts.job_operations")).rows,
      models: (await f.pool.query("SELECT state->>'kind' AS kind,state->>'reason' AS reason FROM birbcrew_ts.job_model_segments")).rows,
      pending: (await f.pool.query("SELECT checkpoint->'pending' AS pending FROM birbcrew_ts.job_episodes")).rows,
    }));
    const [operation] = rows;
    assert.deepEqual(operation.state, { kind: "cancelled", reason: "installation_maintenance" });
    assert.equal(operation.hold_id, holdId); assert.equal(operation.physical_start_nonce, null);
    await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.maintenance_operation_interruptions"), { code: "55000" });
    await controller.tick(f.key, f.context); assert.equal(f.requests(), 1);
    assert.equal((await drain()).sqlDrained, true);
    assert.equal((await maintenance.status()).phase, "held");
    await maintenance.release(holdId);
    // Historical cancellation remains observable after release.
    const replay = await f.store.transaction(db => new JobOperations().get(db,
      { ownerId: f.scope.ownerId, operationId: operation.operation_id }));
    assert.deepEqual(replay.state, operation.state);
  } finally { response.resolve(); await running.catch(() => {}); }
});

test("maintenance interruption requires a held identity and both SQL cancellation paths retain it", async t => {
  const f = await modelFixture(t, true), maintenance = new InstallationMaintenance(f.pool), operations = new JobOperations();
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  const request = parseCodingProposal({ name: "read_file", arguments: { path: "source.txt" } });
  const { ownerId, jobId, generation } = f.scope, operationScope = { ownerId, jobId, generation };
  const input = { ...operationScope, episodeId: f.input.episodeId, nativeCallId: "native-read", kind: request.kind, input: request };
  await assert.rejects(f.store.transaction(db => operations.cancelProposal(db, { ...input, reason: "installation_maintenance" })), { code: "operation_conflict" });
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM birbcrew_ts.job_operations")).rows[0].count), 0);
  const reserved = await f.store.transaction(db => operations.reserve(db, input));
  const holdId = randomUUID(); await maintenance.begin({ holdId, purpose: "backup" });
  // This direct SQL mutation models a forgotten attribution write. The
  // deferred constraint must reject the transaction at its commit boundary.
  await assert.rejects(f.store.transaction(async db => {
    await db.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1",
      [reserved.operationId, JSON.stringify({ kind: "cancelled", reason: "installation_maintenance" })]);
  }), { code: "55000" });
  const cancelled = await f.store.transaction(db => operations.cancelBeforeDispatch(db,
    { ...operationScope, operationId: reserved.operationId, attemptId: reserved.attemptId, reason: "installation_maintenance" }));
  assert.deepEqual(cancelled.state, { kind: "cancelled", reason: "installation_maintenance" });
  assert.deepEqual((await f.pool.query("SELECT operation_id,hold_id FROM birbcrew_ts.maintenance_operation_interruptions")).rows,
    [{ operation_id: reserved.operationId, hold_id: holdId }]);
  await maintenance.release(holdId);
  await assert.rejects(f.pool.query("INSERT INTO birbcrew_ts.maintenance_operation_interruptions(operation_id,hold_id) VALUES($1,$2)",
    [reserved.operationId, holdId]), { code: "55000" });
});

test("a Native batch retains an already-dispatched tool result and skips its next proposal during maintenance", async t => {
  const f = await controllerFixture(t, () => fauxAssistantMessage([
    fauxToolCall("read_file", { path: "first.txt" }, { id: "maintenance-first" }),
    fauxToolCall("read_file", { path: "next.txt" }, { id: "maintenance-next" }),
  ], { stopReason: "toolUse" }));
  const arrived = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const maintenance = new InstallationMaintenance(f.pool), holdId = randomUUID();
  let dispatches = 0, observed: RuntimeWorkspaceAttempt | null = null;
  const runtime = { ...f.runtime,
    async dispatch(input: unknown) {
      const { request, ...scope } = runtimeDispatch.parse(input); dispatches++; assert.equal(dispatches, 1);
      arrived.resolve(); await finish.promise;
      observed = { ...scope, inputDigest: canonicalDigest(request), toolKind: workspaceToolKind.parse(request.kind),
        containerName: `crew-attempt-${scope.attemptId}`, phase: { kind: "completed", result: { text: "Existing result retained", isError: false },
          exit: { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "a".repeat(64) } } };
      return observed;
    },
    async status() { assert.ok(observed); return observed; },
    async acknowledge(input: unknown) {
      const value = runtimeAcknowledgment.parse(input); assert.ok(observed);
      if (observed.phase.kind === "completed") observed = { ...observed,
        phase: { kind: "retired", resultDigest: value.resultDigest, exit: observed.phase.exit } };
      return observed;
    },
  };
  const controller = f.controller(f.profile, runtime), running = controller.tick(f.key, f.context); void running.catch(() => {});
  try {
    await Promise.race([arrived.promise, running.then(() => { assert.fail("No existing tool reached dispatch"); })]);
    await maintenance.begin({ holdId, purpose: "backup" }); assert.equal(f.events.includes("terminate"), false);
    finish.resolve(); await running;
    assert.equal(dispatches, 1); assert.equal(f.requests(), 1); assert.equal((await f.job()).desired, "running");
    assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
    const checkpoint = readyCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
    const result = checkpoint.messages.find(message => message.role === "toolResult" && message.toolCallId === "maintenance-first");
    assert.ok(result?.role === "toolResult"); assert.ok(result.content[0]?.type === "text");
    assert.equal(result.content[0].text, "Existing result retained");
    const { rows } = await f.pool.query(`SELECT o.native_call_id,o.state->>'kind' AS kind,o.state->>'reason' AS reason,i.hold_id
      FROM birbcrew_ts.job_operations o LEFT JOIN birbcrew_ts.maintenance_operation_interruptions i USING(operation_id) ORDER BY native_call_id`);
    assert.deepEqual(rows, [{ native_call_id: "maintenance-first", kind: "completed", reason: null, hold_id: null },
      { native_call_id: "maintenance-next", kind: "cancelled", reason: "installation_maintenance", hold_id: holdId }]);
    assert.equal((await maintenance.status()).phase, "held"); await maintenance.release(holdId);
  } finally { finish.resolve(); await running.catch(() => {}); }
});
