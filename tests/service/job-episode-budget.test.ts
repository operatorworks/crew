import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { modelFixture } from "./job-model-fixtures.ts";
import { JobEpisodeBudget } from "../../src/service/job-episode-budget.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobQuestions } from "../../src/service/job-questions.ts";
import { maximumCodingOwnerAnswers, planCodingSettlement } from "../../src/service/pi-coding-capacity.ts";
import { CodingCapacityError } from "../../src/service/pi-coding-state.ts";
import { codingJson } from "../../src/service/coding-json.ts";

test("episode admission counts consumed owner receipts rather than already-visible queued messages and leaves complete answer headroom", async t => {
  const f = await modelFixture(t), budgets = new JobEpisodeBudget(), commands = new JobCommands(), key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId };
  const read = () => f.store.transaction(db => budgets.read(db, key));
  assert.deepEqual(await read(), { episodeId: f.input.episodeId, ownerAdmissions: 1, modelAdmissions: 0, answerAdmissions: 0, used: 1, ownerFits: true, modelFits: true });
  for (let i = 0; i < 30; i++) {
    const commandId = randomUUID();
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, { commandId, action: { kind: "message", text: `Actual owner message ${i}` } }));
    await f.store.transaction(db => budgets.admitOwner(db, key));
    await f.store.transaction(db => commands.applyMessage(db, { ...key, commandId }));
  }
  const before = await read(); assert.equal(before.used, 31); assert.equal(before.ownerFits, false); assert.equal(before.modelFits, false);
  await assert.rejects(f.store.transaction(db => f.models.reserve(db, f.input)), CodingCapacityError);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n, 0);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, { commandId, action: { kind: "message", text: "Still durably queued" } }));
  assert.deepEqual(await read(), before);
  await assert.rejects(f.store.transaction(db => budgets.admitOwner(db, key)), CodingCapacityError);
  await assert.rejects(f.store.transaction(db => budgets.admitModel(db, key)), CodingCapacityError);
  await assert.rejects(f.store.transaction(db => commands.applyMessage(db, { ...key, commandId })), CodingCapacityError);
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, key.ownerId, key.jobId, commandId))).outcome.kind, "admitted");
  assert.equal(f.requests(), 0);
});

test("summary requests do not consume coding-turn allowance and the answer bound follows the actual checkpoint limit", async t => {
  const f = await modelFixture(t), budgets = new JobEpisodeBudget(), sourceId = randomUUID();
  const { rows: [row] } = await f.pool.query("SELECT manifest FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [f.input.episodeId]);
  await f.pool.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)", [f.scope.ownerId,f.scope.jobId,sourceId,
    codingJson.stringify({ kind: "episode_summary_source", version: 1, checkpoint: f.checkpoint, manifest: codingJson.read(row.manifest) })]);
  const summary = await f.store.transaction(db => f.models.reserveSummary(db, { ...f.input, sourceId }));
  await f.store.transaction(db => f.models.claimStart(db, { ...f.scope, segmentId: summary.segmentId }));
  const budget = await f.store.transaction(db => budgets.read(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId }));
  assert.equal(budget.used, 1); assert.equal(budget.modelAdmissions, 0); assert.equal(f.requests(), 0);
  for (const size of [maximumCodingOwnerAnswers, maximumCodingOwnerAnswers + 1]) await t.test(`${size} complete answer slots`, async t => {
    const tools = await modelFixture(t, () => fauxAssistantMessage(Array.from({ length: size }, (_, i) =>
      fauxToolCall("ask_owner", { question: `Question ${i}` }, { id: `question-${i}` })), { stopReason: "toolUse" }));
    const result = await tools.start();
    assert.equal(planCodingSettlement(result.completion.checkpoint).kind, size === maximumCodingOwnerAnswers ? "admit" : "cancel");
    assert.equal(tools.requests(), 1);
  });
});

test("real model starts and offered answer reservations count once, including across duplicate delivery and control commands", async t => {
  const f = await modelFixture(t, () => fauxAssistantMessage([fauxToolCall("ask_owner", { question: "First?" }, { id: "first" }),
    fauxToolCall("ask_owner", { question: "Second?" }, { id: "second" })], { stopReason: "toolUse" }));
  const budgets = new JobEpisodeBudget(), questions = new JobQuestions(), key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId };
  const read = () => f.store.transaction(db => budgets.read(db, key));
  await f.store.transaction(db => budgets.admitModel(db, key));
  const started = await f.start(); assert.equal((await read()).used, 2);
  await f.store.transaction(db => f.models.complete(db, started.completion));
  assert.equal((await read()).used, 2); assert.equal(planCodingSettlement(started.completion.checkpoint).kind, "admit");
  const first = await f.store.transaction(db => questions.open(db, { ...key, episodeId: f.input.episodeId, nativeCallId: "first" }));
  assert.ok(first);
  await f.store.transaction(db => questions.open(db, { ...key, episodeId: f.input.episodeId, nativeCallId: "first" }));
  await f.store.transaction(db => questions.open(db, { ...key, episodeId: f.input.episodeId, nativeCallId: "second" }));
  assert.equal((await read()).used, 4); assert.equal((await read()).answerAdmissions, 2);
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, { commandId,
    action: { kind: "answer", cardId: first.cardId, version: first.version, text: "Exact owner answer" } }));
  await f.store.transaction(db => questions.answer(db, { ...key, commandId }));
  await f.store.transaction(db => questions.answer(db, { ...key, commandId }));
  assert.equal((await read()).used, 4);
  for (const kind of ["pause", "resume"] as const) {
    const commandId = randomUUID();
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, { commandId, action: { kind } }));
    await f.store.transaction(db => new JobCommands().applyControl(db, { ...key, commandId }));
  }
  assert.equal((await read()).used, 4); assert.equal(f.requests(), 1); assert.equal(maximumCodingOwnerAnswers, 5);
});
