import { controlledJobController } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { episodeFixture } from "./job-episode-fixtures.ts";

test("the controller captures, summarizes, releases and activates before continuing the queued real owner message", async t => {
  const f = await episodeFixture(t); let captures = 0;
  const controller = f.controller(f.profile, { ...f.runtime, async captureWorkspace(input) { captures++; return f.captureRuntime(input); } });
  assert.equal((await controller.tick(f.key, f.context)).kind, "ready");
  assert.equal(captures, 1); assert.equal(f.requests(), 2); assert.notEqual((await f.job()).activeEpisode, f.predecessorId);
  assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 3); assert.equal(captures, 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_episodes")).rows[0].n, 2);
});

test("a committed summary resumes directly into activation without refreshing credentials or recapturing mutable files", async t => {
  const f = await episodeFixture(t); await f.capture(); await f.summarize();
  const controller = controlledJobController(f.config, { store: f.store, runtime: f.runtime, async profile(): Promise<never> { throw new Error("No profile lookup permitted"); } });
  assert.equal((await controller.tick(f.key, f.context)).kind, "ready");
  assert.notEqual((await f.job()).activeEpisode, f.predecessorId); assert.equal(f.requests(), 2);
});

test("Pause during read-only capture prevents summary admission and Resume captures under its fresh execution", async t => {
  const f = await episodeFixture(t); let captures = 0;
  const generations: number[] = [];
  const controller = f.controller(f.profile, { ...f.runtime, async captureWorkspace(input) {
    captures++; const receipt = await f.captureRuntime(input); generations.push(receipt.generation);
    if (captures === 1) await f.admit("pause"); return receipt;
  } });
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 1); assert.equal((await f.job()).desired, "paused");
  assert.equal((await f.store.transaction(db => f.episodes.state(db, f.key))).kind, "source_pending");
  await f.admit("resume"); await controller.tick(f.key, f.context);
  assert.equal(f.requests(), 2); assert.equal(captures, 2); assert.ok(generations[1] > generations[0]);
  assert.notEqual((await f.job()).activeEpisode, f.predecessorId);
});

test("a failed source capture releases capacity, blocks visibly without paid work, and retries only after new owner intent", async t => {
  const f = await episodeFixture(t); let captures = 0;
  const controller = f.controller(f.profile, { ...f.runtime, async captureWorkspace(input) {
    if (++captures === 1) throw new Error("Controlled unavailable workspace"); return f.captureRuntime(input);
  } });
  await controller.tick(f.key, f.context); assert.equal(f.requests(), 1); assert.equal(captures, 1);
  assert.equal((await f.job()).work, "blocked"); assert.equal((await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind, "released");
  assert.equal((await f.store.transaction(db => f.episodes.state(db, f.key))).kind, "source_blocked");
  assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_events WHERE event->'payload'->>'messageId' LIKE 'episode-source-failed:%'")).rowCount, 1);
  await controller.tick(f.key, f.context); assert.equal(captures, 1); assert.equal(f.requests(), 1);
  await f.store.transaction(db=>f.jobs.wake(db,f.key.ownerId,f.key.jobId));
  await controller.tick(f.key,f.context);assert.equal(captures,1);assert.equal(f.requests(),1);
  await f.admit("resume"); await controller.tick(f.key, f.context);
  assert.equal(captures, 2); assert.equal(f.requests(), 2); assert.notEqual((await f.job()).activeEpisode, f.predecessorId);
});

test("Stop after a committed summary prevents activation and no provider request is replayed", async t => {
  const f = await episodeFixture(t); await f.capture(); await f.summarize(); await f.admit("stop");
  assert.equal((await f.controller().tick(f.key, f.context)).kind, "terminal");
  assert.equal((await f.job()).activeEpisode, f.predecessorId); assert.equal(f.requests(), 2);
});

test("Pause after summary admission lets the known reply settle and Resume activates it without another request", async t => {
  const f = await episodeFixture(t); let admitted = false;
  const profile = { ...f.profile, async prepare() {
    const { rows: [row] } = await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_model_segments WHERE purpose->>'kind'='episode_summary'");
    assert.equal(row.kind, "started"); admitted = true; await f.admit("pause");
    return { extension() {}, verify() {} };
  } };
  const controller = f.controller(profile, { ...f.runtime, captureWorkspace: input => f.captureRuntime(input) });
  await controller.tick(f.key, f.context); assert.equal(admitted, true); assert.equal(f.requests(), 2);
  assert.equal((await f.job()).desired, "paused"); assert.equal((await f.job()).activeEpisode, f.predecessorId);
  assert.equal((await f.store.transaction(db => f.episodes.summary(db, f.key)))?.state.kind, "summary_completed");
  await f.admit("resume"); await controller.tick(f.key, f.context);
  assert.notEqual((await f.job()).activeEpisode, f.predecessorId); assert.equal(f.requests(), 2);
});
