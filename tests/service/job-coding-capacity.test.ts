import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { planCodingSettlement, codingCapacityCancellation } from "../../src/service/pi-coding-capacity.ts";
import { appendCodingOwnerMessage, createCodingCheckpoint, parseCodingCheckpoint, settleCodingTool } from "../../src/service/pi-coding-state.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { JobObservation } from "../../src/service/job-observation.ts";
import { JobQuestions } from "../../src/service/job-questions.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { codingToolRequest } from "../../src/service/job-tools.ts";

function proposal(kind: "read_file" | "ask_owner", count: number, messages = 1) {
  const model = fauxProvider().getModel();
  const initial = appendCodingOwnerMessage(createCodingCheckpoint({ jobId: randomUUID(), episodeId: randomUUID(), model: { api: model.api, provider: model.provider, id: model.id } }),
    { commandId: randomUUID(), text: "Preserve the complete batch.", timestamp: 1 });
  const assistant = { ...fauxAssistantMessage(Array.from({ length: count }, (_, i) => fauxToolCall(kind,
    kind === "ask_owner" ? { question: `Question ${i}?` } : { path: `source-${i}.txt` }, { id: `call-${i}` })), { stopReason: "toolUse" }),
    api: model.api, provider: model.provider, model: model.id, thinkingLevel: "off" };
  return parseCodingCheckpoint({ ...initial, messages: Array.from({ length: messages }, () => initial.messages[0]),
    pending: { proposal: assistant, slots: Array.from({ length: count }, (_, i) => ({ kind: "proposed", nativeCallId: `call-${i}`, toolName: kind })) } });
}

test("settlement reserves every full owner answer and both checkpoint forms without shrinking valid proposals", () => {
  assert.equal(planCodingSettlement(proposal("read_file", 24)).kind, "admit");
  assert.equal(planCodingSettlement(proposal("ask_owner", 2)).kind, "admit");
  const questions = proposal("ask_owner", 24);
  assert.equal(planCodingSettlement(questions).kind, "cancel");
  const partial = settleCodingTool(questions, { role: "toolResult", toolCallId: "call-0", toolName: "ask_owner", timestamp: 1,
    isError: true, content: [{ type: "text", text: codingCapacityCancellation }] });
  assert.equal(planCodingSettlement(partial).kind, "cancel", "Partial delivery cannot change the batch's capacity decision");
  assert.equal(planCodingSettlement(proposal("read_file", 24, 231)).kind, "admit");
  assert.equal(planCodingSettlement(proposal("read_file", 24, 232)).kind, "reject");
  const twoQuestions = proposal("ask_owner", 2);
  const filled = (count: number) => parseCodingCheckpoint({ ...twoQuestions, messages: Array.from({ length: count }, () => ({ role: "user", content: "x".repeat(60000), timestamp: 1 })) });
  assert.equal(planCodingSettlement(filled(21)).kind, "admit");
  assert.equal(planCodingSettlement(filled(22)).kind, "cancel", "Worst-case escaped answers must fit before either card opens");
  const original = proposal("read_file", 1), pending = original.pending; assert.ok(pending);
  const text = "\n".repeat(256 * 1024), assistant = { ...pending.proposal,
    content: [fauxToolCall("write_file", { path: "large.txt", text, expectedDigest: null }, { id: "large-call" })] };
  const large = parseCodingCheckpoint({ ...original, pending: { proposal: assistant, slots: [{ kind: "proposed", nativeCallId: "large-call", toolName: "write_file" }] } });
  assert.equal(planCodingSettlement(large).kind, "admit");
  assert.equal(large.pending?.proposal.content[0].type === "toolCall" && large.pending.proposal.content[0].arguments.text, text);
});

test("an unclosable proposal is a known metered failure, retains its old checkpoint and never automatically repeats the request", async t => {
  const f = await controllerFixture(t, (_context, ordinal) => ordinal === 1 ? fauxAssistantMessage(Array.from({ length: 24 }, (_, i) =>
    fauxToolCall("read_file", { path: `source-${i}.txt` }, { id: `oversized-history-${i}` })), { stopReason: "toolUse" }) : fauxAssistantMessage("A smaller follow-up completed."));
  const initial = parseCodingCheckpoint(await f.readCheckpoint());
  // Synthetic private prefix only for a capacity boundary. This is one actual
  // confined model request, not the WP8 long-chat acceptance journey.
  const checkpoint = parseCodingCheckpoint({ ...initial, messages: Array.from({ length: 253 }, () => initial.messages[0]) });
  await f.pool.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [initial.episodeId,JSON.stringify(checkpoint)]);
  const controller = f.controller();
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting");
  assert.equal(f.requests(), 1); assert.deepEqual(await f.readCheckpoint(), checkpoint);
  const { rows: [segment] } = await f.pool.query("SELECT state FROM birbcrew_ts.job_model_segments");
  assert.equal(segment.state.kind, "rejected"); assert.equal(segment.state.reason, "checkpoint_capacity");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n, 0);
  assert.equal((await f.job()).work, "blocked"); assert.equal((await f.job()).execution.kind, "idle");
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
  await assert.rejects(f.auth.within(f.actor.header, db => new JobObservation().artifact(db, { ...f.key, artifactId: segment.state.artifactId })), { code: "not_found" });
  for (let i = 0; i < 3; i++) assert.equal((await controller.tick(f.key, f.context)).kind, "waiting");
  assert.equal(f.requests(), 1);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId,
    { commandId: randomUUID(), action: { kind: "message", text: "Please use a smaller batch." } }));
  assert.equal((await controller.tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 2);
  await f.admit("stop"); assert.equal((await controller.tick(f.key, f.context)).kind, "terminal"); assert.equal(f.requests(), 2);
});

test("an unfit mixed batch cancels before any effect or card and preserves every original proposal", async t => {
  for (const repositoryCall of [false, true]) await t.test(repositoryCall ? "repository proposal first" : "questions only", async t => {
    const count = repositoryCall ? 23 : 24;
    const f = await controllerFixture(t, (_context, ordinal) => ordinal === 1 ? fauxAssistantMessage([
      ...(repositoryCall ? [fauxToolCall("read_file", { path: "source.txt" }, { id: "never-read" })] : []),
      ...Array.from({ length: count }, (_, i) => fauxToolCall("ask_owner", { question: `Question ${i}?` }, { id: `question-${i}` })),
    ], { stopReason: "toolUse" }) : fauxAssistantMessage("I will use a smaller batch."));
    const controller = f.controller();
    assert.equal((await controller.tick(f.key, f.context)).kind, "ready"); assert.equal(f.requests(), 1);
    const checkpoint = parseCodingCheckpoint(await f.readCheckpoint()), pending = checkpoint.pending; assert.ok(pending);
    assert.equal(pending.proposal.content.length, 24); assert.equal(pending.slots.length, 24);
    assert.equal(pending.slots.every(slot => slot.kind === "settled" && slot.result.isError && slot.result.content[0].text === codingCapacityCancellation), true);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards")).rows[0].n, 0);
    const { rows } = await f.pool.query("SELECT state FROM birbcrew_ts.job_operations");
    assert.equal(rows.length, repositoryCall ? 1 : 0);
    if (repositoryCall) assert.deepEqual(rows[0].state, { kind: "cancelled", reason: "capacity_limit" });
    await f.store.transaction(db => new JobQuestions().cancelUnfitBatch(db, f.key));
    const history = await f.store.transaction(db => f.jobs.history(db, f.key.ownerId, f.key.jobId, {}));
    assert.equal(history.events.filter(event => event.payload.kind === "message" && event.payload.messageId.startsWith("batch-capacity:")).length, 1);
    assert.equal((await controller.tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 2);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands")).rows[0].n, 1, "Host cancellation cannot invent an owner answer");
    await f.admit("stop"); assert.equal((await controller.tick(f.key, f.context)).kind, "terminal");
  });
});

test("a lost known-capacity commit reuses the actual saved model reply and termination proof", async t => {
  const f = await controllerFixture(t, () => fauxAssistantMessage(Array.from({ length: 24 }, (_, i) =>
    fauxToolCall("read_file", { path: `source-${i}.txt` }, { id: `call-${i}` })), { stopReason: "toolUse" }));
  const initial = parseCodingCheckpoint(await f.readCheckpoint());
  const checkpoint = parseCodingCheckpoint({ ...initial, messages: Array.from({ length: 253 }, () => initial.messages[0]) });
  await f.pool.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [initial.episodeId,JSON.stringify(checkpoint)]);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT lose_known_capacity CHECK(state->>'kind'<>'rejected')");
  await assert.rejects(f.controller().tick(f.key, f.context), { code: "23514" }); assert.equal(f.requests(), 1);
  const { rows: [row] } = await f.pool.query("SELECT segment_id,state FROM birbcrew_ts.job_model_segments");
  assert.equal(row.state.kind, "started");
  const receipt = JSON.parse(await readFile(join(f.config.directory,f.key.jobId,`${row.segment_id}.json`), "utf8"));
  assert.equal(receipt.phase.kind, "settled"); assert.equal(receipt.phase.outcome.kind, "result");
  await f.pool.query("ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT lose_known_capacity");
  assert.equal((await f.controller().tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 1);
  const { rows: [settled] } = await f.pool.query("SELECT state FROM birbcrew_ts.job_model_segments");
  assert.equal(settled.state.kind, "rejected"); assert.deepEqual(settled.state.termination, receipt.phase.termination);
  assert.deepEqual(await f.readCheckpoint(), checkpoint);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_artifacts WHERE body->>'kind'='model_capacity_evidence'")).rows[0].n, 1);
  await f.admit("stop"); assert.equal((await f.controller().tick(f.key, f.context)).kind, "terminal"); assert.equal(f.requests(), 1);
});

test("Stop closes an unfit batch after a lost cancellation without starting an effect or repeating inference", async t => {
  const f = await controllerFixture(t, () => fauxAssistantMessage([fauxToolCall("read_file", { path: "source.txt" }, { id: "never-read" }),
    ...Array.from({ length: 23 }, (_, i) => fauxToolCall("ask_owner", { question: `Question ${i}?` }, { id: `q-${i}` })),
  ], { stopReason: "toolUse" }));
  await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT lose_capacity_cancellation CHECK(state->>'kind'<>'cancelled')");
  await assert.rejects(f.controller().tick(f.key, f.context), { code: "23514" }); assert.equal(f.requests(), 1);
  assert.equal(parseCodingCheckpoint(await f.readCheckpoint()).pending?.slots.every(slot => slot.kind === "proposed"), true);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT lose_capacity_cancellation");
  await f.admit("stop"); assert.equal((await f.controller().tick(f.key, f.context)).kind, "terminal");
  assert.equal(f.requests(), 1); assert.equal((await f.job()).execution.kind, "stopped");
  assert.equal(parseCodingCheckpoint(await f.readCheckpoint()).pending, null);
  const { rows: [operation] } = await f.pool.query("SELECT state FROM birbcrew_ts.job_operations");
  assert.deepEqual(operation.state, { kind: "cancelled", reason: "owner_control" });
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards")).rows[0].n, 0);
});

test("a question-capacity no-op preserves unresolved repository work without requiring its settlement", async t => {
  const f = await controllerFixture(t, true), started = await f.start();
  await f.store.transaction(db => f.models.complete(db, started.completion));
  const checkpoint = await f.readCheckpoint(), journal = new JobOperations();
  const scope = { ownerId: f.key.ownerId, jobId: f.key.jobId, generation: f.scope.generation };
  const operation = await f.store.transaction(db => journal.reserve(db, { ...scope, episodeId: f.input.episodeId, nativeCallId: "native-read",
    kind: "read", input: codingToolRequest.parse({ kind: "read", path: "source.txt" }) }));
  const target = { ...scope, operationId: operation.operationId, attemptId: operation.attemptId };
  await f.store.transaction(db => journal.claimStart(db, target));
  await f.store.transaction(db => journal.markUncertain(db, { ...target, reason: "lost_reply" }));
  await f.store.transaction(db => new JobQuestions().cancelUnfitBatch(db, f.key));
  assert.deepEqual(await f.readCheckpoint(), checkpoint);
  const saved = await f.store.transaction(db => journal.get(db, { ownerId: f.key.ownerId, operationId: operation.operationId }));
  assert.equal(saved.state.kind, "uncertain"); assert.equal(saved.delivered, false); assert.equal(f.requests(), 1);
});
