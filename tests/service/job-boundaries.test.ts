import { withControlledJobModelWorker } from "./job-effects-fixture.ts";
import { releaseSqlFixture } from "./job-execution-fixtures.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { contentText, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { questionCardSchema } from "@birbcrew/client/contract";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { OperationRefused } from "../../src/service/job-operations.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { JobModelSegments } from "../../src/service/job-model-segments.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";
import { modelFixture } from "./job-model-fixtures.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
async function fixture(t: TestContext) {
  const { store, auth, pool } = await nativeDatabase(t), actor = await enrolled(auth), other = await enrolled(auth, actor.ownerId);
  const jobs = new JobStore(), commands = new JobCommands(), jobId = randomUUID(), commandId = randomUUID();
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
  const text = "  Exact e\u0301\n";
  await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId, title: "Boundary", text }));
  const scope = { ownerId: actor.ownerId, jobId }, target = { ...scope, commandId };
  const model = { id: "offline", provider: "fixture", api: "test" };
  await store.transaction(db => commands.initialize(db, scope, model));
  return { store, auth, pool, actor, other, jobs, commands, scope, target, model, text,
    read: () => store.transaction(db => jobs.get(db, actor.ownerId, jobId)),
    checkpoint: async () => parseCodingCheckpoint((await pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes")).rows[0].checkpoint),
    async admit(kind: "pause" | "resume" | "interrupt" | "stop") {
      const commandId = randomUUID();
      await auth.within(other.header, (db, device) => jobs.admit(db, device, jobId, { commandId, action: { kind } })); return { ...scope, commandId };
    },
    async message(text: string) {
      const commandId = randomUUID();
      await auth.within(actor.header, (db, device) => jobs.admit(db, device, jobId, { commandId, action: { kind: "message", text } })); return { ...scope, commandId };
    },
  };
}

test("native owner application, receipt and canonical state commit together once, in exact admission order", async t => {
  const f = await fixture(t);
  await assert.rejects(f.store.transaction(async db => { await f.commands.applyMessage(db, f.target); throw new Error("Boundary rolled back"); }), /rolled back/);
  assert.equal((await f.checkpoint()).ownerReceipts.length, 0);
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.scope.ownerId, f.scope.jobId, f.target.commandId))).outcome.kind, "admitted");
  const replies = await Promise.all(Array.from({ length: 8 }, () => f.store.transaction(db => f.commands.applyMessage(db, f.target))));
  assert.ok(replies.every(reply => JSON.stringify(reply) === JSON.stringify(replies[0])));
  assert.equal((await f.checkpoint()).ownerReceipts.length, 1); assert.equal(contentText((await f.checkpoint()).messages[0].content), f.text);
  const first = await f.message("\tFirst 🪶\n"), second = await f.message("  Second e\u0301  ");
  await assert.rejects(f.store.transaction(db => f.commands.applyMessage(db, second)), refused("operation_busy"));
  await f.store.transaction(db => f.commands.applyMessage(db, first)); await f.store.transaction(db => f.commands.applyMessage(db, second));
  assert.deepEqual((await f.checkpoint()).messages.map(message => contentText(message.content)), [f.text, "\tFirst 🪶\n", "  Second e\u0301  "]);
  const job = await f.read(), history = await f.store.transaction(db => f.jobs.history(db, f.scope.ownerId, f.scope.jobId, {}));
  const last = history.events.at(-1); assert.equal(last?.payload.kind, "state");
  if (last?.payload.kind === "state") assert.deepEqual(last.payload.job, job);
  await assert.rejects(f.store.transaction(db => f.commands.initialize(db, f.scope, { ...f.model, id: "replacement" })), refused("operation_conflict"));
});

test("Pause requests its desired state immediately and confirms only after a real model worker finishes", async t => {
  const f = await modelFixture(t), commands = new JobCommands(), entered = Promise.withResolvers<void>(), prepared = Promise.withResolvers<void>();
  const directory = await mkdtemp(join(tmpdir(), "crew-boundary-model-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const running = withControlledJobModelWorker({ directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID(), jobId: f.scope.jobId }, f.store,
    worker => worker.advance(f.input, { signal: new AbortController().signal, profile: { ...f.profile,
      async prepare() { entered.resolve(); await prepared.promise; return { extension() {}, verify() {} }; } } }));
  await entered.promise;
  const commandId = randomUUID(), target = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId };
  await f.auth.within(f.actor.header, (db, device) => f.jobs.admit(db, device, f.scope.jobId, { commandId, action: { kind: "pause" } }));
  const requested = await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId));
  assert.equal(requested.desired, "paused"); assert.notEqual(requested.execution.kind, "paused");
  await assert.rejects(f.store.transaction(db => commands.applyControl(db, target)), refused("operation_busy"));
  prepared.resolve(); const result = await running; assert.equal(result.state.kind, "completed"); assert.equal(f.requests(), 1);
  const receipt = await f.store.transaction(db => commands.applyControl(db, target)); assert.equal(receipt.outcome.kind, "applied");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).execution.kind, "paused");
  assert.deepEqual(await f.store.transaction(db => commands.applyControl(db, target)), receipt);
});

test("opposing Pause and Resume apply in admission order while the latest desired state remains visible", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.commands.applyMessage(db, f.target));
  const pause = await f.admit("pause"), resume = await f.admit("resume");
  assert.equal((await f.read()).desired, "running");
  await assert.rejects(f.store.transaction(db => f.commands.applyControl(db, resume)), refused("operation_busy"));
  await f.store.transaction(db => f.commands.applyControl(db, pause));
  assert.equal((await f.read()).execution.kind, "paused"); assert.equal((await f.read()).desired, "running");
  await f.store.transaction(db => f.commands.applyControl(db, resume)); assert.equal((await f.read()).execution.kind, "idle");
});

test("Interrupt wins over older controls, retains earlier steering, and resumes only on later explicit steering", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.commands.applyMessage(db, f.target));
  const pause = await f.admit("pause"), resume = await f.admit("resume"), before = await f.message("Queued before Interrupt"), interrupt = await f.admit("interrupt");
  await f.store.transaction(db => f.commands.applyControl(db, interrupt)); assert.equal((await f.read()).execution.kind, "interrupted");
  for (const target of [pause, resume]) assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.scope.ownerId, f.scope.jobId, target.commandId))).outcome.kind, "rejected");
  await f.store.transaction(db => f.commands.applyMessage(db, before)); assert.equal((await f.read()).execution.kind, "interrupted");
  const after = await f.message("Continue with this explicit instruction");
  await f.store.transaction(db => f.commands.applyMessage(db, after)); assert.equal((await f.read()).execution.kind, "idle");
});

test("Pause retains a pending question and Stop closes it, rejects queued work, and preserves history", async t => {
  const f = await modelFixture(t, () => fauxAssistantMessage([fauxToolCall("ask_owner", { question: "Continue?" }, { id: "question" })], { stopReason: "toolUse" }));
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  const commands = new JobCommands(), card = questionCardSchema.parse({ kind: "question", cardId: randomUUID(), version: 1, operationId: randomUUID(), nativeCallId: "question",
    createdAt: new Date().toISOString(), expiresAt: null, question: "Continue?" });
  await f.pool.query("INSERT INTO birbcrew_ts.job_cards(owner_id,job_id,card_id,version,body) VALUES($1,$2,$3,$4,$5)", [f.scope.ownerId, f.scope.jobId, card.cardId, 1, JSON.stringify(card)]);
  const admit = async (kind: "pause" | "stop") => {
    const commandId = randomUUID(); await f.auth.within(f.actor.header, (db, device) => f.jobs.admit(db, device, f.scope.jobId, { commandId, action: { kind } }));
    return { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId };
  };
  const pause = await admit("pause"); await f.store.transaction(db => commands.applyControl(db, pause));
  assert.equal((await f.pool.query("SELECT closed_at FROM birbcrew_ts.job_cards")).rows[0].closed_at, null);
  assert.equal((await f.readCheckpoint()).pending.slots[0].kind, "proposed");
  const commandId = randomUUID(), queued = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId };
  await f.auth.within(f.actor.header, (db, device) => f.jobs.admit(db, device, f.scope.jobId,
    { commandId, action: { kind: "message", text: "Preserve this queued instruction in history" } }));
  await assert.rejects(f.store.transaction(db => commands.applyMessage(db, queued)), refused("operation_busy"));
  const stop = await admit("stop");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).desired, "stopped");
  const receipt = await f.store.transaction(db => commands.applyControl(db, stop)); assert.equal(receipt.outcome.kind, "applied");
  assert.deepEqual(await f.store.transaction(db => commands.applyControl(db, stop)), receipt);
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).execution.kind, "stopped");
  assert.ok((await f.pool.query("SELECT closed_at FROM birbcrew_ts.job_cards")).rows[0].closed_at);
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.scope.ownerId, f.scope.jobId, commandId))).outcome.kind, "rejected");
  const checkpoint = parseCodingCheckpoint(await f.readCheckpoint()); assert.equal(checkpoint.pending, null);
  const native = checkpoint.messages.find(message => message.role === "toolResult"); assert.ok(native); assert.equal(native.isError, true);
  assert.match(contentText(native.content), /stopped/);
  const history = await f.store.transaction(db => f.jobs.history(db, f.scope.ownerId, f.scope.jobId, {}));
  assert.ok(history.events.some(event => event.payload.kind === "message" && event.payload.text === "Preserve this queued instruction in history"));
  assert.ok(history.events.some(event => event.payload.kind === "card_closed" && event.payload.resolution === "stopped"));
  await assert.rejects(f.auth.within(f.actor.header, (db, device) => f.jobs.admit(db, device, f.scope.jobId,
    { commandId: randomUUID(), action: { kind: "resume" } })), error => error instanceof Error && error.message === "job_terminal");
  assert.equal(f.requests(), 1);
});

test("a merge arriving after admission rejects queued Resume and steering without reopening the job", async t => {
  const f = await fixture(t); await f.store.transaction(db => f.commands.applyMessage(db, f.target));
  const resume = await f.admit("resume"), message = await f.message("Previously queued");
  await f.store.transaction(async db => { const job = await f.jobs.get(db, f.scope.ownerId, f.scope.jobId, true);
    await f.jobs.transition(db, f.scope.ownerId, f.scope.jobId, { desired: job.desired, execution: job.execution, work: "merged" }); });
  const checkpoint = await f.checkpoint();
  for (const target of [resume, message]) {
    const receipt = await f.store.transaction(db => target === resume ? f.commands.applyControl(db, target) : f.commands.applyMessage(db, target));
    assert.deepEqual(receipt.outcome, { kind: "rejected", reason: "Job terminal" });
  }
  assert.equal((await f.read()).work, "merged"); assert.deepEqual(await f.checkpoint(), checkpoint);
});

test("a finished reply cannot trigger another model request until new owner input is applied", async t => {
  const f = await modelFixture(t), started = await f.start(), commands = new JobCommands();
  await f.store.transaction(db => f.models.complete(db, started.completion));
  await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof }));
  const acquired = await f.store.transaction(db => f.executions.acquire(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId }));
  assert.equal(acquired.kind, "acquired"); if (acquired.kind !== "acquired") throw new Error("Expected successor claim");
  const input = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: acquired.execution.generation,
    workerId: acquired.execution.workerId, episodeId: f.input.episodeId };
  await assert.rejects(f.store.transaction(db => new JobModelSegments().reserve(db, input)), refused("operation_busy"));
  assert.equal(f.requests(), 1);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "message", text: "A new explicit instruction" } }));
  await f.store.transaction(db => commands.applyMessage(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId }));
  const segment = await f.store.transaction(db => new JobModelSegments().reserve(db, input)); assert.equal(segment.state.kind, "reserved");
  assert.equal(f.requests(), 1, "Reserving the next input does not contact the provider");
});
