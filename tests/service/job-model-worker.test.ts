import { withControlledJobModelWorker } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { operationIdSchema } from "@birbcrew/client/contract";
import { withJobWorkerLock } from "../../src/service/job-worker-lock.ts";
import { OperationRefused } from "../../src/service/job-operations.ts";
import { runtimeAdoption } from "../../src/service/job-runtime-state.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { until } from "../proof/delegation-control-fixture.mts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
const runtimeAcknowledgment = (generation: number) => ({ async adopt(input: unknown) {
  const value = runtimeAdoption.parse(input); assert.equal(value.previousGeneration + 1, generation); return generation;
} });
async function fixture(t: TestContext) {
  const f = await modelFixture(t), directory = await mkdtemp(join(tmpdir(), "crew-model-worker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID(), jobId: f.scope.jobId };
  const options = { profile: f.profile, signal: new AbortController().signal };
  return { ...f, directory, config, options, advance: () => withControlledJobModelWorker(config, f.store, worker => worker.advance(f.input, options)) };
}

test("a real native model cycle commits its PID receipt before input, and returns its stored result without another request", async t => {
  const f = await fixture(t);
  const original = f.profile.modelRuntime.streamSimple.bind(f.profile.modelRuntime);
  let actualPid: number | undefined;
  f.profile.modelRuntime.streamSimple = (...args) => {
    const files = readdirSync(f.directory).filter(name => name.endsWith(".json")); assert.equal(files.length, 1);
    const receipt = JSON.parse(readFileSync(join(f.directory, files[0]), "utf8"));
    assert.equal(receipt.phase.kind, "running"); actualPid = receipt.phase.process.pid;
    assert.ok(existsSync(`/proc/${actualPid}`));
    return original(...args);
  };
  const result = await f.advance();
  assert.equal(result.state.kind, "completed"); assert.equal(f.requests(), 1);
  const receipt = JSON.parse(await readFile(join(f.directory, `${result.segmentId}.json`), "utf8"));
  assert.equal(receipt.phase.kind, "settled"); assert.equal(receipt.phase.outcome.kind, "result");
  assert.equal(receipt.phase.process.uid, process.getuid?.()); assert.equal(actualPid, receipt.phase.process.pid);
  assert.equal(existsSync(`/proc/${actualPid}`), false);
  assert.deepEqual(receipt.phase.termination, result.state.kind === "completed" ? result.state.termination : null);
  assert.deepEqual(await f.advance(), result); assert.equal(f.requests(), 1);
});

test("a lost SQL completion replays the physically saved output and proof after a new supervisor starts", async t => {
  const f = await fixture(t);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT reject_completion CHECK(state->>'kind'<>'completed')");
  await assert.rejects(f.advance(), { code: "23514" }); assert.equal(f.requests(), 1);
  const { rows: [row] } = await f.pool.query("SELECT segment_id,state FROM birbcrew_ts.job_model_segments");
  assert.equal(row.state.kind, "started");
  const receipt = JSON.parse(await readFile(join(f.directory, `${row.segment_id}.json`), "utf8"));
  assert.equal(receipt.phase.kind, "settled");
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT reject_completion");
  const result = await f.advance(); assert.equal(result.state.kind, "completed"); assert.equal(f.requests(), 1);
  assert.deepEqual(await f.readCheckpoint(), receipt.phase.outcome.checkpoint);
  assert.deepEqual(result.state.kind === "completed" ? result.state.termination : null, receipt.phase.termination);
});

test("recovery resource cleanup retains the actual Native termination receipt and history", async t => {
  const f = await fixture(t), model = await f.advance(); assert.equal(model.state.kind, "completed");
  const checkpoint = await f.readCheckpoint();
  await f.store.transaction(async db => {
    const job = await f.jobs.get(db, f.scope.ownerId, f.scope.jobId, true);
    await f.jobs.transition(db, f.scope.ownerId, f.scope.jobId, { desired: job.desired, work: "blocked",
      execution: { kind: "recovery_required", operationId: operationIdSchema.parse(model.segmentId) } });
  });
  const released = await withControlledJobModelWorker(f.config, f.store, worker => worker.releaseRecovery({ ...f.scope, attempts: [] },
    { ...runtimeAcknowledgment(f.scope.generation), async quiesce() {} }));
  assert.equal(released.state.kind, "released");
  assert.ok("cleanup" in released.state);
  assert.deepEqual(released.state.termination, model.state.kind === "completed" ? model.state.termination : null);
  assert.deepEqual(await f.readCheckpoint(), checkpoint); assert.equal(f.requests(), 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_recovery_cleanups")).rows[0].n, 1);
});

test("a committed model start without a process receipt is held, never relaunched", async t => {
  const f = await fixture(t), segment = await f.store.transaction(db => f.models.reserve(db, f.input));
  await f.store.transaction(db => f.models.claimStart(db, { ...f.scope, segmentId: segment.segmentId }));
  await assert.rejects(f.advance(), refused("recovery_required")); assert.equal(f.requests(), 0);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).execution.kind, "recovery_required");
  await assert.rejects(f.advance(), refused("recovery_required")); assert.equal(f.requests(), 0);
  const history = await f.store.transaction(db => f.jobs.history(db, f.scope.ownerId, f.scope.jobId, {}));
  const last = history.events.at(-1); assert.equal(last?.payload.kind, "state");
  if (last?.payload.kind === "state") assert.equal(last.payload.job.latestEventSequence, last.sequence);
});

test("a different installation cannot consume an otherwise valid private result", async t => {
  const f = await fixture(t);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT reject_completion CHECK(state->>'kind'<>'completed')");
  await assert.rejects(f.advance(), { code: "23514" });
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT reject_completion");
  await assert.rejects(withControlledJobModelWorker({ ...f.config, installationId: randomUUID() }, f.store,
    worker => worker.advance(f.input, f.options)), refused("recovery_required"));
  assert.equal(f.requests(), 1);
});

test("a running process cannot be replaced merely because its SQL heartbeat is old", async t => {
  const f = await fixture(t), segment = await f.store.transaction(db => f.models.reserve(db, f.input));
  await f.store.transaction(db => f.models.claimStart(db, { ...f.scope, segmentId: segment.segmentId }));
  // Use an actual live identity. A mismatch must never turn into a signal.
  const { createHash } = await import("node:crypto");
  const fields = (await readFile(`/proc/${process.pid}/stat`, "utf8")).split(") ")[1].split(" ");
  const processIdentity = { machine: createHash("sha256").update((await readFile("/etc/machine-id", "utf8")).trim()).digest("hex"),
    boot: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(), pid: process.pid, ticks: fields[19], uid: process.getuid?.() };
  await writeFile(join(f.directory, `${segment.segmentId}.json`), JSON.stringify({ version: 1, installationId: f.config.installationId,
    jobId: f.scope.jobId, generation: f.scope.generation, workerId: f.scope.workerId, segmentId: segment.segmentId, inputDigest: segment.inputDigest,
    phase: { kind: "running", process: processIdentity } }), { mode: 0o600 });
  await f.pool.query("UPDATE birbcrew_ts.job_execution_slots SET heartbeat_at=clock_timestamp()-interval '1 day'");
  await assert.rejects(f.advance(), refused("recovery_required")); assert.equal(f.requests(), 0);
  assert.equal((await f.pool.query("SELECT state FROM birbcrew_ts.job_model_segments")).rows[0].state.kind, "started");
});

test("leaving a worker scope cancels and drains native work before releasing the kernel lock", async t => {
  const f = await fixture(t), entered = Promise.withResolvers<void>(), prepared = Promise.withResolvers<void>();
  const profile = { ...f.profile, async prepare() { entered.resolve(); await prepared.promise; return { extension() {}, verify() {} }; } };
  let running: Promise<unknown> | undefined;
  await withControlledJobModelWorker(f.config, f.store, async worker => {
    running = worker.advance(f.input, { ...f.options, profile }); await entered.promise;
    await assert.rejects(worker.advance(f.input, f.options), refused("operation_busy"));
    await assert.rejects(withJobWorkerLock({ directory: f.config.directory, helper: f.config.helper }, async () => {}), refused("operation_busy"));
  });
  const result = await running; assert.ok(result);
  prepared.resolve(); assert.equal(f.requests(), 0);
  await withJobWorkerLock({ directory: f.config.directory, helper: f.config.helper }, async () => {});
  const { rows: [row] } = await f.pool.query("SELECT segment_id,state FROM birbcrew_ts.job_model_segments");
  assert.equal(row.state.kind, "abandoned"); assert.equal(row.state.usage.state, "unknown");
  const receipt = JSON.parse(await readFile(join(f.directory, `${row.segment_id}.json`), "utf8"));
  assert.equal(existsSync(`/proc/${receipt.phase.process.pid}`), false);
});

test("a killed supervising process leaves one model start and reconciles actual native death without another request", { timeout: 15000 }, async t => {
  const f = await fixture(t), file = join(f.directory, "fixture.json");
  const url = new URL(process.env.BIRBCREW_TEST_DATABASE_URL ?? "");
  url.pathname = "/" + (await f.pool.query("SELECT current_database() AS name")).rows[0].name;
  await writeFile(file, JSON.stringify({ config: f.config, input: f.input, url: url.toString() }), { mode: 0o600 });
  const child = spawn(process.execPath, ["tests/fixtures/job-model-worker.mts", file], { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close"); t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; });
  let text = "", errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  await new Promise<void>((resolveReady, reject) => {
    child.stdout.on("data", chunk => { text += chunk; if (text.includes("provider-entered\n")) resolveReady(); });
    child.once("error", reject); child.once("close", () => reject(new Error("Fixture exited before provider entry: " + errors)));
  });
  const { rows: [row] } = await f.pool.query("SELECT segment_id,state FROM birbcrew_ts.job_model_segments"); assert.equal(row.state.kind, "started");
  await until(async () => (await f.pool.query("SELECT text FROM birbcrew_ts.job_model_streams WHERE segment_id=$1", [row.segment_id])).rows[0]?.text === "Surviving partial reply e\u0301" || undefined,
    "Durable partial reply before killing its supervisor", 5000);
  const receipt = JSON.parse(await readFile(join(f.directory, `${row.segment_id}.json`), "utf8")); assert.equal(receipt.phase.kind, "running");
  assert.ok(existsSync(`/proc/${receipt.phase.process.pid}`));
  await assert.rejects(withJobWorkerLock({ directory: f.directory, helper: f.config.helper }, async () => {}), refused("operation_busy"));
  child.kill("SIGKILL"); await closed;
  let result;
  for (let retry = 0; retry < 40; retry++) {
    try { result = await f.advance(); break; }
    catch (error) { if (!refused("recovery_required")(error)) throw error; await new Promise(resolve => setTimeout(resolve, 25)); }
  }
  assert.ok(result, "Actual confined process death must be observed"); assert.equal(result.state.kind, "abandoned");
  assert.equal(f.requests(), 0, "Reconciliation never starts another provider request");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n, 1);
  const job = await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId)); assert.equal(job.execution.kind, "recovery_required");
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
  const abandoned = (await f.pool.query("SELECT event FROM birbcrew_ts.job_events WHERE event->'payload'->>'kind'='message_abandoned'")).rows;
  assert.equal(abandoned.length, 1);assert.equal(abandoned[0].event.payload.text, "Surviving partial reply e\u0301");
});

test("an explicit urgent control aborts inference without turning normal cancellation into an unknown-worker recovery", async t => {
  for (const kind of ["interrupt", "stop"] as const) await t.test(kind, async t => {
    const f = await fixture(t), entered = Promise.withResolvers<void>(), prepared = Promise.withResolvers<void>(), controller = new AbortController();
    const profile = { ...f.profile, async prepare() { entered.resolve(); await prepared.promise; return { extension() {}, verify() {} }; } };
    const running = withControlledJobModelWorker(f.config, f.store, worker => worker.advance(f.input, { profile, signal: controller.signal }));
    await entered.promise;
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: randomUUID(), action: { kind } }));
    controller.abort(); const result = await running; prepared.resolve();
    assert.equal(result.state.kind, "abandoned");
    if (result.state.kind === "abandoned") assert.equal(result.state.reason, kind === "stop" ? "stopped" : "interrupted");
    const job = await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId));
    assert.equal(job.execution.kind, "stopping", "Container reconciliation still precedes confirmed control state");
    assert.equal(f.requests(), 0);
  });
});

test("an owned scope proves no model started and seals its authority before releasing the SQL slot", async t => {
  const f = await fixture(t); let quiesced = 0;
  const released = await withControlledJobModelWorker(f.config, f.store, async worker => {
    const result = await worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() {
      quiesced++;
      assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_executions")).rows[0].kind, "releasing");
      assert.equal((await f.pool.query("SELECT phase FROM birbcrew_ts.job_execution_authority")).rows[0].phase, "quiesced");
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 1);
    } });
    await assert.rejects(worker.advance(f.input, f.options), refused("recovery_required")); return result;
  });
  assert.equal(released.state.kind, "released"); assert.equal(f.requests(), 0); assert.equal(quiesced, 1);
  assert.deepEqual(await withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope,
    { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { throw new Error("A saved release must not contact the runtime"); } })), released);
});

test("a lost runtime quiesce reply leaves a resumable intent that cannot start another model", async t => {
  const f = await fixture(t); await f.advance(); assert.equal(f.requests(), 1);
  await assert.rejects(withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation),
    async quiesce() { throw new Error("Runtime quiesced but its reply was lost"); },
  })), /reply was lost/);
  const intent = await f.store.transaction(db => f.executions.acquire(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId })); assert.equal(intent.kind, "releasing");
  await assert.rejects(f.advance(), refused("stale_generation")); assert.equal(f.requests(), 1);
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope,
    { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { throw new Error("A restored hold must refuse runtime mutations"); } })), refused("recovery_required"));
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
  const released = await withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() {} }));
  assert.equal(released.state.kind, "released");
  if (intent.execution.state.kind === "releasing" && released.state.kind === "released") assert.deepEqual(released.state.termination, intent.execution.state.termination);
});

test("a reserved cycle is known never started when Pause arrives before launch", async t => {
  const f = await fixture(t), segment = await f.store.transaction(db => f.models.reserve(db, f.input));
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: randomUUID(), action: { kind: "pause" } }));
  await withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() {} }));
  const saved = await f.store.transaction(db => f.models.get(db, { ownerId: f.scope.ownerId, segmentId: segment.segmentId }));
  assert.equal(saved.state.kind, "abandoned");
  if (saved.state.kind === "abandoned") { assert.equal(saved.state.wasStarted, false); assert.equal(saved.state.reason, "paused"); }
  assert.equal(f.requests(), 0);
});

test("a valid saved model result must commit before ordinary release can fence its runtime", async t => {
  const f = await fixture(t); let quiesced = 0;
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT refuse_completed CHECK(state->>'kind'<>'completed')");
  await assert.rejects(f.advance(), { code: "23514" });
  await assert.rejects(withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { quiesced++; } })), refused("operation_busy"));
  assert.equal(quiesced, 0); assert.equal((await f.store.transaction(db => f.executions.get(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId })))?.state.kind, "active");
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT refuse_completed");
  await withControlledJobModelWorker(f.config, f.store, async worker => { await worker.advance(f.input, f.options); await worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { quiesced++; } }); });
  assert.equal(quiesced, 1); assert.equal(f.requests(), 1);
});

test("SQL failure after runtime quiescence retains the intent and original proof for completion", async t => {
  const f = await fixture(t); await f.advance(); let quiesced = 0;
  await f.pool.query("ALTER TABLE birbcrew_ts.job_executions ADD CONSTRAINT refuse_released CHECK(state->>'kind'<>'released')");
  await assert.rejects(withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { quiesced++; } })), { code: "23514" });
  const saved = await f.store.transaction(db => f.executions.get(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId })); assert.equal(saved?.state.kind, "releasing");
  await f.pool.query("ALTER TABLE birbcrew_ts.job_executions DROP CONSTRAINT refuse_released");
  const released = await withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { quiesced++; } }));
  assert.equal(released.state.kind, "released"); assert.equal(quiesced, 2); assert.equal(f.requests(), 1);
  if (saved?.state.kind === "releasing" && released.state.kind === "released") assert.deepEqual(released.state.termination, saved.state.termination);
});

test("unawaited cleanup drains before the kernel scope closes and rejects later escaped calls", async t => {
  const f = await fixture(t); await f.advance();
  const entered = Promise.withResolvers<void>(), acknowledgment = Promise.withResolvers<void>();
  let cleanup: Promise<unknown> | undefined, late: (() => Promise<unknown>) | undefined;
  const running = withControlledJobModelWorker(f.config, f.store, async worker => {
    cleanup = worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { entered.resolve(); await acknowledgment.promise; } });
    late = () => worker.release(f.scope, { ...runtimeAcknowledgment(f.scope.generation), async quiesce() { throw new Error("Late runtime call"); } });
    await entered.promise;
  });
  await entered.promise;
  await assert.rejects(withJobWorkerLock({ directory: f.directory, helper: f.config.helper }, async () => {}), refused("operation_busy"));
  acknowledgment.resolve(); await running; await cleanup; assert.ok(late);
  await assert.rejects(late(), refused("recovery_required"));
  assert.equal((await f.store.transaction(db => f.executions.get(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId })))?.state.kind, "released");
});

test("cleanup establishes the same runtime adoption before fencing SQL, including after a lost adoption reply", async t => {
  const f = await fixture(t), adoptions: unknown[] = []; let quiesced = 0;
  await assert.rejects(withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, {
    async adopt(input) { adoptions.push(input); throw new Error("Adoption reply lost"); }, async quiesce() { quiesced++; },
  })), /Adoption reply lost/);
  assert.equal((await f.store.transaction(db => f.executions.get(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId })))?.state.kind, "active");
  assert.equal(quiesced, 0); assert.equal(f.requests(), 0);
  await withControlledJobModelWorker(f.config, f.store, worker => worker.release(f.scope, {
    async adopt(input) { adoptions.push(input); return f.scope.generation; }, async quiesce() { quiesced++; },
  }));
  assert.deepEqual(adoptions[1], adoptions[0]); assert.equal(quiesced, 1); assert.equal(f.requests(), 0);
});
