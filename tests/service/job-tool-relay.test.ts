import { controlledToolRelay } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobOperations, OperationRefused } from "../../src/service/job-operations.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { RuntimeRefused, runtimeDispatch, runtimeTarget, runtimeAcknowledgment, runtimeProgress, type RuntimeWorkspaceAttempt } from "../../src/service/job-runtime-state.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createCodingCheckpoint, parseCodingCheckpoint, readyCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";

async function fixture(t: TestContext) {
  const { store, auth, pool } = await nativeDatabase(t), actor = await enrolled(auth);
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
  const jobs = new JobStore(), journal = new JobOperations(), jobId = randomUUID();
  await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId: randomUUID(), title: "Relay", text: "Run the fixture" }));
  const job = await store.transaction(db => jobs.get(db, actor.ownerId, jobId));
  const generation = await store.transaction(db => journal.adopt(db, { ownerId: actor.ownerId, jobId, previousGeneration: 0, adoptionId: randomUUID() }));
  const input = { ownerId: actor.ownerId, jobId, generation, episodeId: job.activeEpisode, nativeCallId: "native-command-1",
    request: { kind: "command", command: "printf once >> effect-count", cwd: ".", purpose: "test", timeoutMs: 600000 } };
  let dispatches = 0, acknowledgments = 0;
  let retained: RuntimeWorkspaceAttempt | undefined;
  const runtime = {
    async progress() { return runtimeProgress.parse({ kind: "unavailable" }); },
    async dispatch(value: unknown) {
      const request = runtimeDispatch.parse(value); dispatches++;
      const row = await pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations WHERE operation_id=$1", [request.operationId]);
      assert.ok(["dispatched", "uncertain"].includes(row.rows[0]?.kind), "Dispatch must follow committed SQL start intent");
      retained = { jobId, generation, operationId: request.operationId, attemptId: request.attemptId,
        inputDigest: canonicalDigest(request.request), toolKind: request.request.kind, containerName: `crew-attempt-${request.attemptId}`,
        phase: { kind: "completed", result: { text: "once", isError: false }, exit: { containerId: "a".repeat(64), finishedAt: new Date().toISOString(),
          exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) } } };
      return retained;
    },
    async status(value: unknown) {
      const target = runtimeTarget.parse(value);
      if (!retained) throw new RuntimeRefused("attempt_not_found");
      assert.equal(target.attemptId, retained.attemptId); assert.equal(target.operationId, retained.operationId);
      return retained;
    },
    async acknowledge(value: unknown) {
      const target = runtimeAcknowledgment.parse(value); acknowledgments++;
      assert.ok(retained);
      const row = await pool.query("SELECT state FROM birbcrew_ts.job_operations WHERE operation_id=$1", [target.operationId]);
      assert.equal(row.rows[0]?.state.kind, "completed", "SQL result must commit before runtime result retirement");
      if (retained.phase.kind === "completed") {
        assert.equal(target.resultDigest, canonicalDigest(retained.phase.result));
        retained = { ...retained, phase: { kind: "retired", resultDigest: target.resultDigest, exit: retained.phase.exit } };
      }
      return retained;
    },
  };
  return { store, pool, journal, input, runtime, counts: () => ({ dispatches, acknowledgments }), retained: () => retained };
}

test("lost dispatch and acknowledgment replies recover one saved result without another dispatch", async t => {
  const f = await fixture(t);
  const relay = controlledToolRelay({ store: f.store, runtime: { ...f.runtime, async dispatch(input) {
    await f.runtime.dispatch(input); throw new Error("Reply lost after physical completion");
  } } });
  assert.equal((await relay.advance(f.input)).state.kind, "uncertain");
  const replacement = controlledToolRelay({ store: f.store, runtime: f.runtime });
  const saved = await replacement.advance(f.input);
  assert.deepEqual(saved.state.kind === "completed" ? saved.state.result : undefined, { text: "once", isError: false });
  assert.equal(f.retained()?.phase.kind, "completed");
  const loss = controlledToolRelay({ store: f.store, runtime: { ...f.runtime, async acknowledge(input) {
    await f.runtime.acknowledge(input); throw new Error("Acknowledgment reply lost");
  } } });
  const target = { ownerId: f.input.ownerId, jobId: f.input.jobId, generation: f.input.generation, operationId: saved.operationId };
  await assert.rejects(loss.releaseResult(target), /reply lost/);
  assert.equal((await replacement.releaseResult(target)).attempt.phase.kind, "retired");
  assert.deepEqual((await replacement.advance(f.input)).state, saved.state);
  assert.deepEqual(f.counts(), { dispatches: 1, acknowledgments: 2 });
});

test("a committed start with a lost request holds its original identity and blocks a new command", async t => {
  const f = await fixture(t);
  const relay = controlledToolRelay({ store: f.store, runtime: { ...f.runtime, async dispatch() { throw new Error("Request never arrived"); } } });
  const first = await relay.advance(f.input), replay = await relay.advance(f.input);
  assert.equal(first.attemptId, replay.attemptId);
  assert.deepEqual(replay.state, { kind: "uncertain", reason: "handle_unproven" });
  await assert.rejects(relay.advance({ ...f.input, nativeCallId: "new-call" }), error => error instanceof OperationRefused && error.code === "operation_busy");
  assert.deepEqual(f.counts(), { dispatches: 0, acknowledgments: 0 });
});

test("SQL completion failure leaves the runtime result available for a later retry", async t => {
  const f = await fixture(t);
  const relay = controlledToolRelay({ store: f.store, runtime: { ...f.runtime, async dispatch(input) {
    const result = await f.runtime.dispatch(input);
    await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
    return result;
  } } });
  await assert.rejects(relay.advance(f.input), { code: "55000" });
  assert.equal(f.retained()?.phase.kind, "completed"); assert.equal(f.counts().acknowledgments, 0);
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
  assert.equal((await controlledToolRelay({ store: f.store, runtime: f.runtime }).advance(f.input)).state.kind, "completed");
  assert.equal(f.counts().dispatches, 1);
});

test("a retry racing the first dispatch cannot create another attempt", async t => {
  const f = await fixture(t);
  let entered: () => void = () => {}, release: () => void = () => {};
  const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const relay = controlledToolRelay({ store: f.store, runtime: { ...f.runtime, async dispatch(input) { entered(); await gate; return f.runtime.dispatch(input); } } });
  const first = relay.advance(f.input); await started;
  const retry = await relay.advance(f.input); assert.equal(retry.state.kind, "uncertain");
  release(); const completed = await first;
  assert.equal(completed.state.kind, "completed"); assert.equal(completed.attemptId, retry.attemptId);
  assert.equal(f.counts().dispatches, 1);
});

test("result retirement cannot turn an undispatched reservation into a start", async t => {
  const f = await fixture(t);
  const { request, ...identity } = f.input;
  const saved = await f.store.transaction(db => f.journal.reserve(db, { ...identity, kind: "command", input: request }));
  const relay = controlledToolRelay({ store: f.store, runtime: f.runtime });
  await assert.rejects(relay.releaseResult({ ownerId: f.input.ownerId, jobId: f.input.jobId, generation: f.input.generation, operationId: saved.operationId }),
    error => error instanceof OperationRefused && error.code === "recovery_required");
  assert.equal((await f.store.transaction(db => f.journal.get(db, { ownerId: f.input.ownerId, operationId: saved.operationId }))).state.kind, "reserved");
  assert.deepEqual(f.counts(), { dispatches: 0, acknowledgments: 0 });
});

test("a returned result for a different input or attempt cannot complete the SQL operation", async t => {
  const f = await fixture(t);
  const relay = controlledToolRelay({ store: f.store, runtime: { ...f.runtime, async dispatch(input) {
    return { ...await f.runtime.dispatch(input), inputDigest: "c".repeat(64) };
  } } });
  const held = await relay.advance(f.input); assert.equal(held.state.kind, "uncertain");
  assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations WHERE operation_id=$1", [held.operationId])).rows[0].kind, "uncertain");
  assert.equal(f.counts().dispatches, 1);
  assert.equal(f.counts().acknowledgments, 0);
});

async function pendingCheckpoint(f: Awaited<ReturnType<typeof fixture>>, command = f.input.request.command) {
  const { kind: _kind, ...args } = f.input.request;
  const proposal = { ...fauxAssistantMessage([fauxToolCall("run_command", { ...args, command }, { id: f.input.nativeCallId })], { stopReason: "toolUse" }), thinkingLevel: "off" };
  const initial = createCodingCheckpoint({ jobId: f.input.jobId, episodeId: f.input.episodeId,
    model: { api: proposal.api, provider: proposal.provider, id: proposal.model } });
  const checkpoint = parseCodingCheckpoint({ ...initial, pending: { proposal, slots: [{ kind: "proposed", nativeCallId: f.input.nativeCallId, toolName: "run_command" }] } });
  await f.pool.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$3 WHERE owner_id=$1 AND job_id=$2", [f.input.ownerId, f.input.jobId, JSON.stringify(checkpoint)]);
  return checkpoint;
}

test("native result delivery and its receipt commit atomically and redeliver the exact saved output", async t => {
  const f = await fixture(t), prior = await pendingCheckpoint(f);
  const saved = await controlledToolRelay({ store: f.store, runtime: f.runtime }).advance(f.input);
  const target = { ownerId: f.input.ownerId, jobId: f.input.jobId, generation: f.input.generation, operationId: saved.operationId, attemptId: saved.attemptId };
  await assert.rejects(f.store.transaction(async db => { await deliverCodingResult(db, target); throw new Error("Rollback native delivery"); }), /Rollback/);
  const checkpoint = async () => (await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [f.input.episodeId])).rows[0].checkpoint;
  assert.deepEqual(await checkpoint(), prior);
  assert.equal((await f.store.transaction(db => f.journal.get(db, { ownerId: f.input.ownerId, operationId: saved.operationId }))).delivered, false);
  const delivered = await f.store.transaction(db => deliverCodingResult(db, target));
  assert.deepEqual(await f.store.transaction(db => deliverCodingResult(db, target)), delivered);
  const ready = readyCodingCheckpoint(delivered), result = ready.messages.at(-1);
  assert.equal(result?.role, "toolResult");
  if (result?.role === "toolResult") { assert.equal(result.toolCallId, f.input.nativeCallId); assert.equal(result.content[0].text, "once"); }
  // Flushing a settled batch does not prevent a lost delivery reply from replaying.
  await f.pool.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [f.input.episodeId, JSON.stringify(ready)]);
  assert.deepEqual(await f.store.transaction(db => deliverCodingResult(db, target)), ready);
});

test("native delivery refuses a proposal whose input differs from the journal", async t => {
  const f = await fixture(t); await pendingCheckpoint(f, "printf different");
  const saved = await controlledToolRelay({ store: f.store, runtime: f.runtime }).advance(f.input);
  await assert.rejects(f.store.transaction(db => deliverCodingResult(db, { ownerId: f.input.ownerId, jobId: f.input.jobId, generation: f.input.generation,
    operationId: saved.operationId, attemptId: saved.attemptId })), error => error instanceof OperationRefused && error.code === "operation_conflict");
  assert.equal((await f.store.transaction(db => f.journal.get(db, { ownerId: f.input.ownerId, operationId: saved.operationId }))).delivered, false);
});
