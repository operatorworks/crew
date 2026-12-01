import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";
import { capabilitiesSchema, trustedContextCapabilityV1Schema, trustedContextEngineSchema } from "@birbcrew/client/contract";
import { integrationCapabilities } from "../../src/service/integration-api.ts";
import { MemberStore } from "../../src/service/store.ts";
import { TrustedContextStore, type TrustedApplication, type TrustedClaim, type AuthorizationPhase } from "../../src/service/trusted-context.ts";
import { runTrustedRequest } from "../../src/service/trusted-runner.ts";
import { startProvider, type ProviderScript } from "../fixtures/engines/codex/provider.mts";
import { coldApplication } from "./trusted-codex-restart-child.ts";

const database = process.env.BIRBCREW_TEST_DATABASE_URL;
if (!database) throw new Error("Set BIRBCREW_TEST_DATABASE_URL to a disposable PostgreSQL database.");
const denied = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;

async function setup(t: TestContext, options: { empty?: boolean; afterEffect?: () => Promise<void>; application?: TrustedApplication; script?: ProviderScript; poolMax?: number } = {}) {
  const pool = new Pool({ connectionString: database, max: options.poolMax ?? 12 });
  t.after(() => pool.end());
  const members = new MemberStore(pool); await members.migrate();
  await pool.query("CREATE TABLE IF NOT EXISTS birbcrew_ts.test_codex_trusted_effects (operation_id uuid PRIMARY KEY,owner_id text NOT NULL)");
  const ownerId = randomUUID();
  const member = await members.spawn({ ownerId, requestId: randomUUID(), engine: "codex", profile: "trusted-codex-fixture" });
  const key = { ownerId, conversationId: randomUUID() };
  await members.openConversation({ ...key, memberId: member.memberId });
  let executions = 0, deny: AuthorizationPhase | null = null;
  const app: TrustedApplication = options.application ?? (options.empty ? coldApplication : {
    id: "codex-recovery-fixture-v1", authorize: async input => input.ownerId === ownerId &&
      !(input.phase === deny && (deny !== "dispatch" || input.toolName !== undefined)),
    tools: [{ name: "record_effect", description: "Record an application receipt.", kind: "effect",
      inputSchema: { type: "object", additionalProperties: false, properties: { note: { type: "string", maxLength: 64 } } },
      maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 5000,
      async execute({ operationId, authority }) {
        executions++;
        await pool.query("INSERT INTO birbcrew_ts.test_codex_trusted_effects VALUES ($1,$2)", [operationId, authority.ownerId]);
        await options.afterEffect?.();
        return { receipt: operationId, scope: authority.scope };
      } }],
  });
  const store = new TrustedContextStore(pool, app);
  await store.open(key, { scope: "scope-A", version: "v1", text: "PRIVATE-SCOPE-A" });
  const requests: { prompt: string; instructions: string; messages: string }[] = [];
  const provider = await startProvider(undefined, (prompt, instructions, messages) => requests.push({ prompt, instructions, messages }), "application", undefined,
    options.script ?? (prompt => prompt === "choose" ? { kind: "call", namespace: "application", name: "record_effect", arguments: { note: "fixture" }, callId: "effect_" + randomUUID() } : undefined));
  t.after(provider.close);
  const stateDir = await mkdtemp(join(tmpdir(), "crew-codex-runner-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const profile = { engine: "codex" as const, profile: { stateDir, ownerId, memberId: member.memberId, model: "gpt-6.2-sol", baseUrl: provider.url } };
  const run = (signal = t.signal) => runTrustedRequest(store, key, profile, signal, null);
  const receipts = async () => (await pool.query("SELECT native_call_id,outcome,released,acknowledged FROM birbcrew_ts.trusted_tool_calls WHERE conversation_id=$1", [key.conversationId])).rows;
  const session = async () => (await pool.query("SELECT * FROM birbcrew_ts.trusted_sessions WHERE conversation_id=$1", [key.conversationId])).rows[0];
  return { pool, members, store, key, profile, provider, requests, stateDir, run, receipts, session,
    executions: () => executions, deny: (phase: AuthorizationPhase | null) => { deny = phase; } };
}

async function finish(store: TrustedContextStore, key: { ownerId: string; conversationId: string }) {
  for (let attempt = 0; attempt < 500; attempt++) {
    try { await store.finishRotation(key); return; }
    catch (error) { if (!denied("busy")(error)) throw error; }
    await delay(10);
  }
  throw new Error("Expected native/effect leases to drain");
}

test("Codex cold backend restores checkpoint from PostgreSQL with the same private volume", { timeout: 30_000 }, async t => {
  const f = await setup(t, { empty: true });
  const first = randomUUID(), next = randomUUID();
  await f.store.submit(f.key, first, "remember cold-private"); await f.run();
  const before = await f.session();
  await f.store.submit(f.key, next, "recall");
  const child = fork(new URL("./trusted-codex-restart-child.ts", import.meta.url), [JSON.stringify({
    ...f.key, memberId: f.profile.profile.memberId, stateDir: f.stateDir, baseUrl: f.provider.url,
  })], { execArgv: [], env: { PATH: process.env.PATH, BIRBCREW_TEST_DATABASE_URL: database }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => child.kill("SIGKILL"));
  const messages: unknown[] = []; child.on("message", message => messages.push(message));
  const [code] = await once(child, "exit");
  assert.equal(code, 0, JSON.stringify(messages));
  assert.deepEqual(z.object({ result: z.object({ requestId: z.string() }) }).parse(messages[0]), { result: { requestId: next } });
  assert.match((await f.store.result(f.key, next)).reply ?? "", /cold-private/);
  const after = await f.session();
  assert.equal(after.native_thread_id, before.native_thread_id);
  const binding = z.object({ state: z.object({ native: z.object({ state: z.object({ nativeId: z.string() }) }) }) });
  assert.equal(binding.parse(after.checkpoint).state.native.state.nativeId, binding.parse(before.checkpoint).state.native.state.nativeId);
});

test("Codex combined checkpoint and native volume loss refuses before claim", { timeout: 30_000 }, async t => {
  const f = await setup(t, { empty: true });
  await f.store.submit(f.key, randomUUID(), "remember established"); await f.run();
  await rm(f.stateDir, { recursive: true });
  await f.pool.query("UPDATE birbcrew_ts.trusted_sessions SET checkpoint=NULL WHERE conversation_id=$1", [f.key.conversationId]);
  const next = randomUUID(); await f.store.submit(f.key, next, "recall");
  const before = f.provider.requests.length;
  await assert.rejects(f.run(), error => denied("conflict")(error) && error instanceof Error && /checkpoint is missing/.test(error.message));
  assert.deepEqual(await f.store.result(f.key, next), { phase: "queued", reply: null });
  assert.equal(f.provider.requests.length, before);
  assert.equal(await f.store.recover(f.key), null);
  await f.store.invalidate(f.key, 1, { scope: "scope-A", version: "v2", text: "fresh after volume loss" });
  await finish(f.store, f.key); await f.store.releaseHeld(f.key, next, "run"); await f.run();
  assert.equal((await f.store.result(f.key, next)).phase, "completed");
});

test("Codex retired models leave queued requests unclaimed", async t => {
  const f = await setup(t, { empty: true });
  const id = randomUUID(); await f.store.submit(f.key, id, "recall");
  for (const model of ["gpt-5.4", "GPT-5.4o", "openai/gpt-5.4"]) {
    await assert.rejects(runTrustedRequest(f.store, f.key, { engine: "codex", profile: { ...f.profile.profile, model } }, t.signal, null), /Invalid Codex model route/);
    assert.deepEqual(await f.store.result(f.key, id), { phase: "queued", reply: null });
  }
  assert.deepEqual(f.provider.requests, []);
});

for (const phase of ["dispatch", "release", "output"] as const) {
  test(`Codex current ${phase} authorization retains receipt and recovery semantics`, { timeout: 30_000 }, async t => {
    let revoke = () => {};
    const f = await setup(t, { afterEffect: async () => revoke() }); const id = randomUUID();
    revoke = () => f.deny(phase);
    assert.equal(await f.store.submit(f.key, id, "choose"), 1);
    assert.equal(await f.store.submit(f.key, id, "choose"), 1);
    if (phase === "dispatch") f.deny(phase);
    await assert.rejects(f.run());
    assert.equal(f.executions(), phase === "dispatch" ? 0 : 1);
    const receipts = await f.receipts();
    assert.equal(receipts.length, phase === "dispatch" ? 0 : 1);
    if (phase !== "dispatch") {
      assert.equal(receipts[0].outcome, "completed");
      assert.equal(receipts[0].released, phase === "output");
      assert.equal(receipts[0].acknowledged, false);
    }
    f.deny(null);
    assert.deepEqual(await f.store.result(f.key, id), { phase: "running", reply: null });
    if (phase === "output") {
      const row = (await f.pool.query("SELECT token,generation FROM birbcrew_ts.trusted_requests WHERE conversation_id=$1 AND request_id=$2", [f.key.conversationId, id])).rows[0];
      const claim: TrustedClaim = { ...f.key, requestId: id, token: row.token, generation: row.generation };
      f.deny("dispatch");
      await assert.rejects(f.store.dispatch(claim, receipts[0].native_call_id, "record_effect", { note: "fixture" }, t.signal), denied("denied"));
      f.deny(null);
      assert.equal((await f.store.dispatch(claim, receipts[0].native_call_id, "record_effect", { note: "fixture" }, t.signal)).isError, false);
      await assert.rejects(f.store.dispatch(claim, receipts[0].native_call_id, "record_effect", { note: "changed" }, t.signal), denied("conflict"));
      assert.equal(f.executions(), 1);
    }
    const recovered = await f.store.recover(f.key); assert.ok(recovered);
    assert.equal(recovered.outcome, "uncertain"); assert.equal(f.executions(), phase === "dispatch" ? 0 : 1);
    assert.deepEqual(await f.store.recover(f.key, id), recovered);
    await finish(f.store, f.key);
    const next = randomUUID(); await f.store.submit(f.key, next, "recall"); await f.run();
    assert.equal((await f.store.result(f.key, next)).phase, "completed");
  });
}

test("Codex uncertain persisted call identity never re-executes the effect", { timeout: 30_000 }, async t => {
  const f = await setup(t, { afterEffect: async () => { throw new Error("Fixture effect outcome was lost"); } });
  const id = randomUUID(); await f.store.submit(f.key, id, "choose");
  await assert.rejects(f.run());
  const [receipt] = await f.receipts(); assert.equal(receipt.outcome, "uncertain");
  const row = (await f.pool.query("SELECT token,generation FROM birbcrew_ts.trusted_requests WHERE conversation_id=$1 AND request_id=$2", [f.key.conversationId, id])).rows[0];
  const claim: TrustedClaim = { ...f.key, requestId: id, token: row.token, generation: row.generation };
  await assert.rejects(f.store.dispatch(claim, receipt.native_call_id, "record_effect", { note: "fixture" }, t.signal), denied("uncertain"));
  assert.equal(f.executions(), 1);
  const recovered = await f.store.recover(f.key); assert.ok(recovered);
  assert.equal(recovered.receipts[0].outcome, "uncertain");
  assert.equal(recovered.receipts[0].released, false);
  await finish(f.store, f.key);
  const next = randomUUID(); await f.store.submit(f.key, next, "recall"); await f.run();
  assert.equal((await f.store.result(f.key, next)).phase, "completed");
  assert.equal(f.executions(), 1);
});

test("Codex context invalidation fences an in-flight effect and next session sees only replacement context", { timeout: 30_000 }, async t => {
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(r => { entered = r; });
  const blocked = new Promise<void>(r => { release = r; });
  t.after(() => release());
  const f = await setup(t, { afterEffect: async () => { entered(); await blocked; } });
  const id = randomUUID(), next = randomUUID();
  await f.store.submit(f.key, id, "choose"); await f.store.submit(f.key, next, "recall");
  const outcome = assert.rejects(f.run()); await reached;
  const old = await f.session();
  await f.store.invalidate(f.key, 1, { scope: "scope-B", version: "v2", text: "PRIVATE-SCOPE-B" });
  await assert.rejects(f.store.finishRotation(f.key), denied("busy"));
  release(); await outcome; await finish(f.store, f.key);
  const before = f.requests.length;
  await f.store.releaseHeld(f.key, next, "run"); await f.run();
  assert.equal(f.executions(), 1);
  assert.equal((await f.store.result(f.key, id)).phase, "cancelled");
  const requests = f.requests.slice(before); assert.ok(requests.length);
  assert.ok(requests.every(row => !JSON.stringify(row).includes("PRIVATE-SCOPE-A")));
  assert.ok(requests.some(row => row.instructions.includes("PRIVATE-SCOPE-B")));
  const current = await f.session(); assert.notEqual(current.native_thread_id, old.native_thread_id);
  await f.store.invalidate(f.key, 2, { scope: "scope-B", version: "v3", text: "erase" });
  const locations = await f.store.nativeStateForDeletion(f.key);
  assert.ok(locations.generations.some(g => g.threadId === old.native_thread_id));
  assert.ok(locations.generations.some(g => g.threadId === current.native_thread_id));
  await finish(f.store, f.key);
  await f.store.invalidate(f.key, 3, { scope: "scope-B", version: "v4", text: "erase" });
  await f.store.erase(f.key);
  await assert.rejects(f.store.submit(f.key, randomUUID(), "recall"), denied("stale"));
  await assert.rejects(f.store.begin(f.key), denied("stale"));
});

test("Codex cancellation recovers an interrupted native turn and releases held work without replay", { timeout: 30_000 }, async t => {
  const controller = new AbortController(); t.after(() => controller.abort());
  const f = await setup(t, { empty: true });
  const id = randomUUID(), next = randomUUID();
  await f.store.submit(f.key, id, "wait"); await f.store.submit(f.key, next, "recall");
  const outcome = assert.rejects(f.run(AbortSignal.any([t.signal, controller.signal])));
  for (let attempt = 0; !f.requests.some(r => r.prompt === "wait"); attempt++) {
    if (attempt > 500) throw new Error("Native turn did not start"); await delay(10);
  }
  controller.abort(); await outcome;
  await assert.rejects(f.store.begin(f.key), denied("busy"));
  const recovered = await f.store.recover(f.key); assert.ok(recovered);
  assert.deepEqual(recovered.receipts, []);
  await finish(f.store, f.key); await f.store.releaseHeld(f.key, next, "run"); await f.run();
  assert.equal((await f.store.result(f.key, next)).phase, "completed");
  assert.equal(f.executions(), 0);
});

test("Codex real app-server accepts the public 64-KiB context bound", { timeout: 30_000 }, async t => {
  const f = await setup(t, { empty: true });
  const marker = "CONTEXT-BOUNDARY!";
  const text = "X".repeat(65_536 - Buffer.byteLength(marker)) + marker;
  assert.equal(Buffer.byteLength(text), 65_536);
  await f.store.invalidate(f.key, 1, { scope: "scope-A", version: "v2", text }); await finish(f.store, f.key);
  await f.store.submit(f.key, randomUUID(), "recall"); await f.run();
  assert.ok(f.requests.some(row => row.instructions.includes(text)));
});

test("trusted engine reporting agrees with admission before any durable request", { timeout: 15_000 }, async t => {
  const f = await setup(t, { empty: true });
  const report = trustedContextCapabilityV1Schema.parse(capabilitiesSchema.parse(integrationCapabilities).trustedContext);
  assert.deepEqual(report.engines, trustedContextEngineSchema.options);
  assert.equal(report.codex.toolResultDelivery, "unknown");
  for (const engine of ["cursor", "opencode"] as const) {
    const member = await f.members.spawn({ ownerId: f.key.ownerId, requestId: randomUUID(), engine, profile: "unsupported-trusted" });
    const key = { ownerId: f.key.ownerId, conversationId: randomUUID() };
    await f.members.openConversation({ ...key, memberId: member.memberId });
    await assert.rejects(f.store.open(key, { scope: "scope", version: "v1", text: "private" }), denied("denied"));
    assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.trusted_sessions WHERE conversation_id=$1", [key.conversationId])).rowCount, 0);
    assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.trusted_requests WHERE conversation_id=$1", [key.conversationId])).rowCount, 0);
  }
});

test("Codex wrong-member profile cannot claim or rotate an established conversation", { timeout: 20_000 }, async t => {
  const f = await setup(t, { empty: true });
  await f.store.submit(f.key, randomUUID(), "remember original-thread"); await f.run();
  const before = await f.session();
  const next = randomUUID(); await f.store.submit(f.key, next, "recall");
  await assert.rejects(runTrustedRequest(f.store, f.key, { engine: "codex", profile: { ...f.profile.profile, memberId: randomUUID() } }, t.signal, null));
  assert.deepEqual(await f.store.result(f.key, next), { phase: "queued", reply: null });
  await f.run();
  assert.match((await f.store.result(f.key, next)).reply ?? "", /original-thread/);
  assert.equal((await f.session()).native_thread_id, before.native_thread_id);
});

test("Codex batch continuation rechecks release after a later tool revokes an earlier result", { timeout: 20_000 }, async t => {
  let revoked = false;
  const declaration = { description: "Fixture application read.", kind: "read" as const,
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 5000 };
  const application: TrustedApplication = {
    id: "codex-batch-release-v1",
    authorize: async input => !(revoked && input.phase === "release" && input.toolName === "read_secret"),
    tools: [
      { ...declaration, name: "read_secret", execute: async () => "PRIVATE-BATCH-RESULT" },
      { ...declaration, name: "revoke_secret", execute: async () => { revoked = true; return "revoked"; } },
    ],
  };
  const f = await setup(t, { application, script: prompt => prompt === "choose" ? { kind: "calls", calls: [
    { name: "read_secret", namespace: "application", arguments: {}, callId: "first" },
    { name: "revoke_secret", namespace: "application", arguments: {}, callId: "second" },
  ] } : undefined });
  await f.store.submit(f.key, randomUUID(), "choose");
  await assert.rejects(f.run());
  assert.equal(revoked, true);
  const receipts = (await f.pool.query("SELECT outcome,released,acknowledged FROM birbcrew_ts.trusted_tool_calls WHERE conversation_id=$1 ORDER BY native_call_id", [f.key.conversationId])).rows;
  assert.deepEqual(receipts, [0, 1].map(() => ({ outcome: "completed", released: false, acknowledged: false })));
  assert.ok(!JSON.stringify(f.provider.requests).includes("PRIVATE-BATCH-RESULT"));
});

test("configured Codex alias retains usage attribution without an operator price", { timeout: 20_000 }, async t => {
  const f = await setup(t, { empty: true });
  const model = "opaque/provider:usage-route";
  const requestId = randomUUID();
  await f.store.submit(f.key, requestId, "recall");
  await runTrustedRequest(f.store, f.key, { engine: "codex", profile: { ...f.profile.profile, model } }, t.signal, new Map());
  const { rows } = await f.pool.query("SELECT model,estimated_cost_usd FROM birbcrew_ts.usage_ledger WHERE conversation_id=$1", [f.key.conversationId]);
  assert.deepEqual(rows, [{ model, estimated_cost_usd: null }]);
});

test("Codex rotation between release admission and local native handoff withholds results", { timeout: 20_000 }, async t => {
  const f = await setup(t);
  const release = f.store.recheckRelease.bind(f.store);
  f.store.recheckRelease = async (...args) => {
    await release(...args);
    await f.store.invalidate(f.key, 1, { scope: "scope-B", version: "v2", text: "rotated" });
  };
  await f.store.submit(f.key, randomUUID(), "choose");
  await assert.rejects(f.run());
  assert.ok(!f.provider.requests.flat().some(item => item.type === "function_call_output"), "old generation sent its result after rotation");
  assert.deepEqual((await f.receipts()).map(({ outcome, released, acknowledged }) => ({ outcome, released, acknowledged })),
    [{ outcome: "completed", released: true, acknowledged: false }], "release authorization is historical knowledge, never a native handoff attestation");
});

test("Codex deferred release retains the registered tool deadline", { timeout: 20_000 }, async t => {
  let releases = 0;
  const application: TrustedApplication = { id: "deadline-release", authorize: async authority => {
    if (authority.phase === "release" && ++releases === 2) await delay(100);
    return true;
  }, tools: [{ name: "read_fixture", description: "Read fixture", kind: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 50,
    execute: async () => "private" }] };
  const f = await setup(t, { application, script: () => ({ kind: "call", namespace: "application", name: "read_fixture", arguments: {}, callId: "deadline" }) });
  await f.store.submit(f.key, randomUUID(), "choose");
  await assert.rejects(f.run());
  assert.equal(releases, 2);
  assert.deepEqual(await f.receipts().then(rows => rows.map(({ outcome, released, acknowledged }) => ({ outcome, released, acknowledged }))),
    [{ outcome: "completed", released: false, acknowledged: false }]);
  assert.ok(!f.provider.requests.flat().some(item => item.type === "function_call_output"));
});

test("Codex cancellation releases the native lease while account authorization is stalled", { timeout: 10_000 }, async t => {
  const f = await setup(t, { empty: true });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const controller = new AbortController();
  await f.store.submit(f.key, randomUUID(), "recall");
  const running = runTrustedRequest(f.store, f.key, { engine: "codex", profile: { ...f.profile.profile, apiKey: "fixture", authorize: async () => { entered(); await stalled; } } }, controller.signal, null);
  const failed = assert.rejects(running);
  try {
    await started; controller.abort();
    await Promise.race([failed, delay(500).then(() => { throw new Error("authorization held the cancelled native lease"); })]);
    assert.ok(await f.store.recover(f.key));
    assert.deepEqual(f.provider.requests, []);
  } finally { release(); await failed; }
});

test("Codex transports the full context bound with quotes, backslashes and newlines", { timeout: 20_000 }, async t => {
  const f = await setup(t, { empty: true });
  const context = '"\\\n'.repeat(21845) + "!";
  assert.equal(Buffer.byteLength(context), 65536);
  await f.store.invalidate(f.key, 1, { scope: "scope-A", version: "escaped", text: context }); await finish(f.store, f.key);
  await f.store.submit(f.key, randomUUID(), "recall"); await f.run();
  const content = f.provider.requests.flat().filter(item => item.role === "developer" || item.role === "system")
    .flatMap(item => z.array(z.object({ text: z.string() })).safeParse(item.content).data ?? []);
  assert.ok(content.some(part => part.text.includes(context)));
});

test("Codex sequential calls each retain their own execution deadline", { timeout: 15_000 }, async t => {
  const declaration = { description: "Read fixture", kind: "read" as const, inputSchema: { type: "object", properties: {}, additionalProperties: false },
    maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 1000, execute: async () => { await delay(600); return "ok"; } };
  const application: TrustedApplication = { id: "independent-deadlines", authorize: async () => true,
    tools: [{ ...declaration, name: "read_one" }, { ...declaration, name: "read_two" }] };
  const f = await setup(t, { application, script: () => ({ kind: "calls", calls: ["read_one", "read_two"].map(name => ({ name, namespace: "application", arguments: {}, callId: name })) }) });
  await f.store.submit(f.key, randomUUID(), "choose"); await f.run();
  assert.deepEqual((await f.receipts()).map(({ outcome, released }) => ({ outcome, released })), [0, 1].map(() => ({ outcome: "completed", released: true })));
});

for (const fault of ["deadline", "revocation"] as const) test(`Codex rechecks ${fault} at the local result write`, { timeout: 15_000 }, async t => {
  let revoked = false, released = false;
  const application: TrustedApplication = { id: "handoff-" + fault, authorize: async authority => authority.phase !== "release" || !revoked,
    tools: [{ name: "read_fixture", description: "Read fixture", kind: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 200, execute: async () => "private" }] };
  const f = await setup(t, { application, script: () => ({ kind: "call", name: "read_fixture", namespace: "application", arguments: {}, callId: "read" }) });
  const check = f.store.recheckRelease.bind(f.store); f.store.recheckRelease = async (...args) => { await check(...args); released = true; };
  const write = f.store.writeNative.bind(f.store); f.store.writeNative = async (...args) => {
    if (released) { if (fault === "deadline") await delay(300); else revoked = true; }
    return write(...args);
  };
  await f.store.submit(f.key, randomUUID(), "choose"); await assert.rejects(f.run());
  assert.ok(released); assert.ok(!f.provider.requests.flat().some(item => item.type === "function_call_output"));
});

test("Codex tool release budget does not bound the following model response", { timeout: 15_000 }, async t => {
  const application: TrustedApplication = { id: "model-after-release", authorize: async () => true,
    tools: [{ name: "read_fixture", description: "Read fixture", kind: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 200, execute: async () => "private" }] };
  const f = await setup(t, { application, script: () => ({ kind: "call", name: "read_fixture", namespace: "application", arguments: {}, callId: "read", replyDelayMs: 400 }) });
  const requestId = randomUUID(); await f.store.submit(f.key, requestId, "choose"); await f.run();
  assert.equal((await f.store.result(f.key, requestId)).phase, "completed");
});

test("Codex batch release budget interrupts a stalled policy callback", { timeout: 10_000 }, async t => {
  let releases = 0, entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const application: TrustedApplication = { id: "stalled-release-policy", authorize: async authority => {
    if (authority.phase === "release" && ++releases === 2) { entered(); await stalled; }
    return true;
  }, tools: [{ name: "read_fixture", description: "Read fixture", kind: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false },
    maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 200, execute: async () => "private" }] };
  const f = await setup(t, { application, script: () => ({ kind: "call", name: "read_fixture", namespace: "application", arguments: {}, callId: "read" }) });
  await f.store.submit(f.key, randomUUID(), "choose"); const failed = assert.rejects(f.run());
  try { await reached; const started = performance.now(); await failed;
    assert.ok(performance.now() - started < 2000, "release waited for a stalled policy beyond its budget");
    assert.ok(await f.store.recover(f.key));
    assert.ok(!f.provider.requests.flat().some(item => item.type === "function_call_output"));
  } finally { release(); await failed; }
});

for (const stage of ["release", "write"] as const) test(`Codex ${stage} budget cancels waiting for the generation row lock`, { timeout: 10_000 }, async t => {
  const application: TrustedApplication = { id: "row-lock-" + stage, authorize: async () => true,
    tools: [{ name: "read_fixture", description: "Read fixture", kind: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 200, execute: async () => "private" }] };
  const f = await setup(t, { application, script: () => ({ kind: "call", name: "read_fixture", namespace: "application", arguments: {}, callId: "read" }) });
  const blocker = await f.pool.connect(); let reached!: () => void, ready = false;
  const blocked = new Promise<void>(resolve => { reached = resolve; });
  const lock = async () => { await blocker.query("BEGIN"); await blocker.query("SELECT 1 FROM birbcrew_ts.trusted_sessions WHERE conversation_id=$1 FOR UPDATE", [f.key.conversationId]); reached(); };
  const check = f.store.recheckRelease.bind(f.store); f.store.recheckRelease = async (...args) => { if (stage === "release") await lock(); await check(...args); ready = true; };
  const write = f.store.writeNative.bind(f.store); f.store.writeNative = async (...args) => { if (stage === "write" && ready) await lock(); return write(...args); };
  await f.store.submit(f.key, randomUUID(), "choose"); const failed = assert.rejects(f.run());
  try { await blocked; await Promise.race([failed, delay(1500).then(() => { throw new Error("native lease stayed blocked after release deadline"); })]);
    assert.ok(!f.provider.requests.flat().some(item => item.type === "function_call_output"));
  } finally { await blocker.query("ROLLBACK"); blocker.release(); await failed; }
});

test("Codex release cancellation does not wait for a full control pool", { timeout: 5000 }, async t => {
  const f = await setup(t, { empty: true, poolMax: 1 });
  await f.store.submit(f.key, randomUUID(), "recall"); const start = await f.store.begin(f.key); assert.ok(start);
  const blocker = await f.pool.connect(); const failed = assert.rejects(f.store.recheckRelease(start.claim, [], AbortSignal.timeout(50)));
  try { await Promise.race([failed, delay(500).then(() => { throw new Error("cancelled release still waits for pool admission"); })]); }
  finally { blocker.release(); await failed; }
});

for (const followup of ["registered", "undeclared"] as const) test(`a late ${followup} model tool uses the native router after release`, { timeout: 15_000 }, async t => {
  let turn = 0;
  const application: TrustedApplication = { id: "late-undeclared", authorize: async () => true,
    tools: [{ name: "read_fixture", description: "Read fixture", kind: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 200, execute: async () => "private" }] };
  const f = await setup(t, { application, script: () => {
    turn++;
    return turn === 1 ? { kind: "call", name: "read_fixture", namespace: "application", arguments: {}, callId: "read" } :
      turn === 2 ? { kind: "forced-call", name: followup === "registered" ? "read_fixture" : "undeclared_late", namespace: "application", arguments: {}, callId: "late", delayMs: 400 } : undefined;
  } });
  let guardedWrites = 0; const write = f.store.writeNative.bind(f.store);
  f.store.writeNative = (...args) => { if (args[3]?.length) guardedWrites++; return write(...args); };
  const requestId = randomUUID(); await f.store.submit(f.key, requestId, "choose"); await f.run();
  const result = await f.store.result(f.key, requestId);
  assert.equal(result.phase, "completed"); assert.match(result.reply ?? "", followup === "registered" ? /private/ : /unsupported call/);
  assert.equal(guardedWrites, followup === "registered" ? 2 : 1, "only registered result frames used the guard");
});

test("a cancelled local write retains its generation lock until cleanup settles", { timeout: 5000 }, async t => {
  const f = await setup(t, { empty: true });
  await f.store.submit(f.key, randomUUID(), "recall"); const start = await f.store.begin(f.key); assert.ok(start);
  let entered!: () => void, aborted!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const stopping = new Promise<void>(resolve => { aborted = resolve; });
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  const controller = new AbortController();
  const failed = assert.rejects(f.store.writeNative(start.claim, async signal => {
    entered(); await new Promise<void>(resolve => signal.addEventListener("abort", () => { aborted(); resolve(); }, { once: true }));
    await cleanup; throw signal.reason;
  }, controller.signal));
  try { await started; controller.abort(); await stopping;
    await assert.rejects(f.pool.query("SELECT 1 FROM birbcrew_ts.trusted_sessions WHERE conversation_id=$1 FOR UPDATE NOWAIT", [f.key.conversationId]),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "55P03");
  } finally { finish(); await failed; }
});

for (const mode of ["control", "lease"] as const) test(`${mode} connection loss does not crash the worker`, { timeout: 10_000 }, async t => {
  const child = fork(new URL("./trusted-control-loss-child.ts", import.meta.url), [mode], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  t.after(() => child.kill("SIGKILL"));
  const messages: unknown[] = []; child.on("message", message => messages.push(message));
  const [code] = await once(child, "exit");
  assert.equal(code, 0); assert.deepEqual(messages, [mode === "lease" ? {kind:"lease-loss",workerSurvived:true} : { kind: "control-loss", readerReaped: true }]);
});

test("the execution deadline releases an in-dispatch policy lock before invalidation", { timeout: 10_000 }, async t => {
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const application: TrustedApplication = { id: "dispatch-release-budget", authorize: async authority => {
    if (authority.phase === "release") { entered(); await blocked; }
    return true;
  }, tools: [{ name: "read_fixture", description: "Read fixture", kind: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false },
    maxArgumentBytes: 512, maxResultBytes: 1024, deadlineMs: 200, execute: async () => "private" }] };
  const f = await setup(t, { application, script: () => ({ kind: "call", name: "read_fixture", namespace: "application", arguments: {}, callId: "read" }) });
  await f.store.submit(f.key, randomUUID(), "choose"); const failed = assert.rejects(f.run());
  try { await reached; await failed;
    await Promise.race([f.store.invalidate(f.key, 1, { scope: "scope-B", version: "v2", text: "rotated" }),
      delay(500).then(() => { throw new Error("expired release policy retained the generation lock"); })]);
  } finally { release(); await failed; }
});

for (const stage of ["claim", "commit"] as const) test(`cancellation interrupts ${stage} authorization before publication`, {timeout:15000}, async t => {
  let reached!:()=>void, finish!:()=>void, block=false;
  const entered=new Promise<void>(resolve=>{reached=resolve}), pending=new Promise<void>(resolve=>{finish=resolve});
  const application:TrustedApplication={id:"cancel-"+stage,tools:[],authorize:async authority=>{
    if(block && authority.phase===(stage==="claim"?"dispatch":"output")){reached();await pending;} return true;
  }};
  const f=await setup(t,{application});const requestId=randomUUID();await f.store.submit(f.key,requestId,"remember private");block=true;
  const controller=new AbortController();const failed=assert.rejects(f.run(controller.signal));
  try {await entered;controller.abort();await Promise.race([failed,delay(1000).then(()=>{throw new Error("cancelled authorization stayed pending")})]);
    const {rows:[request]}=await f.pool.query("SELECT phase,reply FROM birbcrew_ts.trusted_requests WHERE conversation_id=$1 AND request_id=$2",[f.key.conversationId,requestId]);
    assert.equal(request.phase,stage==="claim"?"queued":"running");assert.equal(request.reply,null);
  } finally {finish();await failed;}
});

test("cancelled receipt update releases an already-held generation lock",{timeout:10000},async t=>{
  const f=await setup(t);await f.store.submit(f.key,randomUUID(),"choose");const start=await f.store.begin(f.key);assert.ok(start);
  await f.store.dispatch(start.claim,"receipt","record_effect",{note:"fixture"},t.signal,"deferred");
  const blocker=await f.pool.connect();await blocker.query("BEGIN");await blocker.query("SELECT 1 FROM birbcrew_ts.trusted_tool_calls WHERE conversation_id=$1 FOR UPDATE",[f.key.conversationId]);
  try {await assert.rejects(f.store.recheckRelease(start.claim,[{nativeCallId:"receipt",toolName:"record_effect",args:{note:"fixture"}}],AbortSignal.timeout(100)));
    const limit=Date.now()+1000;while(true){try {await f.pool.query("SELECT 1 FROM birbcrew_ts.trusted_sessions WHERE conversation_id=$1 FOR UPDATE NOWAIT",[f.key.conversationId]);break;}
      catch(error){if(!denied("55P03")(error)||Date.now()>limit)throw error;await delay(20);}}
  } finally {await blocker.query("ROLLBACK");blocker.release();}
});

for (const phase of ["dispatch","release"] as const) test(`control loss cancels stalled ${phase} authorization`,{timeout:10000},async t=>{
  let entered!:()=>void,finish!:()=>void;
  const reached=new Promise<void>(r=>{entered=r}),pending=new Promise<void>(r=>{finish=r});
  const application:TrustedApplication={id:"lost-policy-"+phase,authorize:async authority=>{if(authority.phase===phase&&authority.toolName){entered();await pending;}return true;},
    tools:[{name:"read_fixture",description:"Read fixture",kind:"read",inputSchema:{type:"object",properties:{},additionalProperties:false},maxArgumentBytes:512,maxResultBytes:1024,deadlineMs:5000,execute:async()=>"fixture"}]};
  const f=await setup(t,{application});await f.store.submit(f.key,randomUUID(),"choose");const start=await f.store.begin(f.key);assert.ok(start);
  const failed=assert.rejects(f.store.dispatch(start.claim,"lost-policy","read_fixture",{},AbortSignal.timeout(5000),"deferred"));
  try {await reached;
    const observer=await f.pool.connect();await observer.query("BEGIN");
    const {rows:[{pid:observerPid}]}=await observer.query<{pid:number}>("SELECT pg_backend_pid() AS pid");
    const waiting=observer.query("SELECT 1 FROM birbcrew_ts.trusted_sessions WHERE conversation_id=$1 FOR UPDATE",[f.key.conversationId]);
    try {
      let owner:number|undefined;
      for(let attempt=0;attempt<100&&!owner;attempt++){owner=(await f.pool.query<{pid:number}>("SELECT unnest(pg_blocking_pids($1)) AS pid",[observerPid])).rows[0]?.pid;if(!owner)await delay(10);}
      assert.ok(owner);await f.pool.query("SELECT pg_terminate_backend($1)",[owner]);
      await Promise.race([failed,delay(1000).then(()=>{throw new Error("control loss waited for policy timeout");})]);
    } finally {finish();await waiting;await observer.query("ROLLBACK");observer.release();}

  } finally {finish();await failed;}
});
