import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Context } from "@temporalio/activity";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { EventType as E, type Event } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { CrewClient } from "@birbcrew/client";
import { createJobObserver } from "@birbcrew/client/agui";
import { jobSnapshotSchema } from "@birbcrew/client/contract";
import { JobReconciler, temporalJobWake } from "../../src/service/job-reconciliation.ts";
import { codingJobActivities } from "../../src/service/job-activities.ts";
import { codingJobKey, codingJobQueue, codingJobWorkflowId } from "../../src/service/job-workflow-protocol.ts";
import { createDeviceGateway } from "../../src/service/device-api.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { controllerFixture } from "../service/job-controller-fixtures.ts";
import { localEpisodeCapture } from "../service/job-episode-fixtures.ts";
import { enrolled } from "../service/native-fixtures.ts";
import { ownedProcess, temporalDevServer, until } from "./delegation-control-fixture.mts";

test("301 actual confined coding turns survive episode and Temporal rollover, worker restart, observer reconnect and complete history paging", { timeout: 900_000 }, async t => {
  const f = await controllerFixture(t), second = await enrolled(f.auth, f.actor.ownerId);
  const evidence = process.env.BIRBCREW_JOB_HISTORY_EVIDENCE_DIR ? resolve(process.env.BIRBCREW_JOB_HISTORY_EVIDENCE_DIR) : await mkdtemp(join(tmpdir(), "crew-job-history-proof-"));
  await mkdir(evidence, { recursive: true });
  // SQL, Temporal, confined Pi, HTTP and both official observers are real.
  // Runtime metadata is controlled; the production runtime has separate
  // privileged CI and current-host KVM qualification.
  const runtime = { ...f.runtime, captureWorkspace: await localEpisodeCapture(t, f.key.jobId, f.config.installationId) };
  let controller = f.controller(f.profile, runtime);
  const server = createDeviceGateway(f.store); server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`, client = new CrewClient({ baseUrl, token: f.actor.bearer, allowInsecureLoopback: true });
  const observers: Array<{ agent: ReturnType<typeof createJobObserver>; done: Promise<unknown> }> = [];
  function attach(token: string) {
    const agent = createJobObserver({ baseUrl, token, jobId: f.key.jobId, allowInsecureLoopback: true }); let latest: Event | undefined;
    const done = agent.runAgent({}, { onEvent({ event }) { const parsed = EventSchemas.parse(event); if (parsed.type === E.STATE_SNAPSHOT) latest = parsed; } }).then(() => undefined, (error: unknown) => error);
    const observer = { agent, done, frame: () => latest, snapshot: () => jobSnapshotSchema.parse(agent.state) }; observers.push(observer); return observer;
  }
  const runs = new Set<string>(), cli = process.env.TEMPORAL_CLI ?? resolve(".proof/bin/temporal");
  let temporalProcess: ReturnType<typeof ownedProcess> | undefined, connection: Connection | undefined, native: NativeConnection | undefined;
  let worker: Worker | undefined, running: Promise<void> | undefined;
  try {
    const a = attach(f.actor.bearer);
    await until(() => Promise.resolve(a.frame() || undefined), "Initial official observer", 10_000);
    const { address: temporalAddress } = await temporalDevServer(cli, evidence, args => {
      temporalProcess = ownedProcess({ scope: "job-history-temporal", program: cli, args, env: globalThis.process.env, shutdown: "group", logPath: join(evidence, "temporal.log"), async afterStop() {} }); return temporalProcess;
    });
    connection = await Connection.connect({ address: temporalAddress }); native = await NativeConnection.connect({ address: temporalAddress });
    const temporal = new Client({ connection }), reconciler = new JobReconciler(f.store, temporalJobWake(temporal));
    const startWorker = async () => {
      const activities = codingJobActivities(controller);
      worker = await Worker.create({ connection: native, namespace: "default", taskQueue: codingJobQueue,
        workflowsPath: fileURLToPath(new URL("../../src/service/job-workflow.ts", import.meta.url)), activities: {
          async runJobTick(input: unknown) {
            const execution = Context.current().info.workflowExecution; assert.ok(execution); runs.add(execution.runId);
            return activities.runJobTick(codingJobKey.parse(input));
          },
        } });
      running = worker.run(); void running.catch(() => {});
    };
    const waitTurn = (turns: number) => until(async () => {
      const { rows: [row] } = await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments WHERE purpose->>'kind'='coding' AND state->>'kind'='completed'");
      return row.n === turns && (await f.store.transaction(db => f.executions.get(db, f.key)))?.state.kind === "released" || undefined;
    }, `Actual confined coding turn ${turns}`, 60_000);
    await startWorker(); await reconciler.flush(); await waitTurn(1);
    const initial = f.checkpoint.messages.find(message => message.role === "user"); assert.ok(initial && typeof initial.content === "string");
    const ownerTexts = [initial.content]; let b: ReturnType<typeof attach> | undefined, midFrame: Event | undefined, staleCursor = 0;
    let expired: { status: number; body: unknown } | undefined;
    for (let turn = 1; turn <= 300; turn++) {
      const text = `Actual owner turn ${turn}: e\u0301 🪶\n`; ownerTexts.push(text);
      await client.jobCommand(f.key.jobId, { commandId: randomUUID(), action: { kind: "message", text } });
      await reconciler.flush(); await waitTurn(turn + 1);
      if (turn === 150) {
        b = attach(second.bearer); await until(() => Promise.resolve(b?.frame() || undefined), "Mid-stream official observer", 10_000);
        midFrame = b.frame(); staleCursor = b.snapshot().cursor;
        b.agent.abortRun(); await b.agent.detachActiveRun(); await b.done;
        worker?.shutdown(); await running; controller = f.controller(f.profile, runtime); await startWorker();
      }
      if (turn === 151) {
        const response = await fetch(baseUrl + `/v1/jobs/${f.key.jobId}/events`, { method: "POST", signal: AbortSignal.timeout(10_000), headers: { Authorization: second.header, "Content-Type": "application/json", "Last-Event-ID": String(staleCursor) },
          body: JSON.stringify({ threadId: f.key.jobId, runId: randomUUID(), messages: [], tools: [], context: [], state: {}, forwardedProps: {} }) });
        assert.equal(response.status, 410); expired = { status: response.status, body: await response.json() };
        b = attach(second.bearer); await until(() => Promise.resolve(b?.frame() || undefined), "Fresh snapshot after expired cursor", 10_000);
      }
      if (turn % 50 === 0) console.log(JSON.stringify({ proof: "job_history", completedCodingTurns: turn + 1, temporalRuns: runs.size }));
    }
    await client.jobCommand(f.key.jobId, { commandId: randomUUID(), action: { kind: "stop" } }); await reconciler.flush();
    await temporal.workflow.getHandle(codingJobWorkflowId(f.key.jobId)).result();
    assert.ok(b); const final = await f.job();
    await until(() => Promise.resolve(a.snapshot().cursor === final.latestEventSequence && b.snapshot().cursor === final.latestEventSequence || undefined), "Both official final snapshots", 10_000);
    const { observedAt: _, ...first } = a.snapshot(), { observedAt: __, ...secondSnapshot } = b.snapshot(); assert.deepEqual(first, secondSnapshot);
    const pages: Array<Awaited<ReturnType<CrewClient["jobHistory"]>>> = []; let after = 0;
    for (;;) {
      const page = await client.jobHistory(f.key.jobId, { after, limit: 100 }); pages.push(page);
      assert.deepEqual(page.events.map(event => event.sequence), page.events.map((_event, index) => after + index + 1));
      if (page.next === null) break; after = page.next;
    }
    const events = pages.flatMap(page => page.events), messages = events.filter(event => event.payload.kind === "message");
    const owners = messages.filter(event => event.provenance === "owner").map(event => event.payload.kind === "message" ? event.payload.text : "");
    assert.deepEqual(owners, ownerTexts); assert.equal(messages.filter(event => event.provenance === "model").length, 301);
    assert.equal(events.length, final.latestEventSequence); assert.ok(runs.size >= 3);
    const { rows: episodes } = await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes"); assert.ok(episodes.length >= 4);
    for (const episode of episodes) parseCodingCheckpoint(codingJson.read(episode.checkpoint));
    const { rows: segments } = await f.pool.query("SELECT segment_id,purpose,state FROM birbcrew_ts.job_model_segments");
    const summaries = segments.filter(segment => segment.purpose.kind === "episode_summary"); assert.equal(summaries.length, episodes.length - 1);
    for (const segment of segments) {
      assert.equal(segment.state.kind, segment.purpose.kind === "coding" ? "completed" : "summary_completed");
      const receipt = JSON.parse(await readFile(join(f.config.directory, f.key.jobId, `${segment.segment_id}.json`), "utf8"));
      assert.equal(receipt.phase.kind, "settled"); assert.ok(receipt.phase.process.pid > 0);
      assert.deepEqual(receipt.phase.termination, segment.state.termination);
    }
    assert.equal(f.requests(), segments.length);
    const finalA = a.frame(), finalB = b.frame(); assert.ok(midFrame && finalA && finalB);
    const result = { version: 1, jobId: f.key.jobId, runtimeSourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      proofSourceDigest: canonicalDigest(await readFile(fileURLToPath(import.meta.url), "utf8")),
      proof: { codingRequests: 301, summaryRequests: summaries.length, episodes: episodes.length, temporalRunIds: [...runs], nativeProcessReceipts: segments.length, workerRestarts: 1 },
      frames: [midFrame, finalA, finalB].map(event => ({ data: JSON.stringify(event) })), pages, expiredCursor: expired, ownerTexts };
    await writeFile(join(evidence, "wire.json"), JSON.stringify(result) + "\n", { mode: 0o600 });
    console.log(JSON.stringify({ proof: "job_history", result: "passed", evidence, ...result.proof, temporalRunIds: runs.size }));
  } finally {
    if (worker?.getState() === "RUNNING") worker.shutdown(); await Promise.allSettled([running]);
    for (const observer of observers) observer.agent.abortRun();
    await Promise.allSettled(observers.map(observer => observer.agent.detachActiveRun()));
    server.closeAllConnections(); await server.stopped(); await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled(observers.map(observer => observer.done));
    await native?.close(); await connection?.close(); await temporalProcess?.stop();
  }
});
