import { workspaceToolKind } from "@birbcrew/client/contract";
import { controlledJobController, withControlledJobModelWorker } from "./job-effects-fixture.ts";
import { completionContainerExit } from "../../src/service/job-effect-contract.ts";
import { effectScope } from "../../src/service/job-operation-contract.ts";
import { controllerFixture as fixture } from "./job-controller-fixtures.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { runtimeAdoption, runtimeDispatch, runtimeAcknowledgment, type RuntimeWorkspaceAttempt } from "../../src/service/job-runtime-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { appendCodingReference, parseCodingCheckpoint, readyCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { createCodingReference } from "../../src/service/pi-coding-references.ts";
import { operationIdSchema, recoveryCardSchema } from "@birbcrew/client/contract";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { parseCodingProposal } from "../../src/service/job-tool-catalog.ts";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";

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
  for (const control of ["running", "pause", "stop", "interrupt", "lost acknowledgment", "released cleanup", "released lost acknowledgment", "released maintenance lost acknowledgment"] as const) await t.test(control, async t => {
    const f = await fixture(t, true);
    let observation: RuntimeWorkspaceAttempt | undefined, readable = false, dispatches = 0, lose = control.endsWith("lost acknowledgment"), maintenanceProbe = false;
    const runtime = { ...f.runtime,
      async dispatch(input: unknown) {
        const { request, ...value } = runtimeDispatch.parse(input); dispatches++;
        observation = { ...value, inputDigest: canonicalDigest(request), toolKind: workspaceToolKind.parse(request.kind),
          containerName: `crew-attempt-${value.attemptId}`, phase: { kind: "completed", result: { text: "Verified source content", isError: false },
            exit: { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "a".repeat(64) } } };
        throw new Error("Lost dispatch reply");
      },
      async status() { if (!readable || !observation) throw new Error("Readback unavailable"); return observation; },
      async acknowledge(input: unknown) {
        const value = runtimeAcknowledgment.parse(input); assert.ok(observation);
        if (maintenanceProbe) await assert.rejects(f.pool.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton FOR UPDATE NOWAIT"), { code: "55P03" });
        if (observation.phase.kind === "completed") {
          assert.equal(value.resultDigest, canonicalDigest(observation.phase.result));
          observation = { ...observation, phase: { kind: "retired", resultDigest: value.resultDigest, exit: observation.phase.exit } };
        }
        if (lose) { lose = false; throw new Error("Lost recovery result acknowledgment"); }
        return observation;
      },
    };
    const controller = controlledJobController(f.config, { store: f.store, runtime, profile: async () => f.profile });
    let maintenanceOutcome: Awaited<ReturnType<typeof controller.tick>> | undefined;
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
      await withControlledJobModelWorker({ ...f.config, directory: join(f.config.directory, f.key.jobId), jobId: f.key.jobId }, f.store,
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
    if (control === "released maintenance lost acknowledgment") {
      const maintenance = new InstallationMaintenance(f.pool), holdId = randomUUID();
      await maintenance.begin({ holdId, purpose: "backup" });
      const acknowledged = async () => (await f.pool.query(`SELECT birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt) AS acknowledged
        FROM birbcrew_ts.job_operations WHERE operation_id=$1`, [verified.operationId])).rows[0].acknowledged;
      assert.equal(await acknowledged(), false);
      await assert.rejects(controller.drainMaintenance({ ...f.key, holdId: randomUUID() }, f.context), { code: "recovery_required" });
      maintenanceProbe = true;
      maintenanceOutcome = await controller.drainMaintenance({ ...f.key, holdId }, f.context);
      assert.equal(maintenanceOutcome.kind, "ready");
      maintenanceProbe = false;
      assert.equal(await acknowledged(), true);
      assert.equal(f.requests(), 1); assert.equal(dispatches, 1);
      assert.equal((await maintenance.status()).holdId, holdId);
      await maintenance.release(holdId);
      await assert.rejects(controller.drainMaintenance({ ...f.key, holdId }, f.context), { code: "recovery_required" });
    }
    const outcome = maintenanceOutcome ?? await controller.tick(f.key, f.context);
    assert.equal(outcome.kind, control === "stop" ? "terminal" : control === "running" || control.endsWith("lost acknowledgment") || control === "released cleanup" ? "ready" : "waiting");
    assert.equal((await f.job()).desired, control === "stop" ? "stopped" : control === "pause" ? "paused" : "running");
    assert.equal((await f.job()).execution.kind, control === "stop" ? "stopped" : control === "pause" ? "paused" : control === "interrupt" ? "interrupted" : "idle");
    assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
    assert.equal(dispatches, 1); assert.equal(f.requests(), 1);
    const receipt = await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, resolution.commandId)); assert.equal(receipt.outcome.kind, "applied");
    assert.deepEqual(await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, resolution)), receipt);
    const checkpoint = readyCodingCheckpoint(parseCodingCheckpoint(await f.readCheckpoint()));
    const result = checkpoint.messages.find(message => message.role === "toolResult"); assert.equal(result?.content[0].text, "Verified source content");
    const acknowledged = (await f.pool.query("SELECT COALESCE(runtime_result_receipt,effect_result_receipt->'retired'->'receipt') AS runtime_result_receipt FROM birbcrew_ts.job_operations")).rows[0].runtime_result_receipt;
    assert.equal(acknowledged.phase.kind, "retired");
    await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET runtime_result_receipt=NULL,effect_result_receipt=NULL"), { code: "23514" });
  });
});

test("Stop cancels a reserved proposal while its dispatch gate is waiting", async t => {
  const request = parseCodingProposal({ name: "read_file", arguments: { path: "waiting.txt" } });
  assert.equal(request.kind, "read"); if (request.kind !== "read") assert.fail();
  const f = await fixture(t, () => fauxAssistantMessage([
    fauxToolCall("read_file", { path: request.path }, { id: "waiting-read" }),
  ], { stopReason: "toolUse" }));
  let advances = 0;
  // Hold the dispatch gate using a real never-started SQL reservation.
  // Root observation and publication are qualified by the watch fixture.
  t.mock.method(JobToolRelay.prototype, "advance", async () => {
    advances++;
    assert.equal(advances, 1, "A queued Stop must win before another dispatch attempt");
    const execution = await f.store.transaction(db => f.executions.get(db, f.key)); assert.ok(execution);
    const job = await f.job();
    const operation = await f.store.transaction(db => new JobOperations().reserve(db, { ...f.key, generation: execution.generation,
      episodeId: job.activeEpisode, nativeCallId: "waiting-read", kind: request.kind, input: request }));
    await f.admit("stop");
    return operation;
  });
  assert.equal((await f.controller().tick(f.key, f.context)).kind, "terminal");
  assert.equal(advances, 1);
  const rows = (await f.pool.query("SELECT state,physical_start_nonce,delivered_at FROM birbcrew_ts.job_operations")).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].physical_start_nonce, null);
  assert.deepEqual(rows[0].state, { kind: "cancelled", reason: "owner_control" }); assert.ok(rows[0].delivered_at);
  assert.equal((await f.job()).execution.kind, "stopped");
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
});

test("Interrupt reconciles a started command before trying to release its pending Native slot",async t=>{
  const f=await fixture(t,()=>fauxAssistantMessage([fauxToolCall("run_command",{command:"printf owned",purpose:"test"},{id:"interrupt-running-command"})],{stopReason:"toolUse"}));
  let observation:RuntimeWorkspaceAttempt|undefined,dispatches=0,reads=0,terminations=0;
  const interrupted=Promise.withResolvers<void>();
  const controller=f.controller(f.profile,{...f.runtime,
    async dispatch(input){
      const {request,...target}=runtimeDispatch.parse(input);dispatches++;
      // The repository process and termination receipt are controlled here;
      // Native inference, the journal and controller reconciliation are real.
      observation={...target,inputDigest:canonicalDigest(request),toolKind:workspaceToolKind.parse(request.kind),containerName:`crew-attempt-${target.attemptId}`,
        phase:{kind:"running",containerId:"a".repeat(64),deadline:new Date(Date.now()+60_000).toISOString()}};
      await f.admit("interrupt");return observation;
    },
    async terminate(input){
      effectScope.parse(input);terminations++;assert.ok(observation);
      observation={...observation,phase:{kind:"uncertain",containerId:"a".repeat(64),reason:"result_unproven",termination:{
        containerId:"a".repeat(64),terminatedAt:new Date().toISOString(),noDescendants:true,evidenceDigest:"b".repeat(64)}}};
      interrupted.resolve();return [observation];
    },
    async status(){reads++;await interrupted.promise;assert.ok(observation);return observation;},
  });
  assert.equal((await controller.tick(f.key,f.context)).kind,"waiting");
  assert.equal(dispatches,1);assert.ok(reads>0);assert.ok(terminations>0);assert.equal(f.requests(),1);
  const {rows:[operation]}=await f.pool.query("SELECT state,delivered_at FROM birbcrew_ts.job_operations WHERE native_call_id='interrupt-running-command'");
  assert.equal(operation.state.kind,"uncertain");assert.equal(operation.delivered_at,null);
  assert.equal((await f.job()).execution.kind,"recovery_required");
  assert.equal((await f.store.transaction(db=>f.executions.get(db,f.key)))?.state.kind,"active");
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
      const receipt: RuntimeWorkspaceAttempt = { ...value, inputDigest: canonicalDigest(request), toolKind: workspaceToolKind.parse(request.kind),
        containerName: `crew-attempt-${value.attemptId}`, phase: { kind: "completed", result: { text: "First result", isError: false },
          exit: { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "c".repeat(64) } } };
      cancellation.abort(new Error("The execution context was cancelled")); return receipt;
    },
    async acknowledge(input: unknown): Promise<RuntimeWorkspaceAttempt> {
      const { resultDigest, ...value } = runtimeAcknowledgment.parse(input);
      const operation = await f.store.transaction(db => new JobOperations().get(db, { ownerId: f.key.ownerId, operationId: value.operationId }));
      assert.equal(operation.state.kind, "completed"); if (operation.state.kind !== "completed") throw new Error("Missing completion");
      const exit = completionContainerExit(operation.state); assert.ok(exit);
      assert.equal(resultDigest, canonicalDigest(operation.state.result));
      return { ...value, inputDigest: operation.inputDigest, toolKind: workspaceToolKind.parse(operation.kind), containerName: `crew-attempt-${value.attemptId}`,
        phase: { kind: "retired", resultDigest: canonicalDigest(operation.state.result), exit } };
    },
  };
  const controller = controlledJobController(f.config, { store: f.store, runtime, profile: async () => f.profile });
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
  const controller = controlledJobController(f.config, { store: f.store, runtime, profile: async key => ({ ...f.profile, async prepare() {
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
  await f.controller().tick(f.key, f.context); assert.equal(f.events.includes("quiesce"), false);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "active");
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
      effectScope.parse(input); terminations++;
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
  const f = await fixture(t), controller = controlledJobController(f.config, { store: f.store, runtime: f.runtime,
    async profile() { throw new Error("Selected fixture model unavailable"); } });
  await assert.rejects(controller.tick(f.key, f.context), /Selected fixture model unavailable/);
  assert.equal(f.requests(), 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
});

test("an unavailable model cannot acquire capacity or contact the runtime for a new cycle", async t => {
  const f = await fixture(t); await f.controller().tick(f.key, f.context);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text: "Continue when the selected model returns." } }));
  const before = [...f.events], controller = controlledJobController(f.config, { store: f.store, runtime: f.runtime,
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
  const controller = controlledJobController(f.config, { store: f.store, runtime: f.runtime,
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
      const attempt: RuntimeWorkspaceAttempt = { jobId: operation.jobId, generation: claim.generation, operationId: operation.operationId,
        attemptId: operation.attemptId, inputDigest: operation.inputDigest, toolKind: workspaceToolKind.parse(operation.kind), containerName: `crew-attempt-${operation.attemptId}`,
        phase: { kind: "uncertain", containerId: "a".repeat(64), reason: "result_unproven", termination: {
          containerId: "a".repeat(64), terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "b".repeat(64) } } };
      await withControlledJobModelWorker({ ...f.config, directory: join(f.config.directory, f.key.jobId), jobId: f.key.jobId }, f.store,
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

test("valid NUL characters survive a real Native file request and its saved tool result",async t=>{
  for(const lost of [false,true])await t.test(lost ? "owner adopts the retained result" : "direct result",async t=>{
  const text="head\u0000🪶tail",result="stored\u0000exactly";
  const f=await fixture(t,(context,ordinal)=>{
    if(ordinal===1)return fauxAssistantMessage([fauxToolCall("write_file",{path:"nul.txt",text,expectedDigest:null},{id:"native-nul-write"})],{stopReason:"toolUse"});
    const response=context.messages.find(message=>message.role==="toolResult" && message.toolCallId==="native-nul-write");
    assert.ok(response?.role==="toolResult");const part=response.content[0];assert.ok(part?.type==="text");assert.equal(part.text,result);
    return fauxAssistantMessage("Observed the exact saved result.");
  });
  let observation:RuntimeWorkspaceAttempt|undefined,dispatches=0,readable=!lost;
  const runtime={...f.runtime,
    async dispatch(input:unknown) {
      const {request,...scope}=runtimeDispatch.parse(input);dispatches++;
      assert.ok(request.kind==="write");assert.equal(request.text,text);
      observation={...scope,inputDigest:canonicalDigest(request),toolKind:workspaceToolKind.parse(request.kind),containerName:`crew-attempt-${scope.attemptId}`,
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
  const controller=controlledJobController(f.config,{store:f.store,runtime,profile:async()=>f.profile});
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
