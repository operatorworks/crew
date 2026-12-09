import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { contentText, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { JobOperations, OperationRefused, type JobOperation } from "../../src/service/job-operations.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { appendCodingOwnerMessage, parseCodingCheckpoint, readyCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { parseCodingProposal } from "../../src/service/job-tool-catalog.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { releaseSqlFixture } from "./job-execution-fixtures.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;

test("owner steering cancels an undispatched native batch, commits real failure results atomically, and reaches a fresh worker verbatim", async t => {
  const text = " 🪶".repeat(13107) + "\n"; assert.equal(Buffer.byteLength(text), 65536);
  const f = await modelFixture(t, (context, ordinal) => {
    if (ordinal === 1) return fauxAssistantMessage([
      fauxToolCall("read_file", { path: "source.txt" }, { id: "native-read" }),
      fauxToolCall("run_command", { command: "printf must-not-run", purpose: "test" }, { id: "native-command" }),
    ], { stopReason: "toolUse" });
    const results = context.messages.filter(message => message.role === "toolResult");
    assert.deepEqual(results.map(result => result.toolCallId), ["native-read", "native-command"]);
    assert.ok(results.every(result => result.isError && contentText(result.content) === "Cancelled before dispatch by owner steering."));
    const owner = context.messages.findLast(message => message.role === "user"); assert.ok(owner); assert.equal(contentText(owner.content), text);
    assert.ok(context.messages.indexOf(owner) > context.messages.indexOf(results[1]));
    return fauxAssistantMessage("Stored cancellations and exact owner steering received.");
  });
  const started = await f.start(); await f.store.transaction(db => f.models.complete(db, started.completion));
  const commandId = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "message", text } }));
  const checkpoint = parseCodingCheckpoint(await f.readCheckpoint()); assert.ok(checkpoint.pending);
  const journal = new JobOperations(), targets: Array<Pick<JobOperation, "ownerId" | "jobId" | "generation" | "operationId" | "attemptId">> = [];
  for (const call of checkpoint.pending.proposal.content.filter(part => part.type === "toolCall")) {
    const input = parseCodingProposal({ name: call.name, arguments: call.arguments }); assert.notEqual(input.kind, "ask_owner");
    const proposal = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, episodeId: f.input.episodeId,
      nativeCallId: call.id, kind: input.kind, input };
    await assert.rejects(f.store.transaction(db => journal.reserve(db, proposal)), refused("operation_busy"));
    const saved = await f.store.transaction(db => journal.cancelProposal(db, { ...proposal, reason: "owner_steering" }));
    assert.deepEqual(saved.state, { kind: "cancelled", reason: "owner_steering" });
    assert.deepEqual(await f.store.transaction(db => journal.cancelProposal(db, { ...proposal, reason: "owner_control" })), saved, "The original cancellation is immutable");
    const target = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, operationId: saved.operationId, attemptId: saved.attemptId };
    assert.equal((await f.store.transaction(db => journal.claimStart(db, target))).kind, "settled", "A cancellation can never authorize dispatch");
    targets.push(target);
  }
  await assert.rejects(f.store.transaction(async db => { await deliverCodingResult(db, targets[0]); throw new Error("Delivery rolled back"); }), /rolled back/);
  assert.deepEqual(await f.readCheckpoint(), checkpoint);
  assert.equal((await f.store.transaction(db => journal.get(db, { ownerId: f.scope.ownerId, operationId: targets[0].operationId }))).delivered, false);
  for (const target of targets) {
    const next = await f.store.transaction(db => deliverCodingResult(db, target));
    assert.deepEqual(await f.store.transaction(db => deliverCodingResult(db, target)), next, "Cancellation replay retains its first native timestamp");
  }
  const ready = readyCodingCheckpoint(await f.readCheckpoint());
  await f.pool.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [f.input.episodeId, JSON.stringify(ready)]);
  assert.deepEqual(await f.store.transaction(db => deliverCodingResult(db, targets[0])), ready, "Replay also works after the native batch was flushed");
  const steered = appendCodingOwnerMessage(ready, { commandId, text, timestamp: Date.now() });
  const result = await runCodingPiSegment({ checkpoint: steered, segmentId: randomUUID(), signal: new AbortController().signal }, f.profile);
  assert.equal(result.kind, "complete"); assert.equal(f.requests(), 2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE state->>'kind'='cancelled' AND delivered_at IS NOT NULL")).rows[0].n, 2);
});

test("cancellation-only admission refuses invented or changed native proposals and stale generations", async t => {
  const f = await modelFixture(t, true), started = await f.start(), journal = new JobOperations();
  await f.store.transaction(db => f.models.complete(db, started.completion));
  const proposal = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, episodeId: f.input.episodeId,
    nativeCallId: "native-read", kind: "read", input: parseCodingProposal({ name: "read_file", arguments: { path: "source.txt" } }), reason: "owner_control" };
  for (const change of [{ nativeCallId: "invented" }, { input: { ...proposal.input, path: "changed.txt" } }, { kind: "write" }, { generation: f.scope.generation + 1 }]) {
    await assert.rejects(f.store.transaction(db => journal.cancelProposal(db, { ...proposal, ...change })),
      refused("generation" in change ? "stale_generation" : "operation_conflict"));
  }
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1", [randomUUID()]);
  await assert.rejects(f.store.transaction(db => journal.cancelProposal(db, proposal)), { code: "55000" });
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations")).rows[0].n, 0);
  const saved = await f.store.transaction(db => journal.cancelProposal(db, proposal));
  await f.store.transaction(db => deliverCodingResult(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, operationId: saved.operationId, attemptId: saved.attemptId }));
  const delivered = await f.store.transaction(db => journal.get(db, { ownerId: f.scope.ownerId, operationId: saved.operationId }));
  await f.store.transaction(db => releaseSqlFixture(db, f.executions, { ...f.scope, termination: f.proof }));
  await f.store.transaction(db => f.executions.acquire(db, { ownerId: f.scope.ownerId, jobId: f.scope.jobId }));
  await assert.rejects(f.store.transaction(db => journal.cancelProposal(db, proposal)), refused("stale_generation"));
  assert.deepEqual(await f.store.transaction(db => journal.cancelProposal(db, { ...proposal, generation: f.scope.generation + 1 })), delivered);
});

test("a committed dispatch is reconciled rather than fabricated as a never-started cancellation", async t => {
  const f = await modelFixture(t, true), started = await f.start(), journal = new JobOperations();
  await f.store.transaction(db => f.models.complete(db, started.completion));
  const proposal = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, episodeId: f.input.episodeId,
    nativeCallId: "native-read", kind: "read", input: parseCodingProposal({ name: "read_file", arguments: { path: "source.txt" } }) };
  const saved = await f.store.transaction(db => journal.reserve(db, proposal));
  const target = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, operationId: saved.operationId, attemptId: saved.attemptId };
  await f.store.transaction(db => journal.claimStart(db, target));
  const cancellation = await f.store.transaction(db => journal.cancelProposal(db, { ...proposal, reason: "owner_control" }));
  assert.equal(cancellation.state.kind, "dispatched"); assert.equal(cancellation.attemptId, saved.attemptId);
  await assert.rejects(f.store.transaction(db => deliverCodingResult(db, target)), refused("recovery_required"));
  assert.equal((await f.store.transaction(db => journal.claimStart(db, target))).kind, "reconcile");
});

test("steering cancels an existing reserved proposal and preserves its original logical attempt", async t => {
  const f = await modelFixture(t, true), started = await f.start(), journal = new JobOperations();
  await f.store.transaction(db => f.models.complete(db, started.completion));
  const proposal = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, episodeId: f.input.episodeId,
    nativeCallId: "native-read", kind: "read", input: parseCodingProposal({ name: "read_file", arguments: { path: "source.txt" } }) };
  const saved = await f.store.transaction(db => journal.reserve(db, proposal));
  const target = { ownerId: f.scope.ownerId, jobId: f.scope.jobId, generation: f.scope.generation, operationId: saved.operationId, attemptId: saved.attemptId };
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: randomUUID(), action: { kind: "message", text: "Change approach" } }));
  await assert.rejects(f.store.transaction(db => journal.claimStart(db, target)), refused("operation_busy"));
  const cancelled = await f.store.transaction(db => journal.cancelProposal(db, { ...proposal, reason: "owner_steering" }));
  assert.equal(cancelled.operationId, saved.operationId); assert.equal(cancelled.attemptId, saved.attemptId); assert.equal(cancelled.state.kind, "cancelled");
  const next = await f.store.transaction(db => deliverCodingResult(db, target)); assert.ok(next.pending);
  assert.equal(next.pending.slots[0].kind, "settled"); assert.equal((await f.store.transaction(db => journal.claimStart(db, target))).kind, "settled");
});
