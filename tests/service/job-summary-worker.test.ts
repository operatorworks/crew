import { withControlledJobModelWorker } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { codingJson } from "../../src/service/coding-json.ts";
import { OperationRefused } from "../../src/service/job-operations.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { codingSummaryRequest } from "../../src/service/job-episode-summary-source.ts";
import { appendCodingOwnerMessage } from "../../src/service/pi-coding-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobCommands } from "../../src/service/job-commands.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
async function fixture(t: TestContext, kind: "valid" | "tool" | "null" | "model_change" = "valid") {
  const f = await modelFixture(t, () => {
    const message = kind === "tool" ? fauxAssistantMessage([fauxToolCall("run_command", { command: "must_not_execute", purpose: "test" })], { stopReason: "toolUse" }) :
      fauxAssistantMessage(kind === "null" ? "Invalid\u0000summary" : "Fixture continuation. Preserve the exact unknown outcomes.");
    return { ...message, ...(kind === "model_change" ? { responseModel: "unexpected-serving-model" } : {}), usage: { ...message.usage, input: 120, output: 7, totalTokens: 127 } };
  });
  const directory = await mkdtemp(join(tmpdir(), "crew-summary-worker-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID(), jobId: f.scope.jobId };
  const { rows: [row] } = await f.pool.query("SELECT manifest FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [f.input.episodeId]);
  // This fixture qualifies the one-request journal. A complete production
  // manifest and automatic episode activation have separate acceptance gates.
  const source = { kind: "episode_summary_source", version: 1, checkpoint: f.checkpoint, manifest: codingJson.read(row.manifest) }, sourceId = randomUUID();
  await f.pool.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",
    [f.scope.ownerId,f.scope.jobId,sourceId,codingJson.stringify(source)]);
  const input = { ...f.input, sourceId }; let streamed = 0;
  const options = { profile: f.profile, signal: new AbortController().signal, onText() { streamed++; } };
  return { ...f, config, directory, source, sourceId, input, options, streamed: () => streamed,
    summarize: () => withControlledJobModelWorker(config, f.store, worker => worker.summarize(input, options)),
    release: () => withControlledJobModelWorker(config, f.store, worker => worker.release(f.scope, { async adopt() { return f.scope.generation; }, async quiesce() {} })) };
}

test("a summary uses its own immutable metered journal request, actual PID receipt and saved result without changing the coding checkpoint", async t => {
  const f = await fixture(t), original = f.profile.modelRuntime.streamSimple.bind(f.profile.modelRuntime); let actualPid: number | undefined;
  f.profile.modelRuntime.streamSimple = (...args) => {
    const name = readdirSync(f.directory).find(name => name.endsWith(".json")); assert.ok(name);
    const receipt = JSON.parse(readFileSync(join(f.directory, name), "utf8")); assert.equal(receipt.phase.kind, "running");
    actualPid = receipt.phase.process.pid; assert.ok(existsSync(`/proc/${actualPid}`)); return original(...args);
  };
  const result = await f.summarize(); assert.equal(result.purpose.kind, "episode_summary"); assert.equal(result.state.kind, "summary_completed");
  if (result.purpose.kind !== "episode_summary" || result.state.kind !== "summary_completed") throw new Error("Missing actual summary");
  assert.equal(result.purpose.request.sourceId, f.sourceId); assert.equal(result.purpose.request.sourceDigest, canonicalDigest(f.source));
  assert.notEqual(result.sessionId, f.checkpoint.sessionId); assert.equal(result.state.usage.state, "reported");
  assert.equal(f.streamed(), 0); assert.equal(f.requests(), 1); assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
  assert.ok(actualPid); assert.equal(existsSync(`/proc/${actualPid}`), false);
  const receipt = JSON.parse(await readFile(join(f.directory, `${result.segmentId}.json`), "utf8"));
  assert.equal(receipt.phase.outcome.kind, "summary_result"); assert.deepEqual(receipt.phase.termination, result.state.termination);
  assert.deepEqual(await f.summarize(), result); assert.equal(f.requests(), 1);
  await assert.rejects(withControlledJobModelWorker(f.config, f.store, worker => worker.advance({ ...f.scope, episodeId: f.input.episodeId }, f.options)), refused("operation_conflict"));
  for (const sql of ["UPDATE birbcrew_ts.job_episodes SET manifest='{}'", "UPDATE birbcrew_ts.job_artifacts SET body='{}'",
    "UPDATE birbcrew_ts.job_model_segments SET purpose='{\"kind\":\"coding\"}'", "DELETE FROM birbcrew_ts.job_model_segments", "TRUNCATE birbcrew_ts.job_artifacts CASCADE"]) {
    await assert.rejects(f.pool.query(sql), { code: "23514" });
  }
  const released = await f.release(); assert.equal(released.state.kind, "released");
  assert.deepEqual(released.state.termination, result.state.termination);
  await assert.rejects(f.store.transaction(db => f.models.reserveSummary(db, { ...f.input, sourceId: randomUUID() })), refused("stale_generation"));
  await f.store.transaction(async db => { const job = await f.jobs.get(db, f.scope.ownerId, f.scope.jobId, true);
    await f.jobs.transition(db, f.scope.ownerId, f.scope.jobId, { desired: job.desired, work: job.work, execution: { kind: "idle" } }); });
  const next = await f.store.transaction(db => f.executions.acquire(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId }));
  assert.equal(next.kind, "acquired"); if (next.kind !== "acquired") throw new Error("Missing next execution");
  await assert.rejects(f.store.transaction(db => f.models.reserveSummary(db, { ...f.input, generation: next.execution.generation, workerId: next.execution.workerId })), refused("operation_busy"));
  assert.equal(f.requests(), 1); assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_model_segments")).rowCount, 1);
  await withControlledJobModelWorker(f.config, f.store, worker => worker.release({ ...f.scope, generation: next.execution.generation, workerId: next.execution.workerId },
    { async adopt() { return next.execution.generation; }, async quiesce() {} }));
  assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_operations")).rowCount, 0);
  assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_events WHERE event->>'actor'='model'")).rowCount, 0);
});

test("a durable zero-request summary refusal replays before cleanup without converting it to unknown usage", async t => {
  const f = await fixture(t), options = { ...f.options, profile: { ...f.profile, model: { ...f.profile.model, contextWindow: 1000 } } };
  const summarize = () => withControlledJobModelWorker(f.config, f.store, worker => worker.summarize(f.input, options));
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT lose_summary_input_refusal CHECK(state->>'kind'<>'input_rejected')");
  await assert.rejects(summarize(), { code: "23514" }); assert.equal(f.requests(), 0);
  await assert.rejects(f.release(), refused("operation_busy"));
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT lose_summary_input_refusal");
  const saved = await summarize(); assert.equal(saved.state.kind, "input_rejected");
  if (saved.state.kind !== "input_rejected") throw new Error("Missing zero-request refusal");
  assert.equal(saved.state.providerRequests, 0); assert.equal("usage" in saved.state, false); assert.equal(f.requests(), 0);
  assert.deepEqual(await summarize(), saved); await f.release(); assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
});

test("a summary start without its process receipt is held rather than replayed, and the source remains readable", async t => {
  const f = await fixture(t), saved = await f.store.transaction(db => f.models.reserveSummary(db, f.input));
  await f.store.transaction(db => f.models.claimStart(db, { ...f.scope, segmentId: saved.segmentId }));
  await assert.rejects(f.summarize(), refused("recovery_required")); assert.equal(f.requests(), 0);
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).execution.kind, "recovery_required");
});

test("Stop supersedes a saved summary after a lost SQL reply without publishing it or replaying inference", async t => {
  const f = await fixture(t);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT hold_summary_commit CHECK(state->>'kind'<>'summary_completed')");
  await assert.rejects(f.summarize(), { code: "23514" }); assert.equal(f.requests(), 1);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "stop" } }));
  await f.release();
  const receipt = await f.store.transaction(db => new JobCommands().applyControl(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId }));
  assert.equal(receipt.outcome.kind, "applied"); assert.equal(f.requests(), 1); assert.equal(f.streamed(), 0);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).execution.kind, "stopped");
  assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_model_segments")).rows[0].kind, "abandoned");
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint);
});

test("a lost summary SQL commit retries the same fsynced response and prevents premature release or another paid request", async t => {
  const f = await fixture(t);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT lose_summary_commit CHECK(state->>'kind'<>'summary_completed')");
  await assert.rejects(f.summarize(), { code: "23514" }); assert.equal(f.requests(), 1);
  const { rows: [row] } = await f.pool.query("SELECT segment_id,state FROM birbcrew_ts.job_model_segments"); assert.equal(row.state.kind, "started");
  const physical = JSON.parse(await readFile(join(f.directory, `${row.segment_id}.json`), "utf8"));
  assert.equal(physical.phase.kind, "settled"); assert.equal(physical.phase.outcome.kind, "summary_result");
  await assert.rejects(f.release(), refused("operation_busy")); assert.equal(f.requests(), 1);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT lose_summary_commit");
  const saved = await f.summarize(); assert.equal(saved.state.kind, "summary_completed"); assert.equal(f.requests(), 1);
  assert.deepEqual(saved.state.kind === "summary_completed" ? saved.state.termination : null, physical.phase.termination);
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint); await f.release();
});

test("invalid observed summaries retain their real usage, block visibly and never dispatch tools or retry automatically", async t => {
  for (const kind of ["tool", "null", "model_change"] as const) await t.test(kind, async t => {
    const f = await fixture(t, kind), saved = await f.summarize(); assert.equal(saved.state.kind, "summary_rejected");
    if (saved.state.kind !== "summary_rejected") throw new Error("Missing known summary rejection");
    assert.equal(saved.state.usage.state, "reported"); assert.equal(f.requests(), 1); assert.equal(f.streamed(), 0);
    if (kind === "model_change") assert.equal(saved.state.usage.model, "unexpected-serving-model");
    const { rows: [row] } = await f.pool.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1", [saved.state.artifactId]);
    const body = codingJson.read(row.body); assert.ok(JSON.stringify(body).includes("invalid_episode_summary"));
    if (kind === "null") assert.ok(JSON.stringify(body).includes("Invalid\\u0000summary"));
    assert.deepEqual(await f.summarize(), saved); assert.equal(f.requests(), 1);
    assert.deepEqual(await f.readCheckpoint(), f.checkpoint); await f.release();
    assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).work, "blocked");
    assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_operations")).rowCount, 0);
  });
});

test("the summary source projection remains bounded and explicit while full escaped and Unicode history stays exact", async t => {
  const f = await fixture(t); let checkpoint = f.checkpoint;
  for (let i = 0; i < 10; i++) checkpoint = appendCodingOwnerMessage(checkpoint, { commandId: randomUUID(), text: '"🪶'.repeat(10000), timestamp: i });
  const source = { ...f.source, checkpoint, manifest: { criticalUnknown: "Keep uncertain", fixtureLarge: '"'.repeat(30000) } },
    input = codingSummaryRequest({ sourceId: f.sourceId, source, sessionId: randomUUID() });
  assert.ok(Buffer.byteLength(input.referenceText) <= 131072); const reference = JSON.parse(input.referenceText);
  assert.equal(reference.truncated, true); assert.equal(reference.sourceDigest, canonicalDigest(source));
  const full = JSON.stringify(source), transcript = JSON.stringify(checkpoint); assert.ok(transcript.startsWith(reference.head)); assert.ok(transcript.endsWith(reference.tail));
  assert.equal(reference.originalBytes, Buffer.byteLength(full)); assert.equal(reference.excerptOf, "checkpoint"); assert.deepEqual(reference.manifest, source.manifest);
  assert.equal(reference.checkpointDigest, canonicalDigest(checkpoint)); assert.equal(input.model.id, f.profile.model.id);
});
