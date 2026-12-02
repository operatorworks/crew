import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";
import { withJobWorkerLock } from "../../src/service/job-worker-lock.ts";
import { OperationRefused } from "../../src/service/job-operations.ts";
import { modelFixture } from "./job-model-fixtures.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
async function fixture(t: TestContext) {
  const f = await modelFixture(t), directory = await mkdtemp(join(tmpdir(), "crew-model-worker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID(), jobId: f.scope.jobId };
  const options = { profile: f.profile, signal: new AbortController().signal };
  return { ...f, directory, config, options, advance: () => withJobModelWorker(config, f.store, worker => worker.advance(f.input, options)) };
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
  await assert.rejects(withJobModelWorker({ ...f.config, installationId: randomUUID() }, f.store,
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
  await withJobModelWorker(f.config, f.store, async worker => {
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
});

test("an explicit urgent control aborts inference without turning normal cancellation into an unknown-worker recovery", async t => {
  for (const kind of ["interrupt", "stop"] as const) await t.test(kind, async t => {
    const f = await fixture(t), entered = Promise.withResolvers<void>(), prepared = Promise.withResolvers<void>(), controller = new AbortController();
    const profile = { ...f.profile, async prepare() { entered.resolve(); await prepared.promise; return { extension() {}, verify() {} }; } };
    const running = withJobModelWorker(f.config, f.store, worker => worker.advance(f.input, { profile, signal: controller.signal }));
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
