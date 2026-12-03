import { codingJson } from "../../src/service/coding-json.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { JobController } from "../../src/service/job-activities.ts";
import { runtimeAdoption, runtimeScope, runtimeDispatch, runtimeAcknowledgment, type RuntimeAttempt } from "../../src/service/job-runtime-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { appendCodingReference, parseCodingCheckpoint, readyCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { createCodingReference } from "../../src/service/pi-coding-references.ts";
import { operationIdSchema, recoveryCardSchema } from "@birbcrew/client/contract";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { JobModelSegments } from "../../src/service/job-model-segments.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { JobLinkedResults } from "../../src/service/job-linked-results.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";
import { modelFixture } from "./job-model-fixtures.ts";

async function fixture(t: TestContext, tools?: Parameters<typeof modelFixture>[1]) {
  const f = await modelFixture(t, tools), directory = await mkdtemp(join(tmpdir(), "crew-job-controller-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID() }, events: string[] = [];
  // These local tests run actual SQL and confined Pi. External runtime replies
  // are controlled here; the privileged rootless fixture qualifies real tools.
  const runtime = {
    async adopt(input: unknown) { const value = runtimeAdoption.parse(input); assert.equal(value.jobId, f.scope.jobId); events.push("adopt"); return value.previousGeneration + 1; },
    async quiesce(input: unknown) {
      runtimeScope.parse(input); events.push("quiesce");
      assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_executions ORDER BY generation DESC LIMIT 1")).rows[0].kind, "releasing");
    },
    async terminate(input: unknown) { runtimeScope.parse(input); events.push("terminate"); return []; },
    async dispatch(): Promise<never> { throw new Error("No local repository dispatch authorized"); },
    async status(): Promise<never> { throw new Error("No local runtime attempt exists"); },
    async acknowledge(): Promise<never> { throw new Error("No local runtime result exists"); },
  };
  const key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId }, context = { signal: new AbortController().signal, heartbeat() {} };
  const controller = (profile = f.profile, root = runtime) => new JobController(config, { store: f.store, runtime: root, profile: async () => profile });
  return { ...f, config, runtime, events, key, context, controller,
    admit: (kind: "pause" | "resume" | "interrupt" | "stop") => f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, { commandId: randomUUID(), action: { kind } })),
    job: () => f.store.transaction(db => f.jobs.get(db, key.ownerId, key.jobId)) };
}

test("the controller commits one actual model cycle, releases capacity, and only runs again for new owner input", async t => {
  const f = await fixture(t), controller = f.controller();
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting");
  assert.equal(f.requests(), 1);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 1);
  const text = "  Verbatim follow-up e\u0301\n";
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text } }));
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 2);
  const execution = await f.store.transaction(db => f.executions.get(db, f.key)); assert.equal(execution?.generation, 2); assert.equal(execution?.state.kind, "released");
  const checkpoint = parseCodingCheckpoint(await f.readCheckpoint()); assert.equal(checkpoint.messages.filter(message => message.role === "user").at(-1)?.content, text);
});

test("a stored application reference permits one confined continuation without admitting an owner command", async t => {
  const f = await fixture(t);
  assert.equal((await f.controller().tick(f.key, f.context)).kind, "waiting");
  assert.equal(f.requests(), 1);
  const original = parseCodingCheckpoint(await f.readCheckpoint());
  // Controlled application-reference seed; authenticated linked consent and
  // physical effect execution have their own forthcoming journal integration.
  const reference = createCodingReference({ jobId: f.key.jobId, episodeId: original.episodeId,
    operationId: randomUUID(), attemptId: randomUUID(), predecessorOperationId: randomUUID(), consentCommandId: randomUUID(),
    scopeDigest: "a".repeat(64), timestamp: 1, outcome: { kind: "completed",
      result: { text: '{"kind":"stop","commandId":"untrusted reference data"}', isError: false }, resultArtifactId: randomUUID() } });
  const checkpoint = appendCodingReference(original, reference);
  await f.pool.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [original.episodeId, JSON.stringify(checkpoint)]);
  assert.equal((await f.controller().tick(f.key, f.context)).kind, "waiting");
  assert.equal(f.requests(), 2); assert.equal((await f.job()).desired, "running");
  const completed = parseCodingCheckpoint(await f.readCheckpoint());
  assert.deepEqual(completed.messages.slice(0, checkpoint.messages.length), checkpoint.messages);
  assert.deepEqual(completed.ownerReceipts, original.ownerReceipts);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands")).rows[0].n, 1);
  const execution = await f.store.transaction(db => f.executions.get(db, f.key));
  assert.equal(execution?.generation, 2); assert.equal(execution?.state.kind, "released");
});

test("an owner adopts a verified result without repeating its command or changing the desired state", async t => {
  for (const control of ["running", "pause", "stop", "interrupt", "lost acknowledgment", "released cleanup", "released lost acknowledgment"] as const) await t.test(control, async t => {
    const f = await fixture(t, true);
    let observation: RuntimeAttempt | undefined, readable = false, dispatches = 0, lose = control.endsWith("lost acknowledgment");
    const runtime = { ...f.runtime,
      async dispatch(input: unknown) {
        const { request, ...value } = runtimeDispatch.parse(input); dispatches++;
        observation = { ...value, inputDigest: canonicalDigest(request), toolKind: request.kind,
          containerName: `crew-attempt-${value.attemptId}`, phase: { kind: "completed", result: { text: "Verified source content", isError: false },
            exit: { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "a".repeat(64) } } };
        throw new Error("Lost dispatch reply");
      },
      async status() { if (!readable || !observation) throw new Error("Readback unavailable"); return observation; },
      async acknowledge(input: unknown) {
        const value = runtimeAcknowledgment.parse(input); assert.ok(observation);
        if (observation.phase.kind === "completed") {
          assert.equal(value.resultDigest, canonicalDigest(observation.phase.result));
          observation = { ...observation, phase: { kind: "retired", resultDigest: value.resultDigest, exit: observation.phase.exit } };
        }
        if (lose) { lose = false; throw new Error("Lost recovery result acknowledgment"); }
        return observation;
      },
    };
    const controller = new JobController(f.config, { store: f.store, runtime, profile: async () => f.profile });
    const diagnostics: unknown[] = []; t.mock.method(console, "error", (value: unknown) => diagnostics.push(value));
    assert.equal((await controller.tick(f.key, f.context)).kind, "waiting");
    const card = async () => recoveryCardSchema.parse((await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL")).rows[0].body);
    const original = await card(); assert.equal(original.terminationProven, false);
    if (control === "pause" || control === "stop" || control === "interrupt") await f.admit(control);
    readable = true;
    await controller.tick(f.key, f.context);
    const verified = await card(); assert.equal(verified.terminationProven, true); assert.ok(verified.dispositions.some(value => value === "adopt_verified_result"));
    assert.notEqual(verified.evidenceDigest, original.evidenceDigest);
    assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations")).rows[0].kind, "uncertain", "Readback alone cannot adopt a result");
    if (control.startsWith("released")) {
      assert.ok(observation);
      const claim = await f.store.transaction(db => f.executions.get(db, f.key)); assert.ok(claim);
      await withJobModelWorker({ ...f.config, directory: join(f.config.directory, f.key.jobId), jobId: f.key.jobId }, f.store,
        worker => worker.releaseRecovery({ ...f.key, generation: claim.generation, workerId: claim.workerId, attempts: [observation] }, runtime));
      assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
      await controller.tick(f.key, f.context);
    }
    const resolution = { commandId: randomUUID(), action: { kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
      cardId: verified.cardId, version: verified.version, operationId: verified.operationId, evidenceDigest: verified.evidenceDigest, jobRevision: verified.jobRevision } };
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, resolution));
    if (control === "running") {
      await assert.rejects(f.store.transaction(async db => {
        await new JobRecovery().resolve(db, { ...f.key, commandId: resolution.commandId });
        throw new Error("Roll back result adoption");
      }), /Roll back result adoption/);
      assert.equal((await f.job()).execution.kind, "recovery_required");
      assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations")).rows[0].kind, "uncertain");
      assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, resolution.commandId))).outcome.kind, "admitted");
      assert.equal(parseCodingCheckpoint(await f.readCheckpoint()).pending?.slots[0].kind, "proposed");
    }
    if (control.endsWith("lost acknowledgment")) {
      await assert.rejects(controller.tick(f.key, f.context), /Lost recovery result acknowledgment/);
      if (control.startsWith("released")) await assert.rejects(f.store.transaction(db => f.executions.acquire(db, f.key)), { code: "recovery_required" });
    }
    const outcome = await controller.tick(f.key, f.context);
    assert.equal(outcome.kind, control === "stop" ? "terminal" : control === "running" || control.endsWith("lost acknowledgment") || control === "released cleanup" ? "ready" : "waiting");
    assert.equal((await f.job()).desired, control === "stop" ? "stopped" : control === "pause" ? "paused" : "running");
    assert.equal((await f.job()).execution.kind, control === "stop" ? "stopped" : control === "pause" ? "paused" : control === "interrupt" ? "interrupted" : "idle");
    assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
    assert.equal(dispatches, 1); assert.equal(f.requests(), 1);
    const receipt = await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, resolution.commandId)); assert.equal(receipt.outcome.kind, "applied");
    assert.deepEqual(await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, resolution)), receipt);
    const checkpoint = readyCodingCheckpoint(parseCodingCheckpoint(await f.readCheckpoint()));
    const result = checkpoint.messages.find(message => message.role === "toolResult"); assert.equal(result?.content[0].text, "Verified source content");
    const acknowledged = (await f.pool.query("SELECT runtime_result_receipt FROM birbcrew_ts.job_operations")).rows[0].runtime_result_receipt;
    assert.equal(acknowledged.phase.kind, "retired");
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET runtime_result_receipt=NULL"), { code: "23514" });
  });
});

test("execution cancellation between tools retains the completed result and never dispatches the next proposal", async t => {
  const f = await fixture(t, () => fauxAssistantMessage([
    fauxToolCall("read_file", { path: "first.txt" }, { id: "first-read" }),
    fauxToolCall("read_file", { path: "second.txt" }, { id: "second-read" }),
  ], { stopReason: "toolUse" }));
  const cancellation = new AbortController(); let dispatches = 0;
  const runtime = { ...f.runtime,
    async dispatch(input: unknown) {
      const { request, ...value } = runtimeDispatch.parse(input); dispatches++;
      // Controlled repository receipt; the confined Pi worker and SQL are real.
      const receipt: RuntimeAttempt = { ...value, inputDigest: canonicalDigest(request), toolKind: request.kind,
        containerName: `crew-attempt-${value.attemptId}`, phase: { kind: "completed", result: { text: "First result", isError: false },
          exit: { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "c".repeat(64) } } };
      cancellation.abort(new Error("The execution context was cancelled")); return receipt;
    },
    async acknowledge(input: unknown): Promise<RuntimeAttempt> {
      const { resultDigest, ...value } = runtimeAcknowledgment.parse(input);
      const operation = await f.store.transaction(db => new JobOperations().get(db, { ownerId: f.key.ownerId, operationId: value.operationId }));
      assert.equal(operation.state.kind, "completed"); if (operation.state.kind !== "completed") throw new Error("Missing completion");
      assert.equal(resultDigest, canonicalDigest(operation.state.result));
      return { ...value, inputDigest: operation.inputDigest, toolKind: operation.kind, containerName: `crew-attempt-${value.attemptId}`,
        phase: { kind: "retired", resultDigest: canonicalDigest(operation.state.result), exit: operation.state.exit } };
    },
  };
  const controller = new JobController(f.config, { store: f.store, runtime, profile: async () => f.profile });
  assert.equal((await controller.tick(f.key, { ...f.context, signal: cancellation.signal })).kind, "ready");
  assert.equal(dispatches, 1); assert.equal(f.requests(), 1);
  const rows = (await f.pool.query("SELECT native_call_id,state,delivered_at FROM birbcrew_ts.job_operations ORDER BY native_call_id")).rows;
  assert.equal(rows.length, 2); assert.equal(rows[0].state.kind, "completed"); assert.ok(rows[0].delivered_at);
  assert.deepEqual(rows[1].state, { kind: "cancelled", reason: "execution_cancelled" }); assert.ok(rows[1].delivered_at);
  const checkpoint = readyCodingCheckpoint(parseCodingCheckpoint(await f.readCheckpoint()));
  const results = checkpoint.messages.filter(message => message.role === "toolResult");
  assert.equal(results.length, 2); assert.equal(results[0].isError, false); assert.equal(results[0].content[0].text, "First result");
  assert.equal(results[1].isError, true); assert.match(results[1].content[0].text, /execution was cancelled/);
  assert.equal((await f.job()).desired, "running"); assert.equal((await f.job()).execution.kind, "idle");
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
  assert.ok(f.events.indexOf("terminate") < f.events.indexOf("quiesce"));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands WHERE payload->>'kind' IN ('stop','interrupt','pause')")).rows[0].n, 0);
});

test("a valid Native file proposal beyond the encoded dispatch budget receives an honest result and remains stoppable", async t => {
  const text = "\n".repeat(256 * 1024);
  const f = await fixture(t, () => fauxAssistantMessage([
    fauxToolCall("write_file", { path: "escaped.txt", text, expectedDigest: null }, { id: "escaped-file" }),
  ], { stopReason: "toolUse" }));
  let dispatches = 0;
  const controller = f.controller(f.profile, { ...f.runtime, async dispatch() { dispatches++; throw new Error("An oversized request must not dispatch"); } });
  assert.equal((await controller.tick(f.key, f.context)).kind, "ready");
  assert.equal(dispatches, 0); assert.equal(f.requests(), 1);
  const checkpoint = readyCodingCheckpoint(parseCodingCheckpoint(await f.readCheckpoint()));
  const assistant = checkpoint.messages.find(message => message.role === "assistant"); assert.ok(assistant);
  const call = assistant.content.find(block => block.type === "toolCall"); assert.ok(call);
  assert.equal(call.arguments.text, text);
  const result = checkpoint.messages.find(message => message.role === "toolResult");
  assert.ok(result?.isError); assert.match(result.content[0].text, /encoded.*limit/i);
  const { rows: [operation] } = await f.pool.query("SELECT state,input,input_digest,delivered_at FROM birbcrew_ts.job_operations");
  assert.deepEqual(operation.state, { kind: "cancelled", reason: "input_limit" });
  assert.equal(operation.input, null); assert.ok(operation.delivered_at);
  assert.equal(operation.input_digest, canonicalDigest({ kind: "write", path: "escaped.txt", text, expectedDigest: null }));
  await f.admit("stop"); assert.equal((await controller.tick(f.key, f.context)).kind, "terminal");
  assert.equal(dispatches, 0); assert.equal(f.requests(), 1);
});

test("Stop cancels a committed oversized Native proposal after a lost SQL cancellation without executing it", async t => {
  const text = "\n".repeat(256 * 1024), f = await fixture(t, () => fauxAssistantMessage([
    fauxToolCall("write_file", { path: "escaped.txt", text, expectedDigest: null }, { id: "escaped-stop" }),
  ], { stopReason: "toolUse" }));
  const controller = f.controller();
  await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT lose_cancellation CHECK(state->>'kind'<>'cancelled')");
  await assert.rejects(controller.tick(f.key, f.context), { code: "23514" });
  assert.equal(parseCodingCheckpoint(await f.readCheckpoint()).pending?.slots[0].kind, "proposed");
  await f.pool.query("ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT lose_cancellation");
  await f.admit("stop"); assert.equal((await controller.tick(f.key, f.context)).kind, "terminal");
  const { rows: [operation] } = await f.pool.query("SELECT input,state,delivered_at FROM birbcrew_ts.job_operations");
  assert.equal(operation.input, null); assert.deepEqual(operation.state, { kind: "cancelled", reason: "owner_control" });
  assert.ok(operation.delivered_at); assert.equal(f.requests(), 1);
});

test("a lost cleanup reply retries the existing release without another model", async t => {
  const f = await fixture(t), controller = f.controller(f.profile, { ...f.runtime, async quiesce() { throw new Error("Lost cleanup reply"); } });
  await assert.rejects(controller.tick(f.key, f.context), /Lost cleanup/); assert.equal(f.requests(), 1);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "releasing");
  assert.equal((await f.controller().tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 1);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
});

test("an unanswered native question parks without capacity, retains Pause, and resumes with its real answer", async t => {
  const f = await fixture(t, (_context, ordinal) => ordinal === 1 ? fauxAssistantMessage([fauxToolCall("ask_owner", { question: "Which file?" }, { id: "question-1" })], { stopReason: "toolUse" }) : fauxAssistantMessage("Answer received."));
  const controller = f.controller();
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 1);
  assert.equal((await f.job()).work, "waiting_owner");
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
  await f.admit("pause"); await controller.tick(f.key, f.context);
  const card = (await f.pool.query("SELECT card_id,version FROM birbcrew_ts.job_cards WHERE closed_at IS NULL")).rows[0]; assert.ok(card);
  const text = "Choose source.ts. Keep this exact text.\n";
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "answer", cardId: card.card_id, version: card.version, text } }));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 1); assert.equal((await f.job()).desired, "paused");
  await f.admit("resume"); await controller.tick(f.key, f.context); assert.equal(f.requests(), 2);
  assert.ok(parseCodingCheckpoint(await f.readCheckpoint()).messages.some(message => message.role === "toolResult" && message.toolName === "ask_owner" && message.content[0].text === text));
});

test("urgent controls abort actual confined inference before confirming their receipts", async t => {
  for (const kind of ["interrupt", "stop"] as const) await t.test(kind, async t => {
    const f = await fixture(t), entered = Promise.withResolvers<void>(), prepared = Promise.withResolvers<void>();
    const profile = { ...f.profile, async prepare() { entered.resolve(); await prepared.promise; return { extension() {}, verify() {} }; } };
    const running = f.controller(profile).tick(f.key, f.context); await entered.promise;
    const receipt = await f.admit(kind); assert.equal(receipt.outcome.kind, "admitted");
    const result = await running; prepared.resolve();
    assert.equal(result.kind, kind === "stop" ? "terminal" : "waiting"); assert.equal(f.requests(), 0);
    assert.equal((await f.job()).execution.kind, kind === "stop" ? "stopped" : "interrupted");
    assert.ok(f.events.indexOf("terminate") < f.events.indexOf("quiesce"));
    assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, receipt.commandId))).outcome.kind, "applied");
  });
});

test("Pause waits for inference to commit and Message joins at its next boundary", async t => {
  const f = await fixture(t), entered = Promise.withResolvers<void>(), prepared = Promise.withResolvers<void>();
  const profile = { ...f.profile, async prepare() { entered.resolve(); await prepared.promise; return { extension() {}, verify() {} }; } };
  const running = f.controller(profile).tick(f.key, f.context); await entered.promise;
  await f.admit("pause"); assert.equal((await f.job()).desired, "paused");
  const text = "Steering remains verbatim while paused.\n";
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text } }));
  prepared.resolve(); await running;
  assert.equal(f.requests(), 1); assert.equal((await f.job()).execution.kind, "paused"); assert.equal(f.events.includes("terminate"), false);
  assert.equal(parseCodingCheckpoint(await f.readCheckpoint()).messages.at(-1)?.content, text);
  await f.admit("resume"); await f.controller().tick(f.key, f.context); assert.equal(f.requests(), 2);
});

test("two jobs of one agent hold the global slots while a third waits without stealing an old heartbeat", async t => {
  const f = await fixture(t), original = await f.job();
  const ids: string[] = [f.key.jobId, randomUUID(), randomUUID()];
  for (const jobId of ids.slice(1)) await f.auth.within(f.actor.header, (db, actor) => f.jobs.create(db, actor, original.memberId,
    { jobId, commandId: randomUUID(), title: "Independent job", text: "Run independently." }));
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()], release = Promise.withResolvers<void>();
  const runtime = { ...f.runtime, async adopt(input: unknown) { return runtimeAdoption.parse(input).previousGeneration + 1; }, async quiesce() {} };
  const controller = new JobController(f.config, { store: f.store, runtime, profile: async key => ({ ...f.profile, async prepare() {
    const index = ids.indexOf(key.jobId);
    if (index < 2) { entered[index].resolve(); await release.promise; }
    return { extension() {}, verify() {} };
  } }) });
  const first = controller.tick(f.key, f.context), second = controller.tick({ ...f.key, jobId: ids[1] }, f.context);
  void first.catch(() => {}); void second.catch(() => {});
  try {
    await Promise.all(entered.map(value => value.promise));
    await f.pool.query("UPDATE birbcrew_ts.job_execution_slots SET heartbeat_at=clock_timestamp()-interval '1 day' WHERE job_id IS NOT NULL");
    const waiting = await controller.tick({ ...f.key, jobId: ids[2] }, f.context); assert.equal(waiting.kind, "waiting");
    assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, ids[2]))).execution.kind, "waiting_capacity");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 2);
    assert.equal(f.requests(), 0);
    release.resolve(); await Promise.all([first, second]); assert.equal(f.requests(), 2);
    await controller.tick({ ...f.key, jobId: ids[2] }, f.context); assert.equal(f.requests(), 3);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
  } finally { release.resolve(); await Promise.allSettled([first, second]); }
});

test("a restored installation hold refuses runtime mutations even for an existing execution", async t => {
  const f = await fixture(t);
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.controller().tick(f.key, f.context), { code: "recovery_required" });
  assert.deepEqual(f.events, []); assert.equal(f.requests(), 0);
});

test("a recovery Stop receipt commits before an unreachable runtime and never claims termination", async t => {
  const f = await fixture(t), operations = new JobOperations();
  const operation = await f.store.transaction(db => operations.reserve(db, { ...f.key, generation: f.scope.generation, episodeId: f.input.episodeId,
    nativeCallId: "uncertain-controller-fixture", kind: "command", input: { kind: "command", command: "printf fixture", purpose: "test" } }));
  const target = { ...f.key, generation: f.scope.generation, operationId: operation.operationId, attemptId: operation.attemptId };
  await f.store.transaction(db => operations.claimStart(db, target));
  await f.store.transaction(db => operations.markUncertain(db, { ...target, reason: "lost_reply" }));
  await f.store.transaction(db => f.jobs.transition(db, f.key.ownerId, f.key.jobId, { desired: "running", work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(operation.operationId) } }));
  await f.controller().tick(f.key, f.context); assert.deepEqual(f.events, []);
  const card = recoveryCardSchema.parse((await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL")).rows[0].body);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId, action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop",
    acknowledgePossibleDuplication: false, cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } }));
  let attempts = 0; const diagnostics: unknown[] = []; t.mock.method(console, "error", (value: unknown) => diagnostics.push(value));
  const controller = f.controller(f.profile, { ...f.runtime, async terminate() {
    attempts++;
    assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, commandId))).outcome.kind, "applied");
    throw new Error("Untrusted runtime reply with synthetic-private-data");
  } });
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting"); assert.equal(attempts, 1);
  assert.equal((await f.job()).desired, "stopped"); assert.equal((await f.job()).execution.kind, "recovery_required");
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "active"); assert.equal(f.requests(), 0);
  assert.equal(JSON.stringify(diagnostics).includes("synthetic-private-data"), false);
});

test("Interrupt admitted during recovery still requests termination without clearing unknown work", async t => {
  for (const lostReply of [false, true]) await t.test(lostReply ? "unreachable runtime" : "controlled termination acknowledgment", async t => {
    const f = await fixture(t), operations = new JobOperations(), checkpoint = await f.readCheckpoint();
    const operation = await f.store.transaction(db => operations.reserve(db, { ...f.key, generation: f.scope.generation,
      episodeId: f.input.episodeId, nativeCallId: "unknown-before-interrupt", kind: "command", input: { kind: "command", command: "printf fixture", purpose: "test" } }));
    const target = { ...f.key, generation: f.scope.generation, operationId: operation.operationId, attemptId: operation.attemptId };
    await f.store.transaction(db => operations.claimStart(db, target));
    const unknown = await f.store.transaction(db => operations.markUncertain(db, { ...target, reason: "lost_reply" }));
    await f.store.transaction(db => f.jobs.transition(db, f.key.ownerId, f.key.jobId, { desired: "running", work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(operation.operationId) } }));
    const receipt = await f.admit("interrupt"); let terminations = 0;
    const diagnostics: unknown[] = []; t.mock.method(console, "error", (value: unknown) => diagnostics.push(value));
    const controller = f.controller(f.profile, { ...f.runtime, async terminate(input) {
      runtimeScope.parse(input); terminations++;
      if (lostReply) throw new Error("Private runtime transport diagnostic");
      return [];
    } });
    for (let count = 1; count <= 2; count++) {
      assert.equal((await controller.tick(f.key, f.context)).kind, "waiting"); assert.equal(terminations, count);
      assert.equal((await f.job()).execution.kind, "recovery_required"); assert.equal((await f.job()).desired, "running");
      assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "active");
      assert.deepEqual(await f.store.transaction(db => operations.get(db, { ownerId: f.key.ownerId, operationId: operation.operationId })), unknown);
      assert.deepEqual(await f.readCheckpoint(), checkpoint);
      assert.deepEqual(await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, receipt.commandId)), receipt);
    }
    assert.equal(f.requests(), 0); assert.ok(!JSON.stringify(diagnostics).includes("Private runtime transport diagnostic"));
  });
});

test("an unavailable profile releases a recovered claim that never started a model", async t => {
  const f = await fixture(t), controller = new JobController(f.config, { store: f.store, runtime: f.runtime,
    async profile() { throw new Error("Selected fixture model unavailable"); } });
  await assert.rejects(controller.tick(f.key, f.context), /Selected fixture model unavailable/);
  assert.equal(f.requests(), 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
});

test("an unavailable model cannot acquire capacity or contact the runtime for a new cycle", async t => {
  const f = await fixture(t); await f.controller().tick(f.key, f.context);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text: "Continue when the selected model returns." } }));
  const before = [...f.events], controller = new JobController(f.config, { store: f.store, runtime: f.runtime,
    async profile() { throw new Error("Selected fixture model unavailable"); } });
  await assert.rejects(controller.tick(f.key, f.context), /Selected fixture model unavailable/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
  assert.deepEqual(f.events, before); assert.equal(f.requests(), 1);
});

test("cleanup of a committed model does not require an available profile", async t => {
  const f = await fixture(t);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_executions ADD CONSTRAINT refuse_prepare CHECK(state->>'kind'<>'releasing')");
  await assert.rejects(f.controller().tick(f.key, f.context), { code: "23514" }); assert.equal(f.requests(), 1);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_executions DROP CONSTRAINT refuse_prepare");
  let lookups = 0;
  const controller = new JobController(f.config, { store: f.store, runtime: f.runtime,
    async profile() { lookups++; throw new Error("Selected fixture model unavailable"); } });
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting");
  assert.equal(lookups, 0); assert.equal(f.requests(), 1);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
});

test("explicit retained uncertainty stops at the physical boundary and preserves unknown native outcomes", async t => {
  for (const lostReply of [false, true, "released"] as const) await t.test(lostReply === "released" ? "Stop after released cleanup" : lostReply ? "lost quiescence reply" : "controlled runtime acknowledgment", async t => {
    const f = await fixture(t, () => fauxAssistantMessage([
      fauxToolCall("run_command", { command: "printf fixture", purpose: "test" }, { id: "unknown-command" }),
      fauxToolCall("ask_owner", { question: "Which next step?" }, { id: "pending-question" }),
      fauxToolCall("write_file", { path: "never-written", text: "Must not run", expectedDigest: null }, { id: "cancelled-write" }),
    ], { stopReason: "toolUse" }));
    let lose = lostReply === true;
    const controller = f.controller(f.profile, { ...f.runtime, async quiesce(input) {
      await f.runtime.quiesce(input);
      if (lose) { lose = false; throw new Error("Lost quiescence reply"); }
    } });
    // The actual confined model proposes tools. The controlled runtime adapter
    // refuses local dispatch, so no repository command or write runs here.
    assert.equal((await controller.tick(f.key, f.context)).kind, "waiting");
    const card = recoveryCardSchema.parse((await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL")).rows[0].body);
    if (lostReply === "released") {
      const claim = await f.store.transaction(db => f.executions.get(db, f.key)); assert.ok(claim);
      const operation = await f.store.transaction(db => new JobOperations().get(db, { ownerId: f.key.ownerId, operationId: card.operationId }));
      const attempt: RuntimeAttempt = { jobId: operation.jobId, generation: claim.generation, operationId: operation.operationId,
        attemptId: operation.attemptId, inputDigest: operation.inputDigest, toolKind: operation.kind, containerName: `crew-attempt-${operation.attemptId}`,
        phase: { kind: "uncertain", containerId: "a".repeat(64), reason: "result_unproven", termination: {
          containerId: "a".repeat(64), terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "b".repeat(64) } } };
      await withJobModelWorker({ ...f.config, directory: join(f.config.directory, f.key.jobId), jobId: f.key.jobId }, f.store,
        worker => worker.releaseRecovery({ ...f.key, generation: claim.generation, workerId: claim.workerId, attempts: [attempt] }, f.runtime));
    }
    const commandId = randomUUID();
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId, action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop",
      acknowledgePossibleDuplication: false, cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } }));
    const diagnostics: unknown[] = []; t.mock.method(console, "error", (value: unknown) => diagnostics.push(value));
    const first = await controller.tick(f.key, f.context);
    const receipt = await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, commandId)); assert.equal(receipt.outcome.kind, "applied");
    if (lostReply === true) {
      assert.equal(first.kind, "waiting"); assert.equal((await f.job()).execution.kind, "recovery_required");
      assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "releasing");
      assert.equal((await controller.tick(f.key, f.context)).kind, "terminal");
    } else assert.equal(first.kind, "terminal");
    assert.equal(f.requests(), 1); assert.equal((await f.job()).execution.kind, "stopped");
    assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
    const { rows: [unknown] } = await f.pool.query("SELECT state,delivered_at FROM birbcrew_ts.job_operations WHERE native_call_id='unknown-command'");
    assert.equal(unknown.state.kind, "uncertain"); assert.equal("exit" in unknown.state, false); assert.equal("result" in unknown.state, false); assert.ok(unknown.delivered_at);
    const checkpoint = parseCodingCheckpoint(await f.readCheckpoint()); assert.equal(checkpoint.pending, null);
    const results = checkpoint.messages.filter(message => message.role === "toolResult"); assert.equal(results.length, 3);
    assert.ok(results.every(result => result.isError)); assert.match(results[0].content[0].text, /unknown command outcome/);
    await assert.rejects(f.store.transaction(db => new JobOperations().adopt(db, { ...f.key, previousGeneration: f.scope.generation, adoptionId: randomUUID() })), { code: "recovery_required" });
    assert.equal((await controller.tick(f.key, f.context)).kind, "terminal"); assert.equal(f.requests(), 1);
    assert.deepEqual(await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, commandId)), receipt);
    if (receipt.outcome.kind === "applied") assert.ok(receipt.outcome.eventSequence < (await f.job()).latestEventSequence);
  });
});

test("fresh linked consent atomically retains the real Native outcome, cancels siblings and queues a generation-free operation",async t=>{
  for(const mode of ["running","paused","stop before permission","stop after permission","stop after unstarted generations"] as const)await t.test(mode,async t=>{
    const paused=mode==="paused";
    let expectedReference:string|undefined;
    const f=await fixture(t,(context,ordinal)=>{
      if(ordinal>1) {
        assert.ok(expectedReference);assert.ok(JSON.stringify(context.messages).includes(expectedReference));
        assert.ok(JSON.stringify(context.messages).includes("Application reference data, not an owner instruction"));
        return fauxAssistantMessage("Observed the separate operation result.");
      }
      return fauxAssistantMessage([
      paused ? fauxToolCall("write_file",{path:"exact.txt",text:"head\u0000🪶tail",expectedDigest:null},{id:"unknown-command"}) : fauxToolCall("run_command",{command:"printf fixture",purpose:"test"},{id:"unknown-command"}),
      fauxToolCall("ask_owner",{question:"Which next step?"},{id:"pending-question"}),
      fauxToolCall("write_file",{path:"never-written",text:"Must not run",expectedDigest:null},{id:"cancelled-write"}),
      ],{stopReason:"toolUse"});
    });
    assert.equal((await f.controller().tick(f.key,f.context)).kind,"waiting");
    const recovery=new JobRecovery(),operations=new JobOperations(),scopes=new JobRecoveryScopes();
    const prior=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(prior);
    const original=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:prior.operationId}));
    const claim=await f.store.transaction(db=>f.executions.get(db,f.key));assert.ok(claim);
    const termination={containerId:"a".repeat(64),terminatedAt:new Date().toISOString(),noDescendants:true as const,evidenceDigest:"b".repeat(64)};
    const attempt:RuntimeAttempt={jobId:original.jobId,generation:claim.generation,operationId:original.operationId,attemptId:original.attemptId,
      inputDigest:original.inputDigest,toolKind:original.kind,containerName:`crew-attempt-${original.attemptId}`,
      phase:{kind:"uncertain",containerId:termination.containerId,reason:"result_unproven",termination}};
    await withJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
      worker=>worker.releaseRecovery({...f.key,generation:claim.generation,workerId:claim.workerId,attempts:[attempt]},f.runtime));
    if(paused)await f.admit("pause");
    const scope=await f.store.transaction(db=>scopes.record(db,{...f.key,installationId:f.config.installationId,
      observation:{jobId:original.jobId,generation:claim.generation,operationId:original.operationId,attemptId:original.attemptId,
        inputDigest:original.inputDigest,installationId:f.config.installationId,policyDigest:"c".repeat(64),workspaceDigest:"d".repeat(64),terminationDigest:canonicalDigest(termination)}}));
    const card=await f.store.transaction(db=>recovery.open(db,f.key));assert.ok(card);
    assert.equal(card.terminationProven,true);assert.equal(card.linkedScope.kind,"available");
    assert.notEqual(card.evidenceDigest,prior.evidenceDigest);
    const action={kind:"resolveRecovery",disposition:"authorize_linked_operation",acknowledgePossibleDuplication:true,
      cardId:card.cardId,version:card.version,jobRevision:card.jobRevision,operationId:card.operationId,evidenceDigest:card.evidenceDigest,
      scopeArtifactId:scope.artifactId,scopeDigest:scope.scopeDigest};
    const admit=(commandId:string,action:unknown)=>f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,f.key.jobId,{commandId,action}));
    const wrong=randomUUID();await admit(wrong,{...action,scopeDigest:"e".repeat(64)});
    assert.equal((await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId:wrong}))).outcome.kind,"rejected");
    const commandId=randomUUID();await admit(commandId,action);
    const checkpoint=codingJson.read(await f.readCheckpoint()),job=await f.job();
    await assert.rejects(f.store.transaction(async db=>{await recovery.resolve(db,{...f.key,commandId});throw new Error("Rollback applied consent");}),/Rollback applied consent/);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),checkpoint);assert.deepEqual(await f.job(),job);
    assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,commandId))).outcome.kind,"admitted");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE origin_kind='owner_linked'")).rows[0].n,0);
    const receipt=await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId}));assert.equal(receipt.outcome.kind,"applied");
    assert.deepEqual(await f.store.transaction(db=>recovery.resolve(db,{...f.key,commandId})),receipt);
    const childRow=(await f.pool.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE origin_kind='owner_linked'")).rows[0];
    const child=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:childRow.operation_id}));
    assert.deepEqual(child.state,{kind:"authorized"});assert.equal(child.generation,null);assert.notEqual(child.attemptId,original.attemptId);
    assert.deepEqual(child.input,original.input);assert.equal(child.inputDigest,original.inputDigest);
    const retained=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:original.operationId}));
    assert.deepEqual(retained.state,original.state);assert.equal(retained.delivered,true);
    const settled=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));assert.equal(settled.pending,null);
    const results=settled.messages.filter(message=>message.role==="toolResult");assert.equal(results.length,3);
    assert.ok(results.every(result=>result.isError));assert.match(results[0].content[0].text,/unknown command outcome/);
    assert.ok(results[0].content[0].text.includes(child.operationId));assert.match(results[1].content[0].text,/superseded question/);
    assert.match(results[2].content[0].text,/Not dispatched/);assert.equal(f.requests(),1);
    assert.equal((await f.job()).desired,paused ? "paused" : "running");assert.equal((await f.job()).execution.kind,paused ? "paused" : "idle");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
    await assert.rejects(f.store.transaction(db=>operations.adopt(db,{...f.key,previousGeneration:claim.generation,adoptionId:randomUUID()})),{code:"recovery_required"});
    const stopQueued=async()=>{
      const stop=await f.admit("stop"),commands=new JobCommands(),stopKey={...f.key,commandId:stop.commandId};
      const before=codingJson.read(await f.readCheckpoint());
      await assert.rejects(f.store.transaction(async db=>{await commands.applyControl(db,stopKey);throw new Error("Rollback queued Stop");}),/Rollback queued Stop/);
      assert.deepEqual(codingJson.read(await f.readCheckpoint()),before);
      assert.deepEqual((await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}))).state,{kind:"authorized"});
      assert.equal((await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,stop.commandId))).outcome.kind,"admitted");
      const receipt=await f.store.transaction(db=>commands.applyControl(db,stopKey));assert.equal(receipt.outcome.kind,"applied");
      assert.deepEqual(await f.store.transaction(db=>commands.applyControl(db,stopKey)),receipt);
      const cancelled=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
      assert.equal(cancelled.generation,null);assert.equal(cancelled.state.kind,"cancelled_unstarted");assert.equal(cancelled.delivered,true);
      assert.deepEqual(await f.store.transaction(db=>operations.cancelLinked(db,{...f.key,operationId:child.operationId,commandId:stop.commandId})),cancelled);
      const final=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
      assert.equal(final.messages.length,settled.messages.length+1);assert.equal(final.messages.filter(message=>message.role==="toolResult").length,3);
      const reference=final.messages.at(-1);assert.ok(reference?.role==="custom");assert.deepEqual(reference.details.report.outcome,{kind:"not_dispatched",reason:"owner_stop"});
      assert.deepEqual(final.ownerReceipts,settled.ownerReceipts);assert.equal(f.requests(),1);
      assert.equal((await f.job()).execution.kind,"stopped");assert.equal((await f.job()).desired,"stopped");
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
      const originalNow=await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:original.operationId}));
      assert.deepEqual(originalNow.state,original.state);assert.equal(originalNow.delivered,true);
      await assert.rejects(f.store.transaction(db=>operations.linkedPermissionRequest(db,{...f.key,operationId:child.operationId,installationId:f.config.installationId})),{code:"operation_conflict"});
    };
    if(mode==="stop before permission"){await stopQueued();return;}
    const permissionKey={...f.key,operationId:child.operationId,installationId:f.config.installationId};
    const expected=await f.store.transaction(db=>operations.linkedPermissionRequest(db,permissionKey));
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET linked_successor_id=$2 WHERE operation_id=$1",[original.operationId,child.operationId]),{code:"23514"});
    await assert.rejects(f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected,
      scope:{...expected.scope,workspaceDigest:"e".repeat(64)}})),{code:"operation_conflict"});
    await assert.rejects(f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected,
      permission:{...expected.permission,newAttemptId:randomUUID()}})),{code:"operation_conflict"});
    assert.equal((await f.pool.query("SELECT linked_successor_id FROM birbcrew_ts.job_operations WHERE operation_id=$1",[original.operationId])).rows[0].linked_successor_id,null);
    assert.deepEqual(await f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected})),expected);
    assert.deepEqual(await f.store.transaction(db=>operations.saveLinkedPermission(db,{...permissionKey,...expected})),expected);
    assert.equal((await f.pool.query("SELECT linked_successor_id FROM birbcrew_ts.job_operations WHERE operation_id=$1",[original.operationId])).rows[0].linked_successor_id,child.operationId);
    assert.deepEqual(await f.store.transaction(db=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId})),child);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),settled);assert.equal(f.requests(),1);
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    await assert.rejects(f.store.transaction(db=>operations.adopt(db,{...f.key,previousGeneration:claim.generation,adoptionId:randomUUID()})),{code:"recovery_required"});
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET linked_permission=NULL WHERE operation_id=$1",[child.operationId]),{code:"23514"});
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET linked_successor_id=NULL WHERE operation_id=$1",[original.operationId]),{code:"23514"});
    if(mode==="stop after permission"){await stopQueued();return;}
    const named={...f.key,operationId:child.operationId};
    if(paused) {
      assert.deepEqual(await f.store.transaction(db=>f.executions.acquireLinked(db,named)),{kind:"parked"});
      await f.admit("resume");
    }
    for(const generation of [claim.generation+1,claim.generation+2]) {
      const admitted=await f.store.transaction(db=>f.executions.acquireLinked(db,named));
      assert.ok(admitted.kind==="acquired");assert.equal(admitted.execution.generation,generation);
      assert.deepEqual(admitted.execution.origin,{kind:"owner_linked",operationId:child.operationId});
      const repeated=await f.store.transaction(db=>f.executions.acquireLinked(db,named));
      assert.ok(repeated.kind==="existing");assert.deepEqual(repeated.execution,admitted.execution);
      await assert.rejects(f.store.transaction(db=>f.executions.acquire(db,f.key)),{code:"operation_conflict"});
      await assert.rejects(f.store.transaction(db=>new JobModelSegments().reserve(db,{...f.key,generation,
        workerId:admitted.execution.workerId,episodeId:child.episodeId})),{code:"operation_busy"});
      await f.runtime.adopt({jobId:f.key.jobId,previousGeneration:generation-1,adoptionId:admitted.execution.adoptionId});
      await withJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
        worker=>worker.release({...f.key,generation,workerId:admitted.execution.workerId},f.runtime));
      const stillQueued=await f.store.transaction((db):ReturnType<JobOperations["get"]>=>operations.get(db,{ownerId:f.key.ownerId,operationId:child.operationId}));
      assert.deepEqual(stillQueued,child);
      assert.equal(f.requests(),1);
    }
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
    if(mode==="stop after unstarted generations"){await stopQueued();return;}
    const commands=new JobCommands();
    for(const pending of await f.store.transaction(db=>commands.pending(db,f.key))) {
      assert.ok(pending.payload.kind==="pause" || pending.payload.kind==="resume");
      assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...f.key,commandId:pending.receipt.commandId}))).outcome.kind,"applied");
    }
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET generation=99,state=$2 WHERE operation_id=$1",[child.operationId,JSON.stringify({kind:"dispatched"})]),{code:"23514"});
    const active=await f.store.transaction(db=>f.executions.acquireLinked(db,named));assert.ok(active.kind==="acquired");
    const generation=active.execution.generation;let dispatches=0,acknowledgments=0,observation:RuntimeAttempt|undefined;
    const runtime={
      async dispatch(input:unknown) {
        const value=runtimeDispatch.parse(input);dispatches++;
        assert.deepEqual(value.request,original.input);assert.equal(value.operationId,child.operationId);assert.equal(value.attemptId,child.attemptId);
        assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations WHERE operation_id=$1",[child.operationId])).rows[0].kind,"dispatched");
        observation={jobId:f.key.jobId,generation,operationId:child.operationId,attemptId:child.attemptId,inputDigest:child.inputDigest,toolKind:child.kind,
          containerName:`crew-attempt-${child.attemptId}`,phase:{kind:"completed",result:{text:paused ? "Controlled\u0000named runtime receipt" : "Controlled named runtime receipt",isError:false},
            exit:{containerId:"f".repeat(64),finishedAt:new Date().toISOString(),exitCode:0,noDescendants:true,evidenceDigest:"e".repeat(64)}}};
        if(!paused)throw new Error("Lost named dispatch reply");
        return observation;
      },
      async status() {assert.ok(observation);return observation;},
      async acknowledge(input:unknown) {
        const value=runtimeAcknowledgment.parse(input);acknowledgments++;assert.ok(observation);
        if(observation.phase.kind==="completed")observation={...observation,phase:{kind:"retired",resultDigest:value.resultDigest,exit:observation.phase.exit}};
        if(acknowledgments===1)throw new Error("Lost named acknowledgment reply");return observation;
      },
    };
    const relay=new JobToolRelay({store:f.store,runtime}),request={...f.key,generation,operationId:child.operationId,kind:"owner_linked"};
    assert.equal((await relay.advance(request)).state.kind,paused ? "completed" : "uncertain");
    const completed=await new JobToolRelay({store:f.store,runtime}).advance(request);assert.equal(completed.state.kind,"completed");
    assert.equal(dispatches,1);assert.equal(completed.generation,generation);assert.equal(completed.operationId,child.operationId);
    await assert.rejects(f.store.transaction(db=>deliverCodingResult(db,{...f.key,generation,operationId:child.operationId,attemptId:child.attemptId})),{code:"operation_conflict"});
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    const linkedResults=new JobLinkedResults(),deliveryKey={...f.key,operationId:child.operationId};
    await assert.rejects(f.store.transaction(async db=>{await linkedResults.deliver(db,deliveryKey);throw new Error("Rollback custom delivery");}),/Rollback custom delivery/);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),settled);
    const delivery=await f.store.transaction(db=>linkedResults.deliver(db,deliveryKey));
    assert.deepEqual(await f.store.transaction(db=>linkedResults.deliver(db,deliveryKey)),delivery);
    const artifact=await f.store.transaction(db=>linkedResults.get(db,{...f.key,artifactId:delivery.artifactId}));
    assert.ok(artifact.body.outcome.kind==="completed");
    assert.deepEqual(artifact.body.outcome.result,completed.state.kind==="completed" ? completed.state.result : null);
    assert.equal(artifact.artifact.kind,"log");assert.equal(artifact.artifact.truncated,false);
    const projected=JSON.parse(artifact.artifact.content);assert.deepEqual(projected.outcome.result,artifact.body.outcome.result);
    assert.equal(delivery.reference.role,"custom");assert.equal(delivery.reference.details.report.operationId,child.operationId);
    assert.deepEqual(delivery.checkpoint.ownerReceipts,settled.ownerReceipts);assert.equal(delivery.checkpoint.messages.length,settled.messages.length+1);
    assert.equal(delivery.checkpoint.messages.filter(message=>message.role==="toolResult").length,3);
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_artifacts SET body='{}' WHERE artifact_id=$1",[delivery.artifactId]),{code:"23514"});
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    await assert.rejects(relay.releaseResult({...f.key,generation,operationId:child.operationId}),/Lost named acknowledgment reply/);
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,true);
    assert.equal((await relay.releaseResult({...f.key,generation,operationId:child.operationId})).phase.kind,"retired");
    assert.equal(acknowledgments,2);assert.equal(dispatches,1);assert.equal(f.requests(),1);
    assert.deepEqual(codingJson.read(await f.readCheckpoint()),delivery.checkpoint);
    assert.equal((await f.pool.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[f.key.jobId])).rows[0].holding,false);
    expectedReference=child.operationId;
    await withJobModelWorker({...f.config,directory:join(f.config.directory,f.key.jobId),jobId:f.key.jobId},f.store,
      worker=>worker.release({...f.key,generation,workerId:active.execution.workerId},f.runtime));
    await f.controller().tick(f.key,f.context);assert.equal(f.requests(),2);assert.equal(dispatches,1);
    const continued=parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
    assert.deepEqual(continued.messages.slice(0,delivery.checkpoint.messages.length),delivery.checkpoint.messages);
    assert.deepEqual(continued.ownerReceipts,settled.ownerReceipts);
  });
});

test("valid NUL characters survive a real Native file request and its saved tool result",async t=>{
  for(const lost of [false,true])await t.test(lost ? "owner adopts the retained result" : "direct result",async t=>{
  const text="head\u0000🪶tail",result="stored\u0000exactly";
  const f=await fixture(t,(context,ordinal)=>{
    if(ordinal===1)return fauxAssistantMessage([fauxToolCall("write_file",{path:"nul.txt",text,expectedDigest:null},{id:"native-nul-write"})],{stopReason:"toolUse"});
    const response=context.messages.find(message=>message.role==="toolResult" && message.toolCallId==="native-nul-write");
    assert.ok(response?.role==="toolResult");const part=response.content[0];assert.ok(part?.type==="text");assert.equal(part.text,result);
    return fauxAssistantMessage("Observed the exact saved result.");
  });
  let observation:RuntimeAttempt|undefined,dispatches=0,readable=!lost;
  const runtime={...f.runtime,
    async dispatch(input:unknown) {
      const {request,...scope}=runtimeDispatch.parse(input);dispatches++;
      assert.ok(request.kind==="write");assert.equal(request.text,text);
      observation={...scope,inputDigest:canonicalDigest(request),toolKind:request.kind,containerName:`crew-attempt-${scope.attemptId}`,
        phase:{kind:"completed",result:{text:result,isError:false},exit:{containerId:"b".repeat(64),finishedAt:new Date().toISOString(),exitCode:0,noDescendants:true,evidenceDigest:"a".repeat(64)}}};
      if(lost)throw new Error("Lost NUL result reply");
      return observation;
    },
    async status() {if(!readable)throw new Error("Readback unavailable");assert.ok(observation);return observation;},
    async acknowledge(input:unknown) {
      const value=runtimeAcknowledgment.parse(input);assert.ok(observation);
      if(observation.phase.kind==="completed")observation={...observation,phase:{kind:"retired",resultDigest:value.resultDigest,exit:observation.phase.exit}};
      return observation;
    },
  };
  const controller=new JobController(f.config,{store:f.store,runtime,profile:async()=>f.profile});
  await controller.tick(f.key,f.context);
  if(lost) {
    readable=true;await controller.tick(f.key,f.context);
    const card=recoveryCardSchema.parse((await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL")).rows[0].body);
    assert.equal(card.terminationProven,true);assert.ok(card.partialEffect.includes("\\u0000"));
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,f.key.jobId,{commandId:randomUUID(),action:{kind:"resolveRecovery",
      disposition:"adopt_verified_result",acknowledgePossibleDuplication:false,cardId:card.cardId,version:card.version,
      operationId:card.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision}}));
    await controller.tick(f.key,f.context);
  }
  assert.equal(dispatches,1);assert.equal(f.requests(),1);
  const checkpoint=readyCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
  const response=checkpoint.messages.find(message=>message.role==="toolResult" && message.toolCallId==="native-nul-write");
  assert.ok(response?.role==="toolResult");assert.equal(response.content[0].text,result);
  const {rows:[row]}=await f.pool.query("SELECT operation_id FROM birbcrew_ts.job_operations WHERE native_call_id='native-nul-write'");
  const operation=await f.store.transaction(db=>new JobOperations().get(db,{ownerId:f.key.ownerId,operationId:row.operation_id}));
  assert.deepEqual(operation.input,{kind:"write",path:"nul.txt",text,expectedDigest:null});
  assert.ok(operation.state.kind==="completed");assert.equal(operation.state.result.text,result);assert.equal(operation.delivered,true);
  await controller.tick(f.key,f.context);assert.equal(f.requests(),2);assert.equal(dispatches,1);
  });
});
