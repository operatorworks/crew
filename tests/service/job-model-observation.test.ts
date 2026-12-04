import { withControlledJobModelWorker } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createJobObserver } from "@birbcrew/client/agui";
import { jobSnapshotSchema } from "@birbcrew/client/contract";
import { createDeviceGateway } from "../../src/service/device-api.ts";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { enrolled } from "./native-fixtures.ts";
import { until } from "../proof/delegation-control-fixture.mts";

async function withStreamingFixture(t: TestContext, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture(t);
  try { await run(f); } finally { await f.close(); }
}
async function fixture(t: TestContext) {
  const prefix = "Incomplete e\u0301 🪶", rest = ": completed reply.", gate = Promise.withResolvers<void>();
  const f = await modelFixture(t, () => fauxAssistantMessage(prefix + rest), (output, message) => {
    output.push({ type: "text_delta", contentIndex: 0, delta: prefix, partial: { ...message, content: [{ type: "text", text: prefix }] } });
    void gate.promise.then(() => {
      output.push({ type: "text_delta", contentIndex: 0, delta: rest, partial: message });
      output.push({ type: "done", reason: "stop", message });
    });
  });
  const second = await enrolled(f.auth, f.actor.ownerId), directory = await mkdtemp(join(tmpdir(), "crew-model-observation-"));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID(), jobId: f.scope.jobId };
  const controller = new AbortController(), server = createDeviceGateway(f.store);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`, observers: Array<{ agent: ReturnType<typeof createJobObserver>; done: Promise<unknown> }> = [];
  const key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId };
  const attach = (token = f.actor.bearer) => {
    const agent = createJobObserver({ baseUrl, token, allowInsecureLoopback: true, jobId: key.jobId });
    const done = agent.runAgent().then(() => undefined, (error: unknown) => error); observers.push({ agent, done });
    return { agent, done, snapshot: () => jobSnapshotSchema.parse(agent.state) };
  };
  let running: ReturnType<typeof withJobModelWorker> | undefined;
  return { ...f, prefix, rest, key, attach, config, controller, finish: () => gate.resolve(),
    start() {
      const work = withControlledJobModelWorker(config, f.store, worker => worker.advance(f.input, { profile: f.profile, signal: controller.signal }));
      void work.catch(() => {});
      running = work; return work;
    },
    async close() {
      controller.abort(); gate.resolve(); await Promise.allSettled(running ? [running] : []);
      for (const observer of observers) observer.agent.abortRun();
      await Promise.all(observers.map(observer => observer.agent.detachActiveRun()));
      server.closeAllConnections(); await server.stopped(); await new Promise<void>(resolve => server.close(() => resolve()));
      await Promise.allSettled(observers.map(observer => observer.done)); await rm(directory, { recursive: true, force: true });
    }, second,
  };
}

test("actual confined Pi streams one durable prefix to two official observers and a mid-reply join, then commits the same identity", { timeout: 20000 }, async t => withStreamingFixture(t, async f => {
  const a = f.attach(), b = f.attach(f.second.bearer), running = f.start();
  await until(() => Promise.resolve(jobSnapshotSchema.safeParse(a.agent.state).data?.messages.at(-1)?.phase === "partial" &&
    jobSnapshotSchema.safeParse(b.agent.state).data?.messages.at(-1)?.phase === "partial" || undefined), "Both devices see real Pi progress", 5000);
  const partial = a.snapshot().messages.at(-1); assert.ok(partial);
  assert.equal(partial.text, f.prefix); assert.deepEqual(partial, b.snapshot().messages.at(-1));
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint); assert.equal(f.requests(), 1);
  a.agent.abortRun(); await a.agent.detachActiveRun(); await a.done;
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).desired, "running");
  const c = f.attach(); await until(() => Promise.resolve(jobSnapshotSchema.safeParse(c.agent.state).data?.messages.at(-1)?.phase === "partial" || undefined), "Fresh device recovers durable prefix", 5000);
  assert.deepEqual(c.snapshot().messages.at(-1), partial);
  f.finish(); const saved = await running; assert.equal(saved.state.kind, "completed");
  await until(() => Promise.resolve(b.snapshot().messages.at(-1)?.phase === "committed" && c.snapshot().messages.at(-1)?.phase === "committed" || undefined), "Final result replaces partial on both devices", 5000);
  const final = b.snapshot().messages.at(-1); assert.ok(final);
  assert.equal(final.messageId, partial.messageId); assert.equal(final.text, f.prefix + f.rest); assert.deepEqual(final, c.snapshot().messages.at(-1));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_streams")).rows[0].n, 0);
  assert.equal(f.requests(), 1); assert.equal((await f.readCheckpoint()).ownerReceipts.length, 1);
}));

test("Interrupt after real Pi progress preserves an abandoned reply only after the recorded native process dies", { timeout: 20000 }, async t => withStreamingFixture(t, async f => {
  const a = f.attach(), running = f.start();
  await until(() => Promise.resolve(jobSnapshotSchema.safeParse(a.agent.state).data?.messages.at(-1)?.phase === "partial" || undefined), "Actual Pi progress before Interrupt", 5000);
  const partial = a.snapshot().messages.at(-1); assert.ok(partial);
  const segment = (await f.pool.query("SELECT segment_id FROM birbcrew_ts.job_model_segments")).rows[0];
  const receipt = JSON.parse(await readFile(join(f.config.directory, `${segment.segment_id}.json`), "utf8"));
  assert.equal(receipt.phase.kind, "running"); assert.equal(existsSync(`/proc/${receipt.phase.process.pid}`), true);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, { commandId: randomUUID(), action: { kind: "interrupt" } }));
  assert.equal(a.snapshot().messages.at(-1)?.phase, "partial");
  f.controller.abort(); const saved = await running; assert.equal(saved.state.kind, "abandoned");
  assert.equal(existsSync(`/proc/${receipt.phase.process.pid}`), false);
  await until(() => Promise.resolve(a.snapshot().messages.at(-1)?.phase === "abandoned" || undefined), "Confirmed abandonment reaches observer", 5000);
  assert.deepEqual(a.snapshot().messages.at(-1), { ...partial, phase: "abandoned" });
  const history = await f.store.transaction(db => f.jobs.history(db, f.key.ownerId, f.key.jobId, {}));
  const abandoned = history.events.filter(event => event.payload.kind === "message_abandoned"); assert.equal(abandoned.length, 1);
  assert.deepEqual(abandoned[0].payload, { kind: "message_abandoned", messageId: partial.messageId, text: f.prefix });
  assert.deepEqual(await f.readCheckpoint(), f.checkpoint); assert.equal(f.requests(), 1);
  const b = f.attach(f.second.bearer); await until(() => Promise.resolve(jobSnapshotSchema.safeParse(b.agent.state).data?.messages.at(-1)?.phase === "abandoned" || undefined), "New device sees retained abandoned output", 5000);
  assert.deepEqual(b.snapshot().messages.at(-1), a.snapshot().messages.at(-1));
}));
