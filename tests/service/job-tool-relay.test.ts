import { currentHistoryFixture } from "./job-current-history-fixture.ts";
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
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { operationEffectAcknowledgment, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { effectsObservation } from "../../src/service/job-effects-contract.ts";
import { codingJson } from "../../src/service/coding-json.ts";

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
  const retired = await replacement.releaseResult(target); assert.ok("backend" in retired);
  assert.equal(retired.attempt.phase.kind, "retired");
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

function unavailableBackends(store: Awaited<ReturnType<typeof fixture>>["store"]) {
  let calls = 0;
  const unavailable = async () => { calls++; throw new Error("Old physical backend is unavailable"); };
  const relay = new JobToolRelay({ history: currentHistoryFixture, store, runtime: { progress: unavailable }, effects: {
    dispatch: unavailable, status: unavailable, acknowledge: unavailable,
    readCandidateSource: unavailable, readPublicationSource: unavailable, readRetire: unavailable,
  } });
  return { relay, calls: () => calls };
}

for (const format of ["legacy", "version2", "version2-runtime-ack"] as const) {
  test(`acknowledged ${format} results replay from SQL after quiescence and fresh adoption without old backends`, async t => {
    const f = await fixture(t), relay = controlledToolRelay({ store: f.store, runtime: f.runtime });
    let saved;
    if (format === "legacy") {
      const { request, ...identity } = f.input;
      const reserved = await f.store.transaction(db => f.journal.reserve(db, { ...identity, kind: "command", input: request }));
      const target = { ownerId: f.input.ownerId, jobId: f.input.jobId, generation: f.input.generation, operationId: reserved.operationId, attemptId: reserved.attemptId };
      await f.store.transaction(db => f.journal.claimStart(db, target));
      const observed = await f.runtime.dispatch({ jobId: target.jobId, generation: target.generation, operationId: target.operationId, attemptId: target.attemptId, request });
      const phase = observed.phase;
      assert.equal(phase.kind, "completed"); if (phase.kind !== "completed") assert.fail();
      saved = await f.store.transaction(db => f.journal.complete(db, { ...target, result: phase.result, exit: phase.exit }));
    } else saved = await relay.advance(f.input);
    const target = { ownerId: f.input.ownerId, jobId: f.input.jobId, generation: f.input.generation, operationId: saved.operationId };
    await f.store.transaction(db => f.journal.delivered(db, { ...target, attemptId: saved.attemptId }));
    if (format === "version2-runtime-ack") {
      const ack = operationEffectAcknowledgment(saved); assert.equal(ack.backend, "runtime"); if (ack.backend !== "runtime") assert.fail();
      const observation = await f.runtime.acknowledge(runtimeAcknowledgment.strip().parse(ack.input));
      await f.store.transaction(db => f.journal.acknowledgeResult(db, { ownerId: target.ownerId, observation }));
    } else await relay.releaseResult(target);
    const expected = effectsObservation.parse({ backend: "runtime", attempt: f.retained() });
    const snapshot = async () => (await f.pool.query("SELECT to_jsonb(op)::text AS receipt FROM birbcrew_ts.job_operations op WHERE operation_id=$1", [saved.operationId])).rows[0].receipt;
    const before = await snapshot(), replacement = unavailableBackends(f.store);
    assert.deepEqual((await replacement.relay.advance(f.input)).state, saved.state);
    assert.deepEqual(await replacement.relay.releaseResult(target), expected);
    for (const changed of [{ ownerId: randomUUID() }, { jobId: randomUUID() }, { generation: target.generation + 1 }])
      await assert.rejects(replacement.relay.releaseResult({ ...target, ...changed }), error => error instanceof OperationRefused);
    const termination = { workerId: randomUUID(), terminatedAt: new Date().toISOString(), evidenceDigest: "d".repeat(64) };
    await f.store.transaction(db => f.journal.quiesce(db, { ownerId: target.ownerId, jobId: target.jobId, generation: target.generation, termination }));
    assert.deepEqual(await replacement.relay.releaseResult(target), expected);
    assert.equal(await f.store.transaction(db => f.journal.adopt(db, { ownerId: target.ownerId, jobId: target.jobId, previousGeneration: target.generation, adoptionId: randomUUID() })), target.generation + 1);
    await f.pool.query("UPDATE birbcrew_ts.recovery_control SET instance_id=$1,phase='restored',generation=$2", [randomUUID(), randomUUID()]);
    assert.deepEqual(await replacement.relay.releaseResult(target), expected);
    assert.equal(await snapshot(), before, "Historical replay must preserve the entire SQL operation and receipt");
    assert.equal(replacement.calls(), 0);
    assert.deepEqual(f.counts(), { dispatches: 1, acknowledgments: 1 });
  });
}

test("missing or conflicting retirement never authorizes SQL-only success or changes retained evidence", async t => {
  const f = await fixture(t), relay = controlledToolRelay({ store: f.store, runtime: f.runtime });
  const saved = await relay.advance(f.input);
  const target = { ownerId: f.input.ownerId, jobId: f.input.jobId, generation: f.input.generation, operationId: saved.operationId };
  await f.store.transaction(db => f.journal.delivered(db, { ...target, attemptId: saved.attemptId }));
  const acknowledgment = operationEffectAcknowledgment(saved); assert.equal(acknowledgment.backend, "runtime"); if (acknowledgment.backend !== "runtime") assert.fail();
  const retired = effectsObservation.parse({ backend: "runtime", attempt: await f.runtime.acknowledge(runtimeAcknowledgment.strip().parse(acknowledgment.input)) });
  const receipt = operationEffectRetirement(saved, retired), changed = { ...receipt, completionDigest: "0".repeat(64) };
  const snapshot = async () => (await f.pool.query("SELECT to_jsonb(op)::text AS receipt FROM birbcrew_ts.job_operations op WHERE operation_id=$1", [saved.operationId])).rows[0].receipt;
  const before = await snapshot(), replacement = unavailableBackends(f.store);
  await assert.rejects(f.store.transaction(db => f.journal.acknowledgeEffectResult(db, { ownerId: target.ownerId, observation: changed })), error => error instanceof OperationRefused && error.code === "operation_conflict");
  assert.equal(await snapshot(), before);
  await assert.rejects(replacement.relay.releaseResult(target), /Old physical backend/);
  assert.equal(replacement.calls(), 1); assert.equal(await snapshot(), before);
  // A structurally valid first receipt still needs the TypeScript completion binding.
  await f.pool.query("UPDATE birbcrew_ts.job_operations SET effect_result_receipt=$2 WHERE operation_id=$1", [saved.operationId, codingJson.stringify(changed)]);
  const corrupt = await snapshot();
  await assert.rejects(replacement.relay.releaseResult(target), error => error instanceof OperationRefused && error.code === "operation_conflict");
  assert.equal(replacement.calls(), 1); assert.equal(await snapshot(), corrupt);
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
