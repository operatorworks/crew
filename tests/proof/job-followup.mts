import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Context as ActivityContext } from "@temporalio/activity";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { workspaceToolRequests } from "@birbcrew/client/contract";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerRegistryIdentity } from "../../src/service/job-broker-process-contract.ts";
import { brokerWatchClaim, brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { jobWatchCollection } from "../../src/service/job-github-watch-contract.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobNotifications } from "../../src/service/job-notifications.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { jobWatchPolicy } from "../../src/service/job-watch-contract.ts";
import { JobWatchController } from "../../src/service/job-watch-controller.ts";
import { JobWatchReconciler, temporalJobWatchWake } from "../../src/service/job-watch-reconciliation.ts";
import { JobReconciler, temporalJobWake } from "../../src/service/job-reconciliation.ts";
import { codingJobQueue } from "../../src/service/job-workflow-protocol.ts";
import { jobWatchQueue, jobWatchWorkflowId } from "../../src/service/job-watch-workflow-protocol.ts";
import { runtimeAdoption, runtimeProgress } from "../../src/service/job-runtime-state.ts";
import { controlledCleanup, controlledJobController } from "../service/job-effects-fixture.ts";
import { localEpisodeCapture } from "../service/job-episode-fixtures.ts";
import { checkoutScenarios, qualifyNativeCheckout } from "../service/job-publication-checkout-fixture.ts";
import { markWatchDue, type WatchDueKind } from "../service/job-watch-fixture.ts";
import { watchWorkspaceFixture } from "../service/job-watch-workspace-fixture.ts";
import { ownedProcess, temporalDevServer } from "./delegation-control-fixture.mts";

/** End-to-end PR watch and automatic follow-up repair lifecycle proof using real
 * PostgreSQL, real acknowledged publication provenance, real SQL watch claims,
 * real Temporal codingWatch workflow timers, JobWatchController, and JobController.
 * Covers unchanged zero-inference polls, all feedback feeds, edited comments,
 * self-comment/stale-head exclusion, coalescing, duplicate/restart idempotency,
 * real queue-to-model-to-settlement repair execution, Pause/Resume, rolling 3/24h
 * repair budget with exact repair_budget notification and reset, real Temporal
 * timer-driven polling, and owner merge terminating the watch and cancelling a
 * queued repair cycle with a terminal notification. */
test("end-to-end PR watch and automatic follow-up lifecycle through merge", { timeout: 180_000 }, async t => {
  let exercised = false;
  await qualifyNativeCheckout(t, checkoutScenarios[0], undefined, async ({ f, watch, scope, repair, selectPlainResponse }) => {
    exercised = true;
    const cleanup: Array<() => Promise<unknown>> = [];
    t.after(async () => {
      const failures: unknown[] = [];
      for (const close of cleanup.toReversed()) {
        try { await close(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "PR follow-up proof cleanup failed");
    });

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

    const watches = new JobWatch();
    const commands = new JobCommands();
    const starts = new JobPhysicalStarts(f.pool);
    const jobKey = { ownerId: watch.ownerId, jobId: watch.jobId };
    const watchKey = { ...jobKey, watchId: watch.watchId };
    const { rows: [epoch] } = await f.pool.query<{ installationId: string; instanceId: string }>(
      `SELECT installation_id AS "installationId", instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton`);
    const identity = brokerRegistryIdentity.parse({ ...epoch, policyDigest: "e".repeat(64) });

    // Release the publication execution and compact the publication episode into
    // a clean watching_pr state via the real JobController + JobEpisodes path.
    const historical = await f.store.transaction(db => f.executions.get(db, jobKey));
    assert.ok(historical);
    const historicalTermination = { ...f.proof, workerId: scope.workerId };
    await f.store.transaction(db => f.executions.prepareRelease(db, { ...scope, termination: historicalTermination }));
    await f.store.transaction(db => f.executions.release(db, {
      ...scope, termination: historicalTermination, installationId: identity.installationId,
      effects: controlledCleanup({ installationId: identity.installationId, jobId: watch.jobId, generation: scope.generation, adoptionId: historical.adoptionId }),
    }));

    const controllerDirectory = await mkdtemp(join(tmpdir(), "crew-followup-controller-"));
    cleanup.push(() => rm(controllerDirectory, { recursive: true, force: true }));
    const repairCommand = "printf 'fixed null handling\\n' > app.txt";
    const watchedWorkspace = watchWorkspaceFixture({
      f, installationId: identity.installationId, root: repair.root, command: repairCommand,
    });
    const captureRuntime = await localEpisodeCapture(t, watch.jobId, identity.installationId);
    const unexpected = async (): Promise<never> => { throw new Error("No unexpected external effect authorized in follow-up proof"); };
    const repairController = controlledJobController(
      { directory: controllerDirectory, helper: resolve(".proof/bin/job-worker-lock"), installationId: identity.installationId },
      {
        store: f.store,
        profile: async () => f.profile,
        runtime: {
          async adopt(input) { return runtimeAdoption.parse(input).previousGeneration + 1; },
          async quiesce() {},
          terminate: () => watchedWorkspace.runtime.terminate(),
          async progress() { return runtimeProgress.parse({ kind: "unavailable" }); },
          captureWorkspace: captureRuntime,
          dispatch: async input => {
            const out = await watchedWorkspace.runtime.dispatch(input);
            selectPlainResponse();
            return out;
          },
          status: input => watchedWorkspace.runtime.status(input),
          acknowledge: input => watchedWorkspace.runtime.acknowledge(input),
          inspectLinkedScope: unexpected,
          authorizeLinkedOperation: unexpected,
        },
      },
    );
    const tickContext = { signal: new AbortController().signal, heartbeat() {} };
    selectPlainResponse();
    await repairController.tick(jobKey, tickContext);
    selectPlainResponse();
    await repairController.tick(jobKey, tickContext);
    await f.store.transaction(async db => {
      const job = await f.jobs.get(db, jobKey.ownerId, jobKey.jobId, true);
      assert.equal(job.work, "watching_pr", "Publication handoff via JobController must settle work to watching_pr");
      assert.equal(job.execution.kind, "idle", "Publication handoff via JobController must settle execution to idle");
      await db.query(`INSERT INTO birbcrew_ts.model_readiness(profile_id,descriptor)
        SELECT profile,$2::jsonb FROM birbcrew_ts.coding_jobs WHERE job_id=$1
        ON CONFLICT(profile_id) DO UPDATE SET descriptor=excluded.descriptor,checked_at=clock_timestamp()`,
        [jobKey.jobId, JSON.stringify({ readiness: "ready", provider: f.profile.model.provider, modelId: f.profile.model.id })]);
    });

    const due = (kind: WatchDueKind) => markWatchDue(f.pool, watch.watchId, kind);
    const control = async (kind: "pause" | "resume") => {
      const commandId = randomUUID();
      await f.auth.within(f.actor.header, (db, device) => f.jobs.admit(db, device, jobKey.jobId, { commandId, action: { kind } }));
      await f.store.transaction(db => commands.applyControl(db, { ...jobKey, commandId }));
    };

    const digest = "d".repeat(64);
    const head = "a".repeat(40);
    const staleHead = "f".repeat(40);
    const binding = watch.registration.binding;
    const name = `${binding.repository.owner}/${binding.repository.name}`;
    const repo = { id: binding.registration.repositoryId, full_name: name };
    const ts1 = "2026-12-08T01:00:00Z";
    const ts2 = "2026-12-08T01:05:00Z";

    // Start with a clean PR containing ONLY non-actionable items (self-comment, stale-head failure, pending check).
    let currentCollection = jobWatchCollection.parse({
      cache: { bindingDigest: canonicalDigest(binding), updatedThrough: null, pages: [] },
      pollIntervalMs: 0,
      feeds: {
        pull: {
          id: binding.registration.id, number: binding.registration.number, node_id: binding.registration.nodeId,
          state: "open", draft: true, title: "Exact title", body: "Untrusted PR description",
          user: { id: 1, login: "agent" },
          head: { ref: binding.head, sha: head, repo },
          base: { ref: binding.base, sha: "b".repeat(40), repo },
          html_url: `https://github.com/${name}/pull/${binding.registration.number}`,
          created_at: ts1, updated_at: ts1, merged_at: null,
        },
        reviews: [],
        inline: [],
        conversation: [
          {
            id: 901, node_id: "IC_901", user: { id: 1, login: "agent" },
            body: `Agent status update\n\n<!-- crew-job:${jobKey.jobId} crew-operation:${randomUUID()} -->`,
            issue_url: `https://api.github.com/repos/${name}/issues/${binding.registration.number}`,
            html_url: `https://github.com/${name}/pull/${binding.registration.number}#issuecomment-901`,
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

    const claimsByReadId = new Map<string, ReturnType<typeof brokerWatchClaim.parse>>();
    const settledByReadId = new Map<string, typeof currentCollection>();
    let claimEpoch = 0;
    let dispatches = 0;
    let retirements = 0;
    let onDispatch: ((collection: typeof currentCollection) => typeof currentCollection) | null = null;
    async function removeClaim(input: unknown) {
      const target = brokerWatchTarget.parse(input);
      const claim = claimsByReadId.get(target.readId);
      if (claim) {
        const inspected = await starts.inspectWatchRead({ target, identity });
        await starts.retireWatchRead({ claim, certificateDigest: digest, acknowledgmentDigest: inspected.observationDigest });
        claimsByReadId.delete(target.readId);
      }
      settledByReadId.delete(target.readId);
      return { kind: "removed" as const, target, certificateDigest: digest };
    }
    const broker = {
      async watchStatus(input: unknown) {
        const target = brokerWatchTarget.parse(input);
        const snapshot = settledByReadId.get(target.readId);
        if (!snapshot) return { kind: "pending" as const, target };
        return { kind: "settled" as const, target, observation: { kind: "complete" as const, collection: snapshot } };
      },
      async watchDispatch(input: unknown) {
        const target = brokerWatchTarget.parse(input);
        const existing = settledByReadId.get(target.readId);
        if (existing) {
          return { kind: "settled" as const, target, observation: { kind: "complete" as const, collection: existing } };
        }
        dispatches++;
        const claim = brokerWatchClaim.parse({
          version: 1, target, identity, slot: 0, epoch: ++claimEpoch,
          nonce: randomBytes(32).toString("hex"), handleDigest: randomBytes(32).toString("hex"),
        });
        assert.equal((await starts.claimWatchRead(claim)).kind, "claimed");
        claimsByReadId.set(target.readId, claim);
        const returned = onDispatch ? onDispatch(currentCollection) : currentCollection;
        settledByReadId.set(target.readId, returned);
        return { kind: "settled" as const, target, observation: { kind: "complete" as const, collection: returned } };
      },
      async watchRetire(input: unknown) {
        retirements++;
        return removeClaim(input);
      },
      watchCancel: removeClaim,
    };
    const watchController = new JobWatchController(f.store, broker);

    const startOwnedWorker = (worker: Worker, label: string) => {
      const running = worker.run();
      const shutdown = async () => {
        if (worker.getState() === "RUNNING") worker.shutdown();
        await running;
      };
      cleanup.push(shutdown);
      const failed = running.then(
        () => { throw new Error(`${label} exited before phase completed`); },
        error => { throw error; },
      );
      void failed.catch(() => {});
      return { running, failed, shutdown };
    };
    const onTestAbort = (label: string) => {
      const promise = new Promise<never>((_, reject) => {
        if (t.signal.aborted) reject(new Error(`Test aborted before ${label}`));
        else t.signal.addEventListener("abort", () => reject(new Error(`Test aborted before ${label}`)), { once: true });
      });
      void promise.catch(() => {});
      return promise;
    };

    // 1. Unchanged polls + expired coalesce cause zero actionable findings, cycles,
    // coding wakeups, model requests, or slots.
    await f.pool.query("DELETE FROM birbcrew_ts.job_wakeups");
    const requestsBeforePolls = f.requests();
    const segmentsBeforePolls = (await f.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n;
    await due("poll");
    await watchController.tick(watchKey);
    await due("poll");
    await watchController.tick(watchKey);
    await due("coalesce");
    await watchController.tick(watchKey);
    assert.equal(dispatches, 3);
    assert.equal(retirements, 3);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_findings WHERE classification IN ('feedback','failed_ci')")).rows[0].n, 0,
      "Self-comment (901), stale-head check (902), and pending check (903) must never become actionable findings");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n, 0);
    // Flush the real JobReconciler after idle polling to prove unchanged/non-actionable
    // polls never enqueue coding work or trigger inference.
    const idleReconciler = new JobReconciler(f.store, temporalJobWake(client));
    assert.equal((await idleReconciler.flush()).acknowledged, 0,
      "Idle/non-actionable PR polls must not enqueue any coding job wakeup");
    assert.equal(f.requests(), requestsBeforePolls);
    assert.equal((await f.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n, segmentsBeforePolls);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);

    // 2. Inject all five actionable feeds (review body, inline comment, issue comment, failed check run, failed commit status).
    currentCollection = jobWatchCollection.parse({
      ...currentCollection,
      feeds: {
        pull: currentCollection.feeds.pull,
        reviews: [{
          id: 10, user: { id: 2, login: "reviewer" }, body: "Please fix null handling", state: "CHANGES_REQUESTED",
          submitted_at: ts1, commit_id: head,
          html_url: `https://github.com/${name}/pull/${binding.registration.number}#pullrequestreview-10`,
          pull_request_url: `https://api.github.com/repos/${name}/pulls/${binding.registration.number}`,
        }],
        inline: [{
          id: 11, pull_request_review_id: 10, user: { id: 2, login: "reviewer" }, body: "Check edge case on line 42", path: "src/app.ts",
          commit_id: head, original_commit_id: head, line: 42,
          html_url: `https://github.com/${name}/pull/${binding.registration.number}#discussion_r11`,
          pull_request_url: `https://api.github.com/repos/${name}/pulls/${binding.registration.number}`,
          created_at: ts1, updated_at: ts1,
        }],
        conversation: [
          ...currentCollection.feeds.conversation,
          {
            id: 12, node_id: "IC_12", user: { id: 2, login: "reviewer" }, body: "Also add regression test",
            issue_url: `https://api.github.com/repos/${name}/issues/${binding.registration.number}`,
            html_url: `https://github.com/${name}/pull/${binding.registration.number}#issuecomment-12`,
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
    await due("poll");
    await watchController.tick(watchKey);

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
    await due("poll");
    await watchController.tick(watchKey);
    assert.equal(dispatches, dispatchesBeforeEditPoll + 1, "Edited comment must be polled before coalesce expires");
    // Confirm repair admission actually waits for the coalesce window to expire.
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n, 0,
      "Edited poll before coalesce expiry must not admit a repair cycle early");
    const preCoalesceWatch = await f.store.transaction(db => watches.get(db, watchKey));
    assert.equal(preCoalesceWatch.activeCycleId, null);
    assert.ok(preCoalesceWatch.coalesceDueAt && Date.parse(preCoalesceWatch.coalesceDueAt) > Date.now(),
      "Coalesce deadline must remain in the future before markWatchDue");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_wakeups WHERE job_id=$1", [jobKey.jobId])).rows[0].n, 0,
      "Actionable polls before coalesce expiry must not emit an early coding job wakeup");
    await due("coalesce");
    await watchController.tick(watchKey);
    await watchController.tick(watchKey);
    // Duplicate tick / restarted controller produces no second cycle.
    await new JobWatchController(f.store, broker).tick(watchKey);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n, 1);
    const firstCycleId = (await f.store.transaction(db => watches.get(db, watchKey))).activeCycleId!;
    assert.ok(firstCycleId);
    const { rows: cycleFindings } = await f.pool.query<{ feed: string; classification: string; source: unknown }>(
      `SELECT f.feed,f.classification,f.source FROM birbcrew_ts.job_watch_cycle_findings m
       JOIN birbcrew_ts.job_watch_findings f ON f.watch_id=m.watch_id AND f.key_digest=m.key_digest
       WHERE m.watch_id=$1 AND m.cycle_id=$2 ORDER BY f.feed`, [watch.watchId, firstCycleId]);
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

    // 3. Drive cycle 1 through the normal durable job_wakeups -> JobReconciler ->
    // Temporal codingJob workflow -> runJobTick -> JobController path (zero manual
    // coding wake and zero direct repairController.tick call) with a controlled model
    // that proposes one deterministic workspace command via repair.propose and completes
    // after observing its real file edit.
    const requestsBeforeRepair = f.requests();
    const repairRequest = workspaceToolRequests.command.parse({
      kind: "command", cwd: ".", command: repairCommand, purpose: "other", timeoutMs: 5000,
    });
    repair.propose([{ id: "followup-repair-cmd", request: repairRequest }]);
    const capturedContexts: string[] = [];
    const originalStreamSimple = f.profile.modelRuntime.streamSimple;
    f.profile.modelRuntime.streamSimple = (modelArg, ctxArg, optsArg) => {
      capturedContexts.push(JSON.stringify(ctxArg));
      return originalStreamSimple.call(f.profile.modelRuntime, modelArg, ctxArg, optsArg);
    };
    const cycle1Settled = Promise.withResolvers<void>();
    const jobWorker = await Worker.create({
      connection: native, namespace: "default", taskQueue: codingJobQueue,
      workflowsPath: fileURLToPath(new URL("../../src/service/job-workflow.ts", import.meta.url)),
      maxConcurrentActivityTaskExecutions: 2,
      activities: {
        runJobTick: async (input: unknown) => {
          const result = await repairController.tick(input, tickContext);
          const current = await f.store.transaction(db => watches.cycle(db, { ...watchKey, cycleId: firstCycleId }));
          if (current.state === "completed") cycle1Settled.resolve();
          else if (current.state !== "queued" && current.state !== "running") {
            cycle1Settled.reject(new Error(`Cycle 1 ended in unexpected state: ${current.state}`));
          }
          return result;
        },
      },
    });
    const ownedJobWorker = startOwnedWorker(jobWorker, "codingJob worker");
    try {
      const jobReconciler = new JobReconciler(f.store, temporalJobWake(client));
      assert.equal((await jobReconciler.flush()).acknowledged, 1,
        "Admitting firstCycleId must enqueue one coding job wakeup flushed by JobReconciler");
      await Promise.race([cycle1Settled.promise, ownedJobWorker.failed, onTestAbort("cycle 1 settled")]);
    } finally {
      f.profile.modelRuntime.streamSimple = originalStreamSimple;
      await ownedJobWorker.shutdown();
    }
    assert.equal(capturedContexts.length, 2, "Expected tool-proposal request followed by completion request in cycle 1");
    assert.equal(f.requests(), requestsBeforeRepair + 2, "Both repair turns must execute through the controlled provider");
    assert.ok(capturedContexts[0].includes("edited with detail"),
      "Repair model request context must include the coalesced edited PR feedback");
    assert.equal(watchedWorkspace.dispatches, 1, "Repair cycle must dispatch the proposed workspace edit command once");
    assert.equal(await readFile(join(repair.root, "workspace/app.txt"), "utf8"), "fixed null handling\n",
      "Repair tool execution must apply the deterministic workspace edit");
    const executedCycle = await f.store.transaction(db => watches.cycle(db, { ...watchKey, cycleId: firstCycleId }));
    assert.equal(executedCycle.state, "completed", "Cycle 1 must settle to completed via the repair worker");
    assert.ok(executedCycle.reservedTools >= 1, "Cycle 1 must record workspace tool budget reservation");
    assert.ok(executedCycle.reservedTokens > 0, "Cycle 1 must record model token budget reservation");
    const { rows: execRows } = await f.pool.query<{ kind: string }>(
      "SELECT state->>'kind' AS kind FROM birbcrew_ts.job_executions WHERE job_id=$1 AND watch_cycle_id=$2",
      [jobKey.jobId, firstCycleId]);
    assert.ok(execRows.length >= 1, "Repair cycle must record at least one execution");
    assert.ok(execRows.every(r => r.kind === "released"), "Every repair execution must be released after cycle completion");
    assert.equal((await f.store.transaction(db => f.jobs.get(db, jobKey.ownerId, jobKey.jobId))).work, "watching_pr");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);

    // Exhaust the remaining 2 of the 3/24h rolling repair budget with forced timeouts,
    // then stagger the 3 consumption timestamps (-10h, -5h, -1h) to prove the rolling
    // budget reset deadline is computed from the OLDEST cycle (+24h => ~+14h from now).
    const extraBudgetCycles: string[] = [];
    for (let i = 0; i < 2; i++) {
      await due("retry");
      await watchController.tick(watchKey);
      await watchController.tick(watchKey);
      const cycleId = (await f.store.transaction(db => watches.get(db, watchKey))).activeCycleId!;
      assert.ok(cycleId);
      extraBudgetCycles.push(cycleId);
      await f.store.transaction(db => watches.finish(db, { ...watchKey, cycleId, completion: { outcome: "timed_out" } }));
    }
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_cycles")).rows[0].n, 3);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '10 hours' WHERE cycle_id=$1", [firstCycleId]);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '5 hours' WHERE cycle_id=$1", [extraBudgetCycles[0]]);
    await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '1 hour' WHERE cycle_id=$1", [extraBudgetCycles[1]]);

    // Fourth attempt hits 3/24h rolling budget -> budget_wait + single repair_budget notification.
    await due("retry");
    await watchController.tick(watchKey);
    await watchController.tick(watchKey);
    const budgeted = await f.store.transaction(db => watches.get(db, watchKey));
    assert.equal(budgeted.mode, "budget_wait");
    assert.equal(budgeted.activeCycleId, null);
    assert.ok(budgeted.budgetResetAt, "Budget wait must record a computed budgetResetAt deadline");
    const resetDeltaMs = Date.parse(budgeted.budgetResetAt) - Date.now();
    assert.ok(resetDeltaMs > 13.5 * 3600_000 && resetDeltaMs <= 14.5 * 3600_000,
      `Expected ~14h rolling budgetResetAt from oldest (-10h) cycle, got ${(resetDeltaMs / 3600_000).toFixed(2)}h`);
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_notifications WHERE kind='budget_wait'")).rows[0].n, 1);

    // 4. Expire ONLY the oldest cycle past 24h (leaving the 2 newer cycles within
    // the 24h window); Pause prevents automatic dispatch while Resume restores eligibility.
    await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET consumed_at=clock_timestamp()-interval '25 hours' WHERE cycle_id=$1", [firstCycleId]);
    await due("budget_reset");
    await control("pause");
    await watchController.tick(watchKey);
    await watchController.tick(watchKey);
    assert.equal((await f.store.transaction(db => watches.get(db, watchKey))).activeCycleId, null, "Pause must suppress automatic budget-reset dispatch");
    await control("resume");
    await due("budget_reset");
    await watchController.tick(watchKey);
    await watchController.tick(watchKey);
    const resetCycleId = (await f.store.transaction(db => watches.get(db, watchKey))).activeCycleId!;
    assert.ok(resetCycleId);

    // 5. Start real Temporal codingWatch workflow on OPEN PR with a fixture-configured
    // short poll policy (1200ms), return JobWatchController.tick UNMODIFIED, and verify
    // directly from Temporal workflow history that EVERY counted open-PR poll activity
    // was scheduled after a real TIMER_FIRED event.
    const proofPollIntervalMs = 1200;
    const timedWatches = new JobWatch({ ...jobWatchPolicy, initialPollMs: proofPollIntervalMs, maximumPollMs: proofPollIntervalMs });
    const timedWatchController = new JobWatchController(f.store, broker, timedWatches);
    currentCollection = jobWatchCollection.parse({ ...currentCollection, pollIntervalMs: proofPollIntervalMs });
    let openPollsRemaining = 2;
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

    // Set the initial future deadline when the first watch activity starts
    // (immediately before calling timedWatchController.tick) so worker startup
    // latency cannot consume the timer window while still returning the real
    // controller result unmodified.
    let firstActivityDeadlineSet = false;
    let waitingTicks = 0;
    const watchWorker = await Worker.create({
      connection: native, namespace: "default", taskQueue: jobWatchQueue,
      workflowsPath: fileURLToPath(new URL("../../src/service/job-watch-workflow.ts", import.meta.url)),
      maxConcurrentActivityTaskExecutions: 2,
      activities: {
        runWatchTick: async (input: unknown) => {
          if (!firstActivityDeadlineSet) {
            firstActivityDeadlineSet = true;
            await f.pool.query(
              "UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()+($2::int * interval '1 millisecond') WHERE watch_id=$1",
              [watch.watchId, proofPollIntervalMs]);
          }
          const result = await timedWatchController.tick(input);
          if (result.kind === "waiting") waitingTicks++;
          return result;
        },
      },
    });
    const preMergeInbox = await f.auth.within(f.actor.header, (db, actor) => new JobNotifications().inbox(db, actor, {}));
    const preMergeTerminalIds = new Set(preMergeInbox.items.filter(item => item.kind === "terminal").map(item => item.notificationId));

    const ownedWatchWorker = startOwnedWorker(watchWorker, "codingWatch worker");

    await f.store.transaction(db => f.jobs.wake(db, jobKey.ownerId, jobKey.jobId));
    const reconciler = new JobWatchReconciler(f.store, temporalJobWatchWake(client));
    assert.equal((await reconciler.flush()).acknowledged, 1);
    const handle = client.workflow.getHandle(jobWatchWorkflowId(watch.watchId));
    await Promise.race([handle.result(), ownedWatchWorker.failed, onTestAbort("codingWatch workflow completed")]);
    const history = await handle.fetchHistory();
    const events = history.events ?? [];
    const timerFiredIndexes = events.map((event, idx) => event.timerFiredEventAttributes ? idx : -1).filter(idx => idx >= 0);

    assert.ok(waitingTicks >= 2, `Expected >=2 waiting activity results returning timer delays, saw ${waitingTicks}`);
    assert.equal(countedOpenPollActivityIds.length, 2, `Expected exactly 2 open-PR polls before merge poll, saw ${countedOpenPollActivityIds.length}`);
    let prevScheduledIdx = -1;
    for (const actId of countedOpenPollActivityIds) {
      const schedIdx = events.findIndex(event => event.activityTaskScheduledEventAttributes?.activityId === actId);
      assert.ok(schedIdx > prevScheduledIdx, `Expected ActivityTaskScheduled for open-PR poll activity ${actId}`);
      assert.ok(timerFiredIndexes.some(tIdx => tIdx > prevScheduledIdx && tIdx < schedIdx),
        `Open-PR poll activity ${actId} must be preceded by a real Temporal TIMER_FIRED event after previous poll`);
      prevScheduledIdx = schedIdx;
    }
    const finalJob = await f.store.transaction(db => f.jobs.get(db, jobKey.ownerId, jobKey.jobId));
    assert.equal(finalJob.work, "merged");
    const finalWatch = await f.store.transaction(db => watches.get(db, watchKey));
    assert.equal(finalWatch.lifecycle, "merged");
    const cancelledCycle = await f.store.transaction(db => watches.cycle(db, { ...watchKey, cycleId: resetCycleId }));
    assert.equal(cancelledCycle.state, "cancelled", "Queued repair cycle must settle to cancelled upon merge");
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
    const inbox = await f.auth.within(f.actor.header, (db, actor) => new JobNotifications().inbox(db, actor, {}));
    assert.ok(inbox.items.some(item => item.kind === "repair_budget"), "Budget exhaustion must enqueue a repair_budget inbox notification");
    assert.ok(
      inbox.items.some(item => item.kind === "terminal" && item.jobId === jobKey.jobId && !preMergeTerminalIds.has(item.notificationId)),
      "Merge must enqueue a new terminal inbox notification for the watched job",
    );
  }, { metadataBody: "PR follow-up proof", minimalWatch: true });
  assert.equal(exercised, true);
});
