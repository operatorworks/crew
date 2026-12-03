import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { JobEpisodes } from "../../src/service/job-episodes.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";
import { captureWorkspaceSnapshot } from "../../src/service/job-workspace-snapshot.ts";
import { episodeManifest, episodeSourceFacts } from "../../src/service/job-episode-state.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { OperationRefused } from "../../src/service/job-operations.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { codingSummarySource } from "../../src/service/job-episode-summary-source.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";

const refused = (code: OperationRefused["code"]) => (error: unknown) => error instanceof OperationRefused && error.code === code;
async function fixture(t: TestContext, queued: boolean | null = true) {
  const f = await controllerFixture(t), episodes = new JobEpisodes();
  await f.store.transaction(db => episodes.pinProfile(db, f.key, f.profile));
  await f.controller().tick(f.key, f.context); assert.equal(f.requests(), 1);
  const predecessorId = f.input.episodeId, commandId = randomUUID();
  if (queued !== null) await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "message", text: "A queued follow-up 🪶" } }));
  if (queued === false) await f.store.transaction(db => new JobCommands().applyMessage(db, { ...f.key, commandId }));
  const before = await f.readCheckpoint();
  const pending = await f.store.transaction(db => episodes.request(db, { ...f.key, reason: "admission" })); assert.equal(pending.kind, "source_pending");
  const claim = await f.store.transaction(db => f.executions.acquire(db, f.key)); assert.equal(claim.kind, "acquired");
  if (claim.kind !== "acquired") throw new Error("Missing source execution");
  const scope = { ...f.key, generation: claim.execution.generation, workerId: claim.execution.workerId };
  const assigned = await f.store.transaction(db => episodes.assignCapture(db, scope));
  if (assigned.kind !== "source_pending" || assigned.capture.kind !== "scoped") throw new Error("Missing capture identity");
  const root = await mkdtemp(join(tmpdir(), "crew-episode-tree-")); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "workspace"), { mode: 0o700 }); await mkdir(join(root, "private"), { mode: 0o700 });
  await writeFile(join(root, "workspace", "exact.txt"), "\u0000e\u0301 🪶\r\n", { mode: 0o600 });
  const lease = { jobId: f.scope.jobId, root, projectId: 1000000, phase: "ready", policyDigest: "a".repeat(64), poolUuid: randomUUID(),
    device: String((await stat(root)).dev), bytes: 1048576, inodes: 1000 };
  // Actual local content traversal with controlled runtime metadata. The
  // privileged CI and current-host KVM gates qualify the runtime boundary.
  const observation = { ...await captureWorkspaceSnapshot({ request: { jobId: f.scope.jobId, generation: scope.generation, captureId: assigned.capture.captureId },
    lease, directory: join(root, "private"), installationId: f.config.installationId }), runtimePolicyDigest: "b".repeat(64) };
  const capture = () => f.store.transaction(db => episodes.capture(db, { ...scope, observation, installationId: f.config.installationId }));
  const workerConfig = { ...f.config, directory: join(f.config.directory, f.scope.jobId), jobId: f.scope.jobId };
  const summarize = async () => {
    const source = await f.store.transaction(db => episodes.state(db, f.key)); if (source.kind !== "source_captured") throw new Error("Missing sealed source");
    return withJobModelWorker(workerConfig, f.store, async worker => {
      const result = await worker.summarize({ ...scope, episodeId: predecessorId, sourceId: source.sourceId }, { profile: f.profile, signal: f.context.signal });
      await worker.release(scope, f.runtime); return result;
    });
  };
  return { ...f, episodes, predecessorId, before, commandId, pending, assigned, scope, observation, capture, summarize,
    activate: () => f.store.transaction(db => episodes.activate(db, { ...f.key, episodeId: predecessorId })) };
}

test("a full continuation source records exact consumed membership, queued identities, true context and actual workspace content", async t => {
  const f = await fixture(t), captured = await f.capture(); assert.equal(captured.kind, "source_captured");
  if (captured.kind !== "source_captured") throw new Error("Missing full source");
  assert.deepEqual(await f.capture(), captured);
  const { rows: [row] } = await f.pool.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1", [captured.sourceId]);
  const body = zSource(codingJson.read(row.body)), manifest = episodeManifest.parse(body.manifest), facts = episodeSourceFacts.parse(body.facts);
  assert.deepEqual(body.checkpoint, f.before); assert.equal(canonicalDigest(body), captured.sourceDigest);
  assert.equal(manifest.ownerSet.count, 1); assert.equal(manifest.pendingSet.count, 1); assert.equal(manifest.pendingSet.digest, canonicalDigest(facts.pending));
  assert.equal(facts.pending[0].commandId, f.commandId); assert.equal(facts.owners.some(owner => owner.commandId === f.commandId), false);
  const { rows: [queued] } = await f.pool.query("SELECT sequence::float8 AS sequence FROM birbcrew_ts.job_events WHERE event->'payload'->>'commandId'=$1", [f.commandId]);
  assert.ok(queued.sequence <= manifest.sourceThrough, "Visibility before the watermark never claims the queued message was consumed");
  assert.equal(facts.context.instructions, f.profile.instructions); assert.equal(canonicalDigest(facts.context), manifest.contextId);
  assert.equal(manifest.workspace.treeDigest, f.observation.treeDigest); assert.notEqual(manifest.workspace.treeDigest, manifest.workspace.leaseDigest);
  assert.equal(manifest.workspace.entries, 1); assert.equal(manifest.workspace.bytes, Buffer.byteLength("\u0000e\u0301 🪶\r\n"));
  assert.equal(manifest.branch.kind, "unavailable"); assert.equal(manifest.pullRequest.kind, "unavailable");
  await assert.rejects(f.store.transaction(db => new JobCommands().applyMessage(db, { ...f.key, commandId: f.commandId })));
  for (const sql of ["UPDATE birbcrew_ts.job_episodes SET checkpoint='{}'", "UPDATE birbcrew_ts.job_artifacts SET body='{}'", "UPDATE birbcrew_ts.job_context_snapshots SET body='{}'"]) {
    await assert.rejects(f.pool.query(sql), { code: "23514" });
  }
  assert.equal(f.requests(), 1);
});

test("source commit loss reuses the actual capture and paid summary activates exactly one successor with no synthetic owner", async t => {
  const f = await fixture(t);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_episodes ADD CONSTRAINT lose_source_commit CHECK(rollover->>'kind'<>'source_captured')");
  await assert.rejects(f.capture(), { code: "23514" });
  if (f.assigned.kind !== "source_pending") throw new Error("Missing capture intent");
  assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_artifacts WHERE artifact_id=$1", [f.assigned.sourceId])).rowCount, 0);
  await f.pool.query("ALTER TABLE birbcrew_ts.job_episodes DROP CONSTRAINT lose_source_commit"); await f.capture();
  const summary = await f.summarize(); assert.equal(summary.state.kind, "summary_completed"); assert.equal(f.requests(), 2);
  await f.pool.query(`ALTER TABLE birbcrew_ts.coding_jobs ADD CONSTRAINT lose_successor_commit CHECK(state->>'activeEpisode'='${f.predecessorId}')`);
  await assert.rejects(f.activate(), { code: "23514" });
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_episodes")).rows[0].n, 1);
  assert.equal((await f.job()).activeEpisode, f.predecessorId); assert.equal(f.requests(), 2);
  await f.pool.query("ALTER TABLE birbcrew_ts.coding_jobs DROP CONSTRAINT lose_successor_commit");
  const [first, replay] = await Promise.all([f.activate(), f.activate()]); assert.deepEqual(first, replay);
  assert.equal(first.ownerReceipts.length, 0); assert.equal(first.messages.length, 1);
  assert.ok(first.messages[0].role === "custom" && first.messages[0].customType === "crew.episode-summary.v1");
  assert.notEqual(first.sessionId, f.before.sessionId); assert.equal(first.jobId, f.before.jobId);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_episodes")).rows[0].n, 2);
  const { rows: [old] } = await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [f.predecessorId]);
  assert.deepEqual(codingJson.read(old.checkpoint), f.before);
  await f.controller().tick(f.key, f.context); assert.equal(f.requests(), 3);
  const { rows: [active] } = await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [(await f.job()).activeEpisode]);
  const checkpoint = parseCodingCheckpoint(codingJson.read(active.checkpoint));
  assert.equal(checkpoint.ownerReceipts.length, 1); assert.equal(checkpoint.ownerReceipts[0].commandId, f.commandId);
  assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_events WHERE event->>'provenance'='owner' AND event->'payload'->>'kind'='message'")).rowCount, 2);
});

test("Pause after the summary preserves a resumable source and Stop remains actionable with generated context bindings", async t => {
  const f = await fixture(t); await f.capture(); await f.summarize();
  const pause = randomUUID(); await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: pause, action: { kind: "pause" } }));
  await f.store.transaction(db => new JobCommands().applyControl(db, { ...f.key, commandId: pause }));
  await assert.rejects(f.activate(), refused("operation_busy")); assert.equal((await f.job()).activeEpisode, f.predecessorId);
  const stop = randomUUID(); await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId: stop, action: { kind: "stop" } }));
  const receipt = await f.store.transaction(db => new JobCommands().applyControl(db, { ...f.key, commandId: stop }));
  assert.equal(receipt.outcome.kind, "applied"); assert.equal((await f.job()).execution.kind, "stopped");
  assert.equal(f.requests(), 2);
});

test("an unfinished real owner request survives activation verbatim and keeps its original receipt", async t => {
  const f = await fixture(t, false), receipt = await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, f.commandId));
  await f.capture(); await f.summarize(); const next = await f.activate();
  assert.equal(next.ownerReceipts.length, 1); assert.equal(next.ownerReceipts[0].commandId, f.commandId);
  assert.equal(next.messages.length, 2); assert.equal(next.messages[1].role, "user");
  if (next.messages[1].role !== "user") throw new Error("Missing original owner request");
  assert.equal(next.messages[1].content, "A queued follow-up 🪶");
  assert.deepEqual(await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, f.commandId)), receipt);
  const beforeEvents = (await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_events WHERE event->>'provenance'='owner'")).rows[0].n;
  await f.controller().tick(f.key, f.context); assert.equal(f.requests(), 3);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_events WHERE event->>'provenance'='owner'")).rows[0].n, beforeEvents);
});

test("the pinned effective instructions survive profile refresh and a changed model policy is refused", async t => {
  const f = await fixture(t), refreshed = await f.store.transaction(db => f.episodes.pinProfile(db, f.key, { ...f.profile, instructions: "Changed after job start" }));
  assert.equal(refreshed.instructions, f.profile.instructions);
  await assert.rejects(f.store.transaction(db => f.episodes.pinProfile(db, f.key, { ...f.profile, model: { ...f.profile.model, contextWindow: 1_000_000 } })), refused("operation_conflict"));
  await assert.rejects(f.store.transaction(db => f.episodes.pinProfile(db, f.key, { ...f.profile, model: { ...f.profile.model, id: "other-model" } })), refused("operation_conflict"));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_context_snapshots")).rows[0].n, 1);
});

test("a summary reference alone cannot authorize another coding request", async t => {
  const f = await fixture(t, null); await f.capture(); await f.summarize();
  const next = await f.activate(); assert.equal(next.ownerReceipts.length, 0); assert.equal(next.messages.length, 1);
  assert.equal((await f.controller().tick(f.key, f.context)).kind, "waiting"); assert.equal(f.requests(), 2);
});

test("the active episode foreign key rejects an existing episode belonging to another job", async t => {
  const f = await fixture(t), jobId = randomUUID();
  const { rows: [row] } = await f.pool.query("SELECT member_id FROM birbcrew_ts.coding_jobs WHERE job_id=$1", [f.key.jobId]);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.create(db, actor, row.member_id, { jobId, commandId: randomUUID(), title: "Other job", text: "Separate request" }));
  const other = await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, jobId));
  await assert.rejects(f.store.transaction(db => db.query("UPDATE birbcrew_ts.coding_jobs SET state=jsonb_set(state,'{activeEpisode}',to_jsonb($2::text)) WHERE job_id=$1", [f.key.jobId,other.activeEpisode])), { code: "23503" });
  assert.equal((await f.job()).activeEpisode, f.predecessorId);
});

function zSource(input: unknown) { const body = codingSummarySource.parse(input); if (body.version !== 2) throw new Error("Missing complete source facts"); return body; }
