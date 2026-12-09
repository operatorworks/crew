import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Context as ActivityContext } from "@temporalio/activity";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { jobWatchCollection } from "../../src/service/job-github-watch-contract.ts";
import { JobWatchController } from "../../src/service/job-watch-controller.ts";
import { JobWatchReconciler, temporalJobWatchWake } from "../../src/service/job-watch-reconciliation.ts";
import { jobWatchQueue, jobWatchWorkflowId } from "../../src/service/job-watch-workflow-protocol.ts";
import { JobNotifications } from "../../src/service/job-notifications.ts";
import { watchFixture } from "../service/job-watch-fixture.ts";
import { ownedProcess, temporalDevServer } from "./delegation-control-fixture.mts";

/** End-to-end PR watch and automatic follow-up repair lifecycle proof using real
 * PostgreSQL, real Temporal codingWatch workflow timers, and JobWatchController.
 * Covers unchanged zero-inference polls, all feedback feeds, edited comments,
 * self-comment/stale-head exclusion, coalescing, duplicate/restart idempotency,
 * Pause/Resume, rolling 3/24h repair budget with blocked notification and reset,
 * real Temporal timer-driven polling, and owner merge terminating the watch and
 * cancelling a queued repair cycle with a completion notification. */
test("end-to-end PR watch and automatic follow-up lifecycle through merge", { timeout: 180_000 }, async t => {
  const cleanup: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    const failures: unknown[] = [];
    for (const close of cleanup.toReversed()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "PR follow-up proof cleanup failed");
  });

  const f = await watchFixture(t);
  const directory = await mkdtemp(join(tmpdir(), "crew-job-followup-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const temporalBin = process.env.TEMPORAL_CLI ?? resolve(".proof/bin/temporal");
  const { address } = await temporalDevServer(temporalBin, directory, args => {
    const child = ownedProcess({
      scope: "followup-temporal", program: temporalBin, args, env: process.env,
      shutdown: "group", logPath: join(directory, "temporal.log"), async afterStop() {},
    });
    cleanup.push(child.stop);
    return child;
  });

  const connection = await Connection.connect({ address }); cleanup.push(() => connection.close());
  const native = await NativeConnection.connect({ address }); cleanup.push(() => native.close());
  const client = new Client({ connection });

  const digest = "d".repeat(64);
  const head = f.collection.feeds.pull.head.sha;
  const staleHead = "f".repeat(40);
  const name = "crew-fixture/repository";
  const ts1 = "2026-12-08T01:00:00Z";
  const ts2 = "2026-12-08T01:05:00Z";

  // Start with a clean PR containing ONLY non-actionable items (self-comment, stale-head failure, pending check).
  let currentCollection = jobWatchCollection.parse({
    ...f.collection,
    feeds: {
      pull: f.collection.feeds.pull,
      reviews: [],
      inline: [],
      conversation: [
        {
          id: 901, node_id: "IC_901", user: { id: 1, login: "agent" },
          body: `Agent status update\n\n<!-- crew-job:${f.key.jobId} crew-operation:${randomUUID()} -->`,
          issue_url: `https://api.github.com/repos/${name}/issues/17`,
          html_url: `https://github.com/${name}/pull/17#issuecomment-901`,
          created_at: ts1, updated_at: ts1,
        },
      ],
      checks: [
        {
          id: 902, name: "Stale CI", head_sha: staleHead,
          url: `https://api.github.com/repos/${name}/check-runs/902`,
          html_url: `https://github.com/${name}/actions/runs/902`,
          app: { id: 3 }, status: "completed", conclusion: "failure",
          started_at: ts1, completed_at: ts1,
          output: { title: "Old commit failed", summary: "Stale head", text: null },
        },
        {
          id: 903, name: "Pending CI", head_sha: head,
          url: `https://api.github.com/repos/${name}/check-runs/903`,
          html_url: `https://github.com/${name}/actions/runs/903`,
          app: { id: 3 }, status: "in_progress", conclusion: null,
          started_at: ts1, completed_at: null,
          output: { title: "Running", summary: "In progress", text: null },
        },
      ],
      statuses: [],
    },
  });

  let dispatches = 0;
  let retirements = 0;
  let onDispatch: ((collection: typeof currentCollection) => typeof currentCollection) | null = null;
  const broker = {
    async watchStatus(input: unknown) {
      return { kind: "settled" as const, target: brokerWatchTarget.parse(input), observation: { kind: "complete" as const, collection: currentCollection } };
    },
    async watchDispatch(input: unknown) {
      dispatches++;
      const returned = onDispatch ? onDispatch(currentCollection) : currentCollection;
      return { kind: "settled" as const, target: brokerWatchTarget.parse(input), observation: { kind: "complete" as const, collection: returned } };
    },
    async watchRetire(input: unknown) {
      retirements++;
      return { kind: "removed" as const, target: brokerWatchTarget.parse(input), certificateDigest: digest };
    },
    async watchCancel(input: unknown) {
      return { kind: "removed" as const, target: brokerWatchTarget.parse(input), certificateDigest: digest };
    },
  };
  const controller = new JobWatchController(f.store, broker);

  // 1. Unchanged polls + expired coalesce cause zero actionable findings, cycles, segments, or slots.
  await f.due("poll");
  await controller.tick(f.key);
  await f.due("poll");
  await controller.tick(f.key);
  await f.due("coalesce");
  await controller.tick(f.key);
  assert.equal(dispatches, 3);
  assert.equal(retirements, 3);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE classification IN ('feedback','failed_ci')")).rows[0].n, 0,
    "Self-comment (901), stale-head check (902), and pending check (903) must never become actionable findings");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n, 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n, 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);

  // 2. Inject all five actionable feeds (review body, inline comment, issue comment, failed check run, failed commit status).
  currentCollection = jobWatchCollection.parse({
    ...currentCollection,
    feeds: {
      pull: currentCollection.feeds.pull,
      reviews: [{
        id: 10, user: { id: 2, login: "reviewer" }, body: "Please fix null handling", state: "CHANGES_REQUESTED",
        submitted_at: ts1, commit_id: head,
        html_url: `https://github.com/${name}/pull/17#pullrequestreview-10`,
        pull_request_url: `https://api.github.com/repos/${name}/pulls/17`,
      }],
      inline: [{
        id: 11, pull_request_review_id: 10, user: { id: 2, login: "reviewer" }, body: "Check edge case on line 42", path: "src/app.ts",
        commit_id: head, original_commit_id: head, line: 42,
        html_url: `https://github.com/${name}/pull/17#discussion_r11`,
        pull_request_url: `https://api.github.com/repos/${name}/pulls/17`,
        created_at: ts1, updated_at: ts1,
      }],
      conversation: [
        ...currentCollection.feeds.conversation,
        {
          id: 12, node_id: "IC_12", user: { id: 2, login: "reviewer" }, body: "Also add regression test",
          issue_url: `https://api.github.com/repos/${name}/issues/17`,
          html_url: `https://github.com/${name}/pull/17#issuecomment-12`,
          created_at: ts1, updated_at: ts1,
        },
      ],
      checks: [{
        id: 20, name: "CI / unit", head_sha: head,
        url: `https://api.github.com/repos/${name}/check-runs/20`,
        html_url: `https://github.com/${name}/actions/runs/20`,
        app: { id: 3 }, status: "completed", conclusion: "failure",
        started_at: ts1, completed_at: ts1,
        output: { title: "1 test failed", summary: "AssertionError", text: null },
      }],
      statuses: [{
        id: 30, context: "external/lint", state: "failure", description: "Lint failed",
        target_url: `https://ci.example.invalid/lint/30`,
        url: `https://api.github.com/repos/${name}/statuses/${head}`,
        creator: { id: 4, login: "ci-bot" },
        created_at: ts1, updated_at: ts1,
      }],
    },
  });
  await f.due("poll");
  await controller.tick(f.key);

  // Edit comment 12 BEFORE coalesce expires and force a real poll to observe the edit -> coalesced into ONE cycle with edited content.
  currentCollection = jobWatchCollection.parse({
    ...currentCollection,
    feeds: {
      ...currentCollection.feeds,
      conversation: currentCollection.feeds.conversation.map(comment =>
        comment.id === 12 ? { ...comment, body: "Also add regression test (edited with detail)", updated_at: ts2 } : comment),
    },
  });
  const dispatchesBeforeEditPoll = dispatches;
  await f.due("poll");
  await controller.tick(f.key);
  assert.equal(dispatches, dispatchesBeforeEditPoll + 1, "Edited comment must be polled before coalesce expires");
  await f.due("coalesce");
  await controller.tick(f.key);
  await controller.tick(f.key);
  // Duplicate tick / restarted controller produces no second cycle.
  await new JobWatchController(f.store, broker).tick(f.key);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n, 1);
  const firstCycleId = (await f.store.transaction(db => f.watch.get(db, f.key))).activeCycleId!;
  assert.ok(firstCycleId);
  const { rows: cycleFindings } = await f.pool.query<{ feed: string; classification: string; source: unknown }>(
    `SELECT f.feed,f.classification,f.source FROM birbcrew_ts.job_watch_cycle_findings m
     JOIN birbcrew_ts.job_watch_findings f ON f.watch_id=m.watch_id AND f.key_digest=m.key_digest
     WHERE m.watch_id=$1 AND m.cycle_id=$2 ORDER BY f.feed`, [f.key.watchId, firstCycleId]);
  assert.ok(cycleFindings.some(r => r.feed === "review"));
  assert.ok(cycleFindings.some(r => r.feed === "inline"));
  assert.ok(cycleFindings.some(r => r.feed === "conversation"));
  assert.ok(cycleFindings.some(r => r.feed === "check"));
  assert.ok(cycleFindings.some(r => r.feed === "status"));
  const convSources = cycleFindings.filter(r => r.feed === "conversation").map(r => JSON.stringify(r.source));
  assert.ok(convSources.some(s => s.includes("edited with detail")), "Queued repair cycle must bind the edited version of comment 12");
  assert.equal(convSources.some(s => !s.includes("edited with detail")), false, "Superseded original comment text must not be queued in the cycle");
  assert.equal(cycleFindings.some(r => JSON.stringify(r.source).includes("Agent status update") || JSON.stringify(r.source).includes("Stale CI")), false,
    "Excluded self-comment and stale-head check must stay excluded from queued repair cycle");

  // 3. Complete cycle 1 (timed_out keeps findings pending), then exhaust 3/24h rolling budget.
  await f.store.transaction(db => f.watch.finish(db, { ...f.key, cycleId: firstCycleId, completion: { outcome: "timed_out" } }));
  for (let i = 0; i < 2; i++) {
    await f.due("retry");
    await controller.tick(f.key);
    await controller.tick(f.key);
    const cycleId = (await f.store.transaction(db => f.watch.get(db, f.key))).activeCycleId!;
    assert.ok(cycleId);
    await f.store.transaction(db => f.watch.finish(db, { ...f.key, cycleId, completion: { outcome: "timed_out" } }));
  }
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n, 3);

  // Fourth attempt hits 3/24h rolling budget -> budget_wait + single blocked notification.
  await f.due("retry");
  await controller.tick(f.key);
  await controller.tick(f.key);
  const budgeted = await f.store.transaction(db => f.watch.get(db, f.key));
  assert.equal(budgeted.mode, "budget_wait");
  assert.equal(budgeted.activeCycleId, null);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_notifications WHERE kind='budget_wait'")).rows[0].n, 1);

  // 4. Advance rolling window > 24h; Pause prevents automatic dispatch while Resume restores eligibility.
  await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '25 hours'");
  await f.due("budget_reset");
  await f.control("pause");
  await controller.tick(f.key);
  await controller.tick(f.key);
  assert.equal((await f.store.transaction(db => f.watch.get(db, f.key))).activeCycleId, null, "Pause must suppress automatic budget-reset dispatch");
  await f.control("resume");
  await f.due("budget_reset");
  await controller.tick(f.key);
  await controller.tick(f.key);
  const resetCycleId = (await f.store.transaction(db => f.watch.get(db, f.key))).activeCycleId!;
  assert.ok(resetCycleId);

  // 5. Start real Temporal codingWatch workflow on OPEN PR with nonzero pollIntervalMs,
  // verify directly from Temporal workflow history that EVERY counted open-PR poll
  // activity was scheduled after a real TIMER_FIRED event from a prior waiting activity!
  currentCollection = jobWatchCollection.parse({ ...currentCollection, pollIntervalMs: 500 });
  let openPollsRemaining = 2;
  let firstActivityInitialized = false;
  const countedOpenPollActivityIds: string[] = [];
  onDispatch = (collection) => {
    if (openPollsRemaining === 0 && collection.feeds.pull.state === "open") {
      currentCollection = jobWatchCollection.parse({
        ...collection,
        feeds: { ...collection.feeds, pull: { ...collection.feeds.pull, state: "closed", merged_at: ts2 } },
      });
      return currentCollection;
    }
    if (openPollsRemaining > 0 && collection.feeds.pull.state === "open") {
      countedOpenPollActivityIds.push(ActivityContext.current().info.activityId);
      openPollsRemaining--;
    }
    return collection;
  };

  let waitingTicks = 0;
  const watchWorker = await Worker.create({
    connection: native, namespace: "default", taskQueue: jobWatchQueue,
    workflowsPath: fileURLToPath(new URL("../../src/service/job-watch-workflow.ts", import.meta.url)),
    maxConcurrentActivityTaskExecutions: 2,
    activities: {
      runWatchTick: async (input: unknown) => {
        if (!firstActivityInitialized) {
          firstActivityInitialized = true;
          // Set the short waiting window inside the first activity right before
          // controller.tick so workflow cold-start latency can never consume it.
          await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()+interval '250 milliseconds' WHERE watch_id=$1", [f.key.watchId]);
        }
        const result = await controller.tick(input);
        if (result.kind === "waiting") {
          waitingTicks++;
          if (result.delayMs > 250) {
            await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()+interval '250 milliseconds' WHERE watch_id=$1", [f.key.watchId]);
            return { ...result, delayMs: 250 };
          }
        }
        return result;
      },
    },
  });
  const runningWorker = watchWorker.run(); void runningWorker.catch(() => {});
  cleanup.push(async () => {
    if (watchWorker.getState() === "RUNNING") watchWorker.shutdown();
    await runningWorker;
  });

  await f.store.transaction(db => f.jobs.wake(db, f.key.ownerId, f.key.jobId));
  const reconciler = new JobWatchReconciler(f.store, temporalJobWatchWake(client));
  assert.equal((await reconciler.flush()).acknowledged, 1);
  const handle = client.workflow.getHandle(jobWatchWorkflowId(f.key.watchId));
  await handle.result();
  const history = await handle.fetchHistory();
  const events = history.events ?? [];
  const timerFiredIndexes = events.map((event, idx) => event.timerFiredEventAttributes ? idx : -1).filter(idx => idx >= 0);

  assert.ok(waitingTicks >= 2, `Expected >=2 waiting activity results returning timer delays, saw ${waitingTicks}`);
  assert.equal(countedOpenPollActivityIds.length, 2, `Expected exactly 2 open-PR polls before merge poll, saw ${countedOpenPollActivityIds.length}`);
  // Verify directly from Temporal history that each counted open-PR poll activity
  // was scheduled AFTER a distinct preceding TIMER_FIRED event!
  let prevScheduledIdx = -1;
  for (const actId of countedOpenPollActivityIds) {
    const schedIdx = events.findIndex(event => event.activityTaskScheduledEventAttributes?.activityId === actId);
    assert.ok(schedIdx > prevScheduledIdx, `Expected ActivityTaskScheduled for open-PR poll activity ${actId}`);
    assert.ok(timerFiredIndexes.some(tIdx => tIdx > prevScheduledIdx && tIdx < schedIdx),
      `Open-PR poll activity ${actId} must be preceded by a real Temporal TIMER_FIRED event after previous poll`);
    prevScheduledIdx = schedIdx;
  }
  const finalJob = await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId));
  assert.equal(finalJob.work, "merged");
  const finalWatch = await f.store.transaction(db => f.watch.get(db, f.key));
  assert.equal(finalWatch.lifecycle, "merged");
  const cancelledCycle = await f.store.transaction(db => f.watch.cycle(db, { ...f.key, cycleId: resetCycleId }));
  assert.equal(cancelledCycle.state, "cancelled", "Queued repair cycle must settle to cancelled upon merge");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
  const inbox = await f.auth.within(f.actor.header, (db, actor) => new JobNotifications().inbox(db, actor, {}));
  assert.ok(inbox.items.some(item => item.kind === "repair_budget" || item.kind === "blocked"));
  assert.ok(inbox.items.some(item => item.kind === "terminal"));
});
