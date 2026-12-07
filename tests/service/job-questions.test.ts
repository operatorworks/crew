import { releaseSqlFixture } from "./job-execution-fixtures.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { contentText, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { JobQuestions } from "../../src/service/job-questions.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { OperationRefused } from "../../src/service/job-operations.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { parseCodingProposal } from "../../src/service/job-tool-catalog.ts";
import { appendCodingOwnerMessage, createCodingCheckpoint, parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { enrolled } from "./native-fixtures.ts";
import { modelFixture } from "./job-model-fixtures.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
const question = () => fauxAssistantMessage([fauxToolCall("ask_owner", { question: "Which exact instruction?" }, { id: "native-question" })], { stopReason: "toolUse" });
async function fixture(t: TestContext, answer?: string) {
  const f = await modelFixture(t, (context, ordinal) => {
    if (ordinal === 1 || answer === undefined) return question();
    const result = context.messages.findLast(message => message.role === "toolResult"); assert.ok(result);
    assert.equal(result.toolName, "ask_owner"); assert.equal(contentText(result.content), answer);
    return fauxAssistantMessage("Exact persisted answer received.");
  });
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  const questions = new JobQuestions(), scope = { ownerId: f.scope.ownerId, jobId: f.scope.jobId };
  const source = { ...scope, episodeId: f.input.episodeId, nativeCallId: "native-question" };
  const card=await f.store.transaction(db=>questions.open(db,source));assert.ok(card);
  return { ...f, questions, source, card,
    async answer(text: string, cardId: string, version = 1, header = f.actor.header) {
      const commandId = randomUUID();
      await f.auth.within(header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "answer", cardId, version, text } }));
      return { ...scope, commandId };
    } };
}

test("question open and answer retries preserve one card, exact full owner text, and atomic native delivery", async t => {
  const answer = " 🪶".repeat(13107) + "\n", f = await fixture(t, answer);
  const copies = await Promise.all(Array.from({ length: 6 }, () => f.store.transaction(db => new JobQuestions().open(db, f.source))));
  assert.ok(copies.every(card => card?.cardId === f.card.cardId));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards")).rows[0].n, 1);
  const other = await enrolled(f.auth, f.scope.ownerId), target = await f.answer(answer, f.card.cardId, 1, other.header);
  const checkpoint = await f.readCheckpoint();
  await assert.rejects(f.store.transaction(async db => { await f.questions.answer(db, target); throw new Error("Answer delivery rolled back"); }), /rolled back/);
  assert.deepEqual(await f.readCheckpoint(), checkpoint); assert.equal((await f.pool.query("SELECT closed_at FROM birbcrew_ts.job_cards")).rows[0].closed_at, null);
  const receipts = await Promise.all(Array.from({ length: 6 }, () => f.store.transaction(db => new JobQuestions().answer(db, target))));
  assert.ok(receipts.every(receipt => JSON.stringify(receipt) === JSON.stringify(receipts[0]))); assert.equal(receipts[0].outcome.kind, "applied");
  const closed = await f.store.transaction(db => f.questions.open(db, f.source)); assert.ok(closed);assert.equal(closed.closed, true); assert.equal(closed.cardId, f.card.cardId);
  const result = await runCodingPiSegment({ checkpoint: await f.readCheckpoint(), segmentId: randomUUID(), signal: new AbortController().signal }, f.profile);
  assert.equal(result.kind, "complete"); assert.equal(f.requests(), 2);
  const history = await f.store.transaction(db => f.jobs.history(db, f.scope.ownerId, f.scope.jobId, {}));
  assert.equal(history.events.filter(event => event.payload.kind === "message" && event.payload.commandId === target.commandId).length, 1);
  assert.equal(history.events.filter(event => event.payload.kind === "card_closed").length, 1);
});

test("stale decisions are recorded rejections and concurrent answers honor admission order across devices", async t => {
  const f = await fixture(t), other = await enrolled(f.auth, f.scope.ownerId), foreign = await enrolled(f.auth);
  const stale = await f.answer("Wrong version", f.card.cardId, 2);
  assert.deepEqual((await f.store.transaction(db => f.questions.answer(db, stale))).outcome, { kind: "rejected", reason: "Card version changed" });
  const first = await f.answer("  First exact answer\n", f.card.cardId), second = await f.answer("Second answer", f.card.cardId, 1, other.header);
  await assert.rejects(f.store.transaction(db => f.questions.answer(db, second)), refused("operation_busy"));
  assert.equal((await f.store.transaction(db => f.questions.answer(db, first))).outcome.kind, "applied");
  assert.deepEqual((await f.store.transaction(db => f.questions.answer(db, second))).outcome, { kind: "rejected", reason: "Card closed" });
  const checkpoint = parseCodingCheckpoint(await f.readCheckpoint()), slot = checkpoint.pending?.slots[0]; assert.equal(slot?.kind, "settled");
  if (slot?.kind === "settled") assert.equal(contentText(slot.result.content), "  First exact answer\n");
  await assert.rejects(f.answer("Foreign", f.card.cardId, 1, foreign.header), error => error instanceof Error && error.message === "not_found");
});

test("answering while paused closes the question and retains the execution hold", async t => {
  const f = await fixture(t), commands = new JobCommands(), commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "pause" } }));
  await f.store.transaction(db => commands.applyControl(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId }));
  const target = await f.answer("Keep paused", f.card.cardId); await f.store.transaction(db => f.questions.answer(db, target));
  const job = await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId)); assert.equal(job.desired, "paused"); assert.equal(job.execution.kind, "paused");
  await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof }));
  assert.equal((await f.store.transaction(db => f.executions.acquire(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId }))).kind, "parked");
  assert.equal(f.requests(), 1);
});

test("reused native call IDs in a new episode cannot alias an earlier closed question", async t => {
  const f = await fixture(t), answered = await f.answer("First episode answer", f.card.cardId); await f.store.transaction(db => f.questions.answer(db, answered));
  const episodeId = randomUUID();
  const initial = appendCodingOwnerMessage(createCodingCheckpoint({ jobId: f.scope.jobId, episodeId, model: f.checkpoint.model }),
    { commandId: randomUUID(), text: "New episode", timestamp: Date.now() });
  const result = await runCodingPiSegment({ checkpoint: initial, segmentId: randomUUID(), signal: new AbortController().signal }, f.profile);
  await f.store.transaction(async db => {
    await f.jobs.get(db, f.scope.ownerId, f.scope.jobId, true);
    await db.query("INSERT INTO birbcrew_ts.job_episodes(owner_id,job_id,episode_id,predecessor,manifest,checkpoint) VALUES($1,$2,$3,$4,'{}',$5)",
      [f.scope.ownerId, f.scope.jobId, episodeId, f.source.episodeId, JSON.stringify(result.checkpoint)]);
    await db.query("UPDATE birbcrew_ts.coding_jobs SET state=jsonb_set(state,'{activeEpisode}',$2::jsonb) WHERE job_id=$1", [f.scope.jobId, JSON.stringify(episodeId)]);
  });
  const next = await f.store.transaction(db => f.questions.open(db, { ...f.source, episodeId })); assert.ok(next);assert.notEqual(next.cardId, f.card.cardId);
  const old = await f.store.transaction(db => f.questions.open(db, f.source)); assert.ok(old);assert.equal(old.closed, true);
  const stale = await f.answer("Old card must stay closed", f.card.cardId);
  assert.deepEqual((await f.store.transaction(db => f.questions.answer(db, stale))).outcome, { kind: "rejected", reason: "Card closed" });
  assert.equal((await f.store.transaction(db => f.questions.open(db, { ...f.source, episodeId })))?.closed, false);
});

test("restored installations retain question evidence and refuse answer delivery while frozen", async t => {
  const f = await fixture(t), target = await f.answer("Saved answer", f.card.cardId), before = await f.readCheckpoint();
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.store.transaction(db => f.questions.answer(db, target)), { code: "55000" });
  assert.deepEqual(await f.readCheckpoint(), before); assert.equal((await f.store.transaction(db => f.questions.open(db, f.source)))?.closed, false);
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
  assert.equal((await f.store.transaction(db => f.questions.answer(db, target))).outcome.kind, "applied");
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_cards SET native_call_id='wrong' WHERE card_id=$1", [f.card.cardId]), { code: "23514" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_cards SET version=version+1 WHERE card_id=$1", [f.card.cardId]), { code: "23514" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_cards SET episode_id=$2 WHERE card_id=$1", [f.card.cardId, randomUUID()]), { code: "23503" });
});

test("an answer after the recorded deadline closes the question as expired and leaves a visible owner hold", async t => {
  const f = await fixture(t);
  await f.pool.query("UPDATE birbcrew_ts.job_cards SET body=jsonb_set(body,'{expiresAt}',$2::jsonb) WHERE card_id=$1", [f.card.cardId, JSON.stringify("2000-01-01T00:00:00.000Z")]);
  const target = await f.answer("Too late", f.card.cardId);
  assert.deepEqual((await f.store.transaction(db => f.questions.answer(db, target))).outcome, { kind: "rejected", reason: "Card expired" });
  const job = await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId)); assert.equal(job.work, "waiting_owner");
  const checkpoint = parseCodingCheckpoint(await f.readCheckpoint()), slot = checkpoint.pending?.slots[0]; assert.equal(slot?.kind, "settled");
  if (slot?.kind === "settled") assert.equal(slot.result.isError, true);
  assert.equal((await f.store.transaction(db => f.questions.open(db, f.source)))?.closed, true);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "message", text: "Continue with this new instruction" } }));
  await f.store.transaction(db => new JobCommands().applyMessage(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId }));
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.scope.ownerId, f.scope.jobId))).work, "implementing");
});

test("a question ends its tool batch and releases capacity only after later repository proposals are durably cancelled", async t => {
  const answer = "Proceed with another approach";
  const f = await modelFixture(t, (context, ordinal) => {
    if (ordinal === 1) return fauxAssistantMessage([
      fauxToolCall("ask_owner", { question: "Choose?" }, { id: "question" }),
      fauxToolCall("read_file", { path: "must-not-read.txt" }, { id: "later-read" }),
    ], { stopReason: "toolUse" });
    const results = context.messages.filter(message => message.role === "toolResult"); assert.equal(results.length, 2);
    assert.equal(contentText(results[0].content), answer); assert.equal(results[1].isError, true); assert.match(contentText(results[1].content), /yielded for an owner answer/);
    return fauxAssistantMessage("Resumed from the actual answer and cancellation.");
  });
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  const questions = new JobQuestions(), source = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, episodeId: f.input.episodeId, nativeCallId: "question" };
  await assert.rejects(f.store.transaction(db => questions.open(db, source)), refused("operation_busy"));
  await assert.rejects(f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof })), refused("operation_busy"));
  const journal = new JobOperations(), input = parseCodingProposal({ name: "read_file", arguments: { path: "must-not-read.txt" } });
  const cancelled = await f.store.transaction(db => journal.cancelProposal(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation,
    episodeId: f.input.episodeId, nativeCallId: "later-read", kind: "read", input, reason: "owner_question" }));
  assert.deepEqual(cancelled.state, { kind: "cancelled", reason: "owner_question" });
  await f.store.transaction(db => deliverCodingResult(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation,
    operationId: cancelled.operationId, attemptId: cancelled.attemptId }));
  const card = await f.store.transaction(db => questions.open(db, source));
  assert.ok(card);
  await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof }));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "answer", cardId: card.cardId, version: card.version, text: answer } }));
  await f.store.transaction(db => questions.answer(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId }));
  assert.equal((await runCodingPiSegment({ checkpoint: await f.readCheckpoint(), segmentId: randomUUID(), signal: new AbortController().signal }, f.profile)).kind, "complete");
  assert.equal(f.requests(), 2);
});

test("question-yield cancellation cannot be invented for a batch with no preceding question", async t => {
  const f = await modelFixture(t, true), started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  await assert.rejects(f.store.transaction(db => new JobOperations().cancelProposal(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation,
    episodeId: f.input.episodeId, nativeCallId: "native-read", kind: "read", input: parseCodingProposal({ name: "read_file", arguments: { path: "source.txt" } }), reason: "owner_question" })), refused("operation_conflict"));
});

test("owner cards reserve capacity for every full escaped answer before being displayed", async t => {
  const f = await modelFixture(t, () => fauxAssistantMessage(Array.from({ length: 6 }, (_, index) => fauxToolCall("ask_owner", { question: `Question ${index}` }, { id: `q${index}` })), { stopReason: "toolUse" }));
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  await assert.rejects(f.store.transaction(db => new JobQuestions().open(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, episodeId: f.input.episodeId, nativeCallId: "q0" })), refused("operation_busy"));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards")).rows[0].n, 0);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "stop" } }));
  await f.store.transaction(db => new JobCommands().applyControl(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, commandId }));
  assert.equal(parseCodingCheckpoint(await f.readCheckpoint()).pending, null);
});

test("a full answer also survives worst-case JSON escaping", async t => {
  const answer = "\u0001".repeat(65536), f = await fixture(t, answer);
  const target = await f.answer(answer, f.card.cardId); await f.store.transaction(db => f.questions.answer(db, target));
  const checkpoint = parseCodingCheckpoint(await f.readCheckpoint());
  assert.ok(Buffer.byteLength(JSON.stringify(checkpoint)) > 6 * 65536);
  assert.equal((await runCodingPiSegment({ checkpoint, segmentId: randomUUID(), signal: new AbortController().signal }, f.profile)).kind, "complete");
});
