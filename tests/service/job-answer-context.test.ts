import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { contentText, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { localEpisodeCapture } from "./job-episode-fixtures.ts";
import { JobEpisodes } from "../../src/service/job-episodes.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { codingSummarySource } from "../../src/service/job-episode-summary-source.ts";
import { episodeEffectSourceFacts } from "../../src/service/job-episode-state.ts";

test("full-answer context capacity cancels the whole mixed batch before an effect or card, then permits one complete answer", async t => {
  const f = await controllerFixture(t, (_context, ordinal) => ordinal < 3 ? fauxAssistantMessage([
    ...(ordinal === 1 ? [fauxToolCall("read_file", { path: "never-dispatched.txt" }, { id: "context-read" })] : []),
    fauxToolCall("ask_owner", { question: "What should happen?" }, { id: `context-question-${ordinal}` }),
    ...(ordinal === 1 ? [fauxToolCall("ask_owner", { question: "And then?" }, { id: "context-question-extra" })] : []),
  ], { stopReason: "toolUse" }) : fauxAssistantMessage("The complete owner answer was received."));
  const profile = { ...f.profile, model: { ...f.profile.model, contextWindow: 1_000_000 } }, controller = f.controller(profile);
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards")).rows[0].n, 0);
  assert.deepEqual((await f.pool.query("SELECT state FROM birbcrew_ts.job_operations")).rows.map(row => row.state), [{ kind: "cancelled", reason: "capacity_limit" }]);
  const cancelled = parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
  assert.ok(cancelled.pending?.slots.every(slot => slot.kind === "settled" && slot.result.isError));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 2);
  const { rows: [row] } = await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL"); assert.ok(row);
  const commandId = randomUUID(), text = "\u0001".repeat(65536);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId,
    action: { kind: "answer", cardId: row.body.cardId, version: row.body.version, text } }));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 3);
  const checkpoint = parseCodingCheckpoint(codingJson.read(await f.readCheckpoint()));
  assert.ok(checkpoint.messages.some(message => message.role === "toolResult" && message.toolName === "ask_owner" && message.content[0].text === text && !message.isError));
});

test("an impossible fresh answer reservation blocks once with real observed usage and remains steerable without summary loops", async t => {
  const f = await controllerFixture(t, (_context, ordinal) => ordinal === 1 ? fauxAssistantMessage([
    fauxToolCall("ask_owner", { question: "Cannot reserve a full answer" }, { id: "unfit-question" }),
  ], { stopReason: "toolUse" }) : fauxAssistantMessage("Continue without a question."));
  const profile = { ...f.profile, instructions: "x".repeat(140000), model: { ...f.profile.model, contextWindow: 1_000_000 } };
  const controller = f.controller(profile); await controller.tick(f.key, f.context);
  const { rows: [row] } = await f.pool.query("SELECT state FROM birbcrew_ts.job_model_segments");
  assert.equal(row.state.kind, "rejected"); assert.equal(row.state.reason, "answer_context_capacity"); assert.ok(row.state.usage);
  assert.equal((await f.job()).work, "blocked");
  for (let i = 0; i < 3; i++) await controller.tick(f.key, f.context);
  assert.equal(f.requests(), 1); assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_episodes")).rows[0].n, 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards")).rows[0].n, 0);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text: "Continue without asking a question." } }));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 2);
  await f.admit("stop"); assert.equal((await controller.tick(f.key, f.context)).kind, "terminal");
});

test("a full real answer carries its original question and receipt across rollover and remains authoritative in the next source", async t => {
  const text = "\u0001".repeat(65536), question = "Q e\u0301 🪶 " + "\u0001".repeat(4000);
  const f = await controllerFixture(t, (context, ordinal) => {
    if (ordinal === 1) return fauxAssistantMessage("\u0001".repeat(60000));
    if (ordinal === 2) return fauxAssistantMessage([fauxToolCall("ask_owner", { question }, { id: "carried-question" })], { stopReason: "toolUse" });
    if (!getCurrentTools(context.messages).length) return fauxAssistantMessage("Earlier history and the real answered question remain recorded.");
    const owner = context.messages.findLast(message => message.role === "user"); assert.ok(owner); assert.equal(contentText(owner.content), text);
    return fauxAssistantMessage("Continue from the full original answer.");
  });
  const captureWorkspace = await localEpisodeCapture(t, f.key.jobId, f.config.installationId), episodes = new JobEpisodes();
  const profile = { ...f.profile, model: { ...f.profile.model, contextWindow: 1_000_000 } }, controller = f.controller(profile, { ...f.runtime, captureWorkspace });
  await controller.tick(f.key, f.context);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text: "Ask for the missing detail." } }));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 2);
  const { rows: [card] } = await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL"); assert.ok(card);
  const commandId = randomUUID(); await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId,
    { commandId, action: { kind: "answer", cardId: card.body.cardId, version: card.body.version, text } }));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 2, "The old context is refused locally before a provider request");
  const receipt = await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, commandId));
  const ownerEvents = (await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_events WHERE event->>'provenance'='owner'")).rows[0].n;
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 3);
  const successor = (await f.job()).activeEpisode;
  const { rows: [active] } = await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [successor]);
  const checkpoint = parseCodingCheckpoint(codingJson.read(active.checkpoint));
  assert.equal(checkpoint.ownerReceipts[0].commandId, commandId);
  const reference = checkpoint.messages[0]; assert.ok(reference.role === "custom" && reference.customType === "crew.episode-summary.v1");
  assert.equal(reference.details.report.continuationQuestion, question);
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 4);
  await f.store.transaction(db => episodes.request(db, { ...f.key, reason: "admission" }));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 5);
  const { rows: [old] } = await f.pool.query("SELECT rollover FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [successor]);
  const { rows: [artifact] } = await f.pool.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1", [old.rollover.sourceId]);
  const source = codingSummarySource.parse(codingJson.read(artifact.body)); assert.equal(source.version, 3);
  if (source.version !== 3) throw new Error("Missing full source facts");
  const owners = episodeEffectSourceFacts.parse(source.facts).owners; assert.equal(owners.length, 1);
  assert.equal(owners[0].commandId, commandId); assert.equal(owners[0].text, text); assert.equal(owners[0].question, question);
  assert.equal(owners[0].cardId, card.body.cardId);
  assert.deepEqual(await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, commandId)), receipt);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_events WHERE event->>'provenance'='owner'")).rows[0].n, ownerEvents);
});
