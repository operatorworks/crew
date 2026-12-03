import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { localEpisodeCapture } from "./job-episode-fixtures.ts";
import { JobEpisodeBudget, codingEpisodeAdmissionLimit } from "../../src/service/job-episode-budget.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";

test("real confined coding cycles automatically cross several episodes while owner receipts and visible history remain complete", async t => {
  const f = await controllerFixture(t), captureWorkspace = await localEpisodeCapture(t, f.key.jobId, f.config.installationId);
  const controller = f.controller(f.profile, { ...f.runtime, captureWorkspace });
  await controller.tick(f.key, f.context);
  for (let turn = 1; turn <= 40; turn++) {
    const commandId = randomUUID(), text = `Exact owner turn ${turn}: e\u0301 🪶\n`;
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId, action: { kind: "message", text } }));
    let completed = 0;
    for (let tick = 0; tick < 4; tick++) {
      await controller.tick(f.key, f.context);
      completed = (await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments WHERE purpose->>'kind'='coding' AND state->>'kind'='completed'")).rows[0].n;
      if (completed === turn + 1) break;
    }
    assert.equal(completed, turn + 1);
    assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, commandId))).outcome.kind, "applied");
    assert.ok((await f.store.transaction(db => new JobEpisodeBudget().read(db, f.key))).used <= codingEpisodeAdmissionLimit);
  }
  const { rows } = await f.pool.query("SELECT e.episode_id,e.checkpoint,(SELECT count(*)::int FROM birbcrew_ts.job_model_segments m WHERE m.episode_id=e.episode_id AND m.purpose->>'kind'='coding') AS models FROM birbcrew_ts.job_episodes e");
  assert.ok(rows.length >= 4);
  for (const row of rows) assert.ok(parseCodingCheckpoint(codingJson.read(row.checkpoint)).ownerReceipts.length + row.models <= codingEpisodeAdmissionLimit);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands WHERE receipt->'outcome'->>'kind'='applied'")).rows[0].n, 41);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_events WHERE event->>'provenance'='owner' AND event->'payload'->>'kind'='message'")).rows[0].n, 41);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments WHERE purpose->>'kind'='episode_summary' AND state->>'kind'='summary_completed'")).rows[0].n, rows.length - 1);
  assert.equal(f.requests(), 41 + rows.length - 1);
});

test("a local context refusal rotates older real history once and preserves a maximum-size owner request verbatim", async t => {
  const f = await controllerFixture(t, (_context, ordinal) => fauxAssistantMessage(ordinal === 1 ? "\u0001".repeat(60000) : "Continue with the original request."));
  const captureWorkspace = await localEpisodeCapture(t, f.key.jobId, f.config.installationId);
  const profile = { ...f.profile, model: { ...f.profile.model, contextWindow: 1_000_000 } };
  const controller = f.controller(profile, { ...f.runtime, captureWorkspace });
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 1);
  const commandId = randomUUID(), text = "\u0001".repeat(65536);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId, action: { kind: "message", text } }));
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 1);
  const { rows: [refused] } = await f.pool.query("SELECT state FROM birbcrew_ts.job_model_segments WHERE state->>'kind'='input_rejected'");
  assert.equal(refused.state.providerRequests, 0);
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 2);
  const { rows: [active] } = await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [(await f.job()).activeEpisode]);
  const checkpoint = parseCodingCheckpoint(codingJson.read(active.checkpoint));
  const owner = checkpoint.messages.findLast(message => message.role === "user"); assert.ok(owner); assert.equal(owner.content, text);
  assert.equal(checkpoint.ownerReceipts[0].commandId, commandId);
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 3);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_episodes")).rows[0].n, 2);
});

test("checkpoint byte pressure leaves the next owner message queued until a compact successor can admit its complete text", async t => {
  const f = await controllerFixture(t, (_context, ordinal) => fauxAssistantMessage(ordinal === 1 ? "\u0001".repeat(60000) : "Short response."));
  const captureWorkspace = await localEpisodeCapture(t, f.key.jobId, f.config.installationId);
  const controller = f.controller(f.profile, { ...f.runtime, captureWorkspace });
  await controller.tick(f.key, f.context);
  const text = "\u0001".repeat(65536), commandIds: string[] = [];
  for (let turn = 0; turn < 5; turn++) {
    const commandId = randomUUID(); commandIds.push(commandId);
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId, action: { kind: "message", text } }));
    await controller.tick(f.key, f.context);
  }
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_episodes")).rows[0].n, 2);
  const { rows: [predecessor] } = await f.pool.query("SELECT manifest,checkpoint FROM birbcrew_ts.job_episodes WHERE predecessor IS NULL");
  assert.equal(predecessor.manifest.reason, "checkpoint"); assert.equal(predecessor.manifest.pendingSet.count, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(codingJson.read(predecessor.checkpoint))) < 2 * 1024 * 1024);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments WHERE state->>'kind' IN ('rejected','input_rejected')")).rows[0].n, 0);
  await controller.tick(f.key, f.context);
  for (const commandId of commandIds) assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, commandId))).outcome.kind, "applied");
  const { rows: [active] } = await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [(await f.job()).activeEpisode]);
  const owner = parseCodingCheckpoint(codingJson.read(active.checkpoint)).messages.findLast(message => message.role === "user");
  assert.ok(owner); assert.equal(owner.content, text); assert.equal(f.requests(), 7);
});
