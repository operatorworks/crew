import { controlledJobController } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Context } from "@temporalio/activity";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { JobReconciler, temporalJobWake } from "../../src/service/job-reconciliation.ts";
import { codingJobKey, codingJobQueue, codingJobWakeSignal, codingJobWorkflowId, type JobTickResult } from "../../src/service/job-workflow-protocol.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { codingJobActivities } from "../../src/service/job-activities.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";
import { ownedProcess, temporalDevServer, until } from "../proof/delegation-control-fixture.mts";

test("real Temporal restores one job identity, independently wakes jobs, and rolls bounded histories", { timeout: 180_000 }, async t => {
  const { store, auth } = await nativeDatabase(t), actor = await enrolled(auth), jobs = new JobStore();
  const directory = await mkdtemp(join(tmpdir(), "crew-job-workflow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { address } = await temporalDevServer(process.env.TEMPORAL_CLI ?? resolve(".proof/bin/temporal"), directory, args => {
    const child = ownedProcess({ scope: "coding-job-temporal", program: process.env.TEMPORAL_CLI ?? resolve(".proof/bin/temporal"), args,
      env: process.env, shutdown: "group", logPath: join(directory, "temporal.log"), async afterStop() {} });
    t.after(child.stop); return child;
  });
  const connection = await Connection.connect({ address }); t.after(() => connection.close());
  const native = await NativeConnection.connect({ address }); t.after(() => native.close());
  const temporal = new Client({ connection }), wake = temporalJobWake(temporal), reconciler = new JobReconciler(store, wake);
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" });
  const ids = [randomUUID(), randomUUID()], counts = new Map<string, number>(), terminal = new Set<string>(), runs = new Map<string, Set<string>>();
  const worker = await Worker.create({ connection: native, namespace: "default", taskQueue: codingJobQueue,
    workflowsPath: fileURLToPath(new URL("../../src/service/job-workflow.ts", import.meta.url)),
    activities: { async runJobTick(input: unknown): Promise<JobTickResult> {
      const key = codingJobKey.parse(input), tick = (counts.get(key.jobId) ?? 0) + 1; counts.set(key.jobId, tick);
      if (key.jobId === ids[1] && tick <= 3) throw new Error("Transient fixture database outage");
      const execution = Context.current().info.workflowExecution; assert.ok(execution);
      const runIds = runs.get(key.jobId) ?? new Set<string>(); runIds.add(execution.runId); runs.set(key.jobId, runIds);
      const revision = await store.transaction(async db => Number((await db.query("SELECT last_admission FROM birbcrew_ts.coding_jobs WHERE job_id=$1 AND owner_id=$2", [key.jobId, key.ownerId])).rows[0].last_admission));
      // This fixture qualifies scheduling only; it deliberately launches no model or tool.
      if (terminal.has(key.jobId)) return { kind: "terminal", revision };
      if (key.jobId === ids[0] && tick <= 35) return { kind: "ready", revision };
      return { kind: "waiting", revision, delayMs: 60_000 };
    } } });
  const running = worker.run(); void running.catch(() => {});
  t.after(async () => { if (worker.getState() === "RUNNING") worker.shutdown(); await running; });
  for (const jobId of ids) await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId: randomUUID(), title: "Schedule", text: "Start" }));
  // Accepted by Temporal but deliberately not acknowledged in SQL; retry must signal the same chain.
  const lost = new JobReconciler(store, async value => { await wake(value); throw new Error("Lost reply"); });
  assert.equal((await lost.flush()).unavailable, 2);
  assert.equal((await reconciler.flush()).acknowledged, 2);
  await until(() => Promise.resolve((counts.get(ids[0]) ?? 0) >= 36 && (counts.get(ids[1]) ?? 0) >= 4 || undefined), "Coding workflow ticks", 90_000);
  assert.equal(runs.get(ids[0])?.size, 2, "32 ticks continue as new under the same workflow ID");
  assert.equal(runs.get(ids[1])?.size, 1);
  const before = counts.get(ids[0]);
  const target = ids[1], handle = temporal.workflow.getHandle(codingJobWorkflowId(target));
  const otherBefore = counts.get(target) ?? 0;
  await handle.signal(codingJobWakeSignal, { invalid: true });
  await handle.signal(codingJobWakeSignal, 0); // Old and malformed notifications do not start another cycle.
  terminal.add(target);
  await store.transaction(db => jobs.wake(db, actor.ownerId, target));
  assert.equal((await reconciler.flush()).acknowledged, 1);
  await handle.result();
  assert.equal(counts.get(target), otherBefore + 1);
  assert.equal(counts.get(ids[0]), before, "Another job's wake cannot advance this job");
  // SQL remains the source of work after a workflow worker goes away and returns.
  worker.shutdown(); await running;
  terminal.add(ids[0]); await store.transaction(db => jobs.wake(db, actor.ownerId, ids[0]));
  assert.equal((await reconciler.flush()).acknowledged, 1);
  const restarted = await Worker.create({ connection: native, namespace: "default", taskQueue: codingJobQueue,
    workflowsPath: fileURLToPath(new URL("../../src/service/job-workflow.ts", import.meta.url)), activities: {
      async runJobTick(input: unknown): Promise<JobTickResult> { const key = codingJobKey.parse(input); assert.equal(key.jobId, ids[0]); return { kind: "terminal", revision: 2 }; },
    } });
  const restored = restarted.run(); void restored.catch(() => {});
  try { await temporal.workflow.getHandle(codingJobWorkflowId(ids[0])).result(); }
  finally { restarted.shutdown(); await restored; }
});

test("real Temporal drives an actual confined Pi cycle and confirms Stop after cleanup", { timeout: 90_000 }, async t => {
  const f = await modelFixture(t), directory = await mkdtemp(join(tmpdir(), "crew-job-native-workflow-"));
  const scope = { ownerId: f.scope.ownerId, jobId: f.scope.jobId };
  let quiesced = 0;
  const controller = controlledJobController({ directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID() }, {
    store: f.store, profile: async () => f.profile,
    // No repository operations are proposed. The privileged fixture separately
    // qualifies the real runtime API; this test qualifies the SQL/Temporal/Pi path.
    runtime: { async captureWorkspace():Promise<never>{throw new Error("No workspace snapshot");}, async progress():Promise<never>{throw new Error("No tool progress");}, async inspectLinkedScope():Promise<never>{throw new Error("No linked scope");},
      async authorizeLinkedOperation():Promise<never>{throw new Error("No linked permission");}, async adopt() { return 1; }, async quiesce() { quiesced++; }, async terminate() { return []; },
      async dispatch(): Promise<never> { throw new Error("No tools proposed"); }, async status(): Promise<never> { throw new Error("No tool attempt"); },
      async acknowledge(): Promise<never> { throw new Error("No tool result"); } },
  });
  const cli = process.env.TEMPORAL_CLI ?? resolve(".proof/bin/temporal");
  let server: ReturnType<typeof ownedProcess> | undefined;
  const { address } = await temporalDevServer(cli, directory, args => {
    server = ownedProcess({ scope: "native-job-temporal", program: cli, args, env: process.env, shutdown: "group", logPath: join(directory, "temporal.log"), async afterStop() {} }); return server;
  });
  const connection = await Connection.connect({ address }), native = await NativeConnection.connect({ address });
  const client = new Client({ connection }), reconciler = new JobReconciler(f.store, temporalJobWake(client));
  const worker = await Worker.create({ connection: native, namespace: "default", taskQueue: codingJobQueue,
    workflowsPath: fileURLToPath(new URL("../../src/service/job-workflow.ts", import.meta.url)), activities: codingJobActivities(controller) });
  const running = worker.run(); void running.catch(() => {});
  try {
    assert.equal((await reconciler.flush()).acknowledged, 1);
    await until(async () => (await f.store.transaction(db => f.executions.get(db, scope)))?.state.kind === "released" || undefined, "Actual native workflow cleanup", 30_000);
    assert.equal(f.requests(), 1); assert.equal(quiesced, 1);
    const receipt = await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, scope.jobId, { commandId: randomUUID(), action: { kind: "stop" } }));
    assert.equal((await reconciler.flush()).acknowledged, 1);
    await client.workflow.getHandle(codingJobWorkflowId(scope.jobId)).result();
    assert.equal((await f.store.transaction(db => f.jobs.receipt(db, scope.ownerId, scope.jobId, receipt.commandId))).outcome.kind, "applied");
    assert.equal((await f.store.transaction(db => f.jobs.get(db, scope.ownerId, scope.jobId))).execution.kind, "stopped");
    assert.equal(f.requests(), 1); assert.equal(quiesced, 1);
  } finally {
    if (worker.getState() === "RUNNING") worker.shutdown();
    try { await running; } finally { await native.close(); await connection.close(); await server?.stop(); await rm(directory, { recursive: true, force: true }); }
  }
});
