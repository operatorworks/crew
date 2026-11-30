import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { codexApplicationToolContinuation, runCodexTurn } from "../../src/service/codex.ts";
import { runTrustedNativeTurn, type TrustedNativeInput, type TrustedNativeTool } from "../../src/service/trusted-native.ts";
import { startProvider, type ProviderScript } from "../fixtures/engines/codex/provider.mts";

const tool: TrustedNativeTool = {
  name: "lookup_context", description: "Read the application context.",
  inputSchema: { type: "object", additionalProperties: false, properties: {} },
  maxArgumentBytes: 1024, maxResultBytes: 4096, deadlineMs: 5000,
};
const catalog = z.array(z.object({ type: z.literal("namespace"), name: z.literal("application"),
  tools: z.array(z.object({ name: z.string() })) }));

async function fixture(t: TestContext, script?: ProviderScript) {
  const provider = await startProvider(undefined, undefined, "application", undefined, script);
  t.after(provider.close);
  const stateDir = await mkdtemp(join(tmpdir(), "crew-trusted-codex-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const profile = { engine: "codex" as const, profile: {
    stateDir, ownerId: "fixture-owner", memberId: randomUUID(), model: "gpt-6.2-sol", baseUrl: provider.url,
    apiKey: "FIXTURE-CREDENTIAL-SENTINEL", authorize: async () => {},
  } };
  const calls: { id: string; name: string; args: unknown }[] = [];
  const acknowledgements: unknown[] = [];
  const input: TrustedNativeInput = {
    engine: "codex", threadId: randomUUID(), runId: randomUUID(), text: "remember private-context",
    context: "PRIVATE-A", binding: "owner/scope-a/version-1/generation-1", checkpoint: null,
    signal: t.signal, tools: [tool],
    async dispatch(call) { calls.push({ id: call.nativeCallId, name: call.toolName, args: call.args });
      return { text: "application-result", isError: false }; },
    onToolDelivered(call) { acknowledgements.push(call); },
  };
  return { provider, profile, input, calls, acknowledgements,
    run: (overrides: Partial<TrustedNativeInput> = {}) => runTrustedNativeTurn({ ...input, ...overrides }, profile) };
}

for (const empty of [true, false]) {
  test(`Codex application catalog ${empty ? "empty" : "registered"} remains isolated on restore`, { timeout: 30_000 }, async t => {
    const script: ProviderScript = prompt => prompt === "choose" ? { kind: "call", namespace: "application",
      name: tool.name, arguments: {}, callId: "call_" + randomUUID() } : undefined;
    const f = await fixture(t, script);
    const tools = empty ? [] : [tool];
    const first = await f.run({ tools });
    const next = await f.run({ tools, runId: randomUUID(), text: empty ? "recall" : "choose", checkpoint: first.checkpoint });
    assert.match(next.text, empty ? /private-context/ : /application-result/);
    for (const surface of f.provider.toolSurfaces) {
      assert.deepEqual(catalog.parse(surface).flatMap(ns => ns.tools.map(t => t.name)), empty ? [] : [tool.name]);
    }
    assert.equal(f.calls.length, empty ? 0 : 1);
    if (!empty) {
      assert.equal(f.calls[0].name, tool.name);
      assert.ok(Buffer.byteLength(f.calls[0].id) <= 256);
    }
    assert.deepEqual(f.acknowledgements, []);
    assert.ok(!JSON.stringify({ first, next, calls: f.calls, requests: f.provider.requests }).includes("FIXTURE-CREDENTIAL-SENTINEL"));
  });
}

test("Codex namespaced application calls never take the member built-in fallback", { timeout: 30_000 }, async t => {
    const name = "request_user_input";
    const f = await fixture(t, () => ({ kind: "call", namespace: "application", name, arguments: {}, callId: "application" }));
    const result = await f.run({ tools: [{ ...tool, name }], text: "choose" });
    assert.match(result.text, /application-result/);
    assert.deepEqual(f.calls.map(call => call.name), [name]);
    for (const surface of f.provider.toolSurfaces) {
      const summary = z.array(z.object({ type: z.string(), name: z.string().optional(),
        tools: z.array(z.object({ name: z.string() })).optional() })).parse(surface);
      assert.doesNotThrow(() => catalog.parse(surface), JSON.stringify(summary));
    }
    assert.deepEqual(f.acknowledgements, []);
});

const nativeAttempts: { name: string; namespace?: string; arguments: Record<string, unknown> }[] = [
  { name: "shell_command", arguments: { command: "printf CREW_NATIVE_CANARY" } },
  { name: "exec_command", arguments: { cmd: "printf CREW_NATIVE_CANARY" } },
  { name: "update_plan", arguments: { plan: [{ step: "CREW_NATIVE_CANARY", status: "in_progress" }] } },
  { name: "view_image", arguments: { path: "/no-such-CREW_NATIVE_CANARY.png" } },
  { name: "request_user_input", arguments: { questions: [{ id: "q", header: "Canary", question: "CREW_NATIVE_CANARY?",
    options: [{ label: "Yes", description: "Yes" }, { label: "No", description: "No" }] }] } },
  { namespace: "functions", name: "wait", arguments: { cell_id: "fixture", yield_time_ms: 1 } },
  { namespace: "clock", name: "curr_time", arguments: {} },
  { name: "write_stdin", arguments: { session_id: 1, chars: "", yield_time_ms: 1 } },
  { namespace: "clock", name: "sleep", arguments: { duration_ms: 1 } },
  { namespace: "collaboration", name: "spawn_agent", arguments: { task_name: "canary", message: "CREW_NATIVE_CANARY" } },
];
for (const empty of [true, false]) {
  test(`Codex refuses forced native calls with ${empty ? "empty" : "nonempty"} catalog, including restore`, { timeout: 60_000 }, async t => {
    let attempt = nativeAttempts[0];
    const f = await fixture(t, prompt => prompt === "choose" ? { kind: "call", ...attempt, callId: "native_" + (attempt.namespace ?? "") + "_" + attempt.name } : undefined);
    let checkpoint: unknown = null;
    for (const candidate of nativeAttempts) {
      attempt = candidate;
      const result = await f.run({ tools: empty ? [] : [tool], text: "choose", runId: randomUUID(), checkpoint });
      const refusals = ["unsupported call: " + candidate.name,
        "unsupported call: " + (candidate.namespace ?? "") + candidate.name];
      assert.ok(refusals.some(value => result.text === "settled " + JSON.stringify(value)), result.text);
      assert.ok(!result.text.includes("CREW_NATIVE_CANARY"));
      checkpoint = result.checkpoint;
    }
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.acknowledgements, []);
    for (const surface of f.provider.toolSurfaces) {
      assert.deepEqual(catalog.parse(surface).flatMap(ns => ns.tools.map(t => t.name)), empty ? [] : [tool.name]);
    }
    const outputs = f.provider.requests.flatMap(items => items.filter(i => i.type === "function_call_output"));
    for (const attempt of nativeAttempts) assert.ok(outputs.some(i => i.call_id === "native_" + (attempt.namespace ?? "") + "_" + attempt.name &&
      (i.output === "unsupported call: " + attempt.name || i.output === "unsupported call: " + (attempt.namespace ?? "") + attempt.name)));
  });
}

for (const empty of [true, false]) test(`Codex refuses native freeform patching with ${empty ? "empty" : "registered"} catalog`, { timeout: 20_000 }, async t => {
  const f = await fixture(t, () => ({ kind: "custom-call", name: "apply_patch", callId: "patch",
    input: "*** Begin Patch\n*** Add File: CREW_NATIVE_CANARY\n+forbidden\n*** End Patch" }));
  const result = await f.run({ text: "choose", tools: empty ? [] : [tool] });
  assert.match(result.text, /unsupported custom tool call: apply_patch/);
  assert.ok(!result.text.includes("CREW_NATIVE_CANARY"));
  assert.deepEqual(f.calls, []);
});

test("Codex native router refuses undeclared application calls before dispatch", { timeout: 20_000 }, async t => {
  const f = await fixture(t, () => ({ kind: "call", name: "undeclared_tool", namespace: "application", arguments: {}, callId: "missing" }));
  const result = await f.run({ text: "choose" });
  assert.match(result.text, /unsupported call/);
  assert.deepEqual(f.calls, []);
});

test("Codex refuses changed, unsupported, missing and tampered checkpoints", { timeout: 45_000 }, async t => {
  const f = await fixture(t);
  const first = await f.run();
  const before = f.provider.requests.length;
  for (const overrides of [
    { context: "PRIVATE-B" }, { binding: "different" }, { tools: [] },
    { tools: [{ ...tool, description: "Different policy" }] },
  ]) await assert.rejects(f.run({ ...overrides, runId: randomUUID(), checkpoint: first.checkpoint }), /scope or capabilities/);
  const unsupported = structuredClone(first.checkpoint);
  unsupported.state = { version: 1, engine: "codex", state: { rollout: "legacy" } };
  await assert.rejects(f.run({ checkpoint: unsupported, runId: randomUUID() }), /Unsupported trusted Codex checkpoint/);
  const policy = z.object({ policyDigest: z.string() }).passthrough().parse(first.checkpoint.state);
  await assert.rejects(f.run({ checkpoint: { ...first.checkpoint, state: { ...policy, policyDigest: "0".repeat(64) } }, runId: randomUUID() }), /scope or policy/);
  const nullFingerprint = structuredClone(first.checkpoint);
  const nativeState = z.object({ native: z.object({ state: z.record(z.string(), z.unknown()) }).passthrough() }).passthrough().parse(nullFingerprint.state);
  nativeState.native.state.fingerprint = null;
  nullFingerprint.state = z.json().parse(nativeState);
  await assert.rejects(f.run({ checkpoint: nullFingerprint, runId: randomUUID() }), /Unsupported trusted Codex checkpoint/);
  await assert.rejects(f.run({ runId: randomUUID() }), /storage is missing or already exists/);
  await assert.rejects(runTrustedNativeTurn({ ...f.input, checkpoint: first.checkpoint, runId: randomUUID() },
    { ...f.profile, profile: { ...f.profile.profile, ownerId: "another-owner" } }), /identity mismatch/);
  assert.equal(f.provider.requests.length, before);
  const root = join(f.profile.profile.stateDir, "codex");
  async function rollout(directory: string): Promise<string | undefined> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { const found = await rollout(path); if (found) return found; }
      else if (entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) return path;
    }
  }
  const history = await rollout(root); assert.ok(history);
  await writeFile(history, await readFile(history, "utf8") + "\n", "utf8");
  await assert.rejects(f.run({ checkpoint: first.checkpoint, runId: randomUUID() }), /Codex native turn failed/);
  await rm(root, { recursive: true });
  await assert.rejects(f.run({ checkpoint: first.checkpoint, runId: randomUUID() }), /storage is missing or already exists/);
});

test("Codex retired or invalid model profiles fail before native launch or credential resolution", async t => {
  const f = await fixture(t);
  let authorized = 0;
  for (const model of ["chatgpt-5.4", "openai/chatgpt-5.4", "openai.gpt-5.4", "azure/openai.gpt-5.4", "openai@gpt-5.4", "deployment gpt-5.4", "gpt-5.4", "GPT-5.4-mini", "openai/gpt-5.4", "x:gpt-5.4:latest", " gpt-6.2-sol", "bad\nmodel"]) {
    await assert.rejects(runTrustedNativeTurn(f.input, { engine: "codex", profile: {
      ...f.profile.profile, model, authorize: async () => { authorized++; },
    } }), /Invalid Codex model route/);
    await assert.rejects(runCodexTurn({ threadId: f.input.threadId, runId: f.input.runId, text: f.input.text, checkpoint: null, signal: t.signal }, { ...f.profile.profile, model, authorize: async () => { authorized++; } }), /Invalid Codex model route/);
  }
  assert.equal(authorized, 0);
  assert.deepEqual(f.provider.requests, []);
  assert.deepEqual(await readdir(f.profile.profile.stateDir), []);
});

test("Codex refuses an ambient model catalog on checkpoint restoration", { timeout: 20_000 }, async t => {
  const f = await fixture(t); const first = await f.run();
  const home = join(f.profile.profile.stateDir, "codex", createHash("sha256").update(f.profile.profile.ownerId).digest("hex"),
    f.profile.profile.memberId, f.input.threadId, "home");
  const requests = f.provider.requests.length;
  await writeFile(join(home, "models_cache.json"), JSON.stringify({ models: [] }));
  await assert.rejects(f.run({ checkpoint: first.checkpoint, runId: randomUUID() }), /Unexpected Codex configuration/);
  assert.equal(f.provider.requests.length, requests);
});

test("Codex bounds an unfinished native reply before item completion", { timeout: 15_000 }, async t => {
  const f = await fixture(t, () => ({ kind: "oversized-reply" }));
  await assert.rejects(f.run(), /Codex reply exceeds limit/);
  assert.deepEqual(f.calls, []);
});

test("Codex application continuation makes no effect or delivery attestation", async t => {
  const f = await fixture(t, () => ({ kind: "call", name: tool.name, namespace: "application", arguments: {}, callId: "read" }));
  // The real round trip above tests the production path; this checks the public boundary payload.
  const reference = { kind: "session" as const, formatVersion: 1 as const,
    binding: { engine: "codex", nativeVersion: "0.169.0", account: "fixture", authorizedScope: "fixture", nativeFormat: "fixture" }, opaque: randomUUID() };
  const target = { kind: "tool" as const, session: reference, nativeToolCallId: "fixture-call" };
  const answer = codexApplicationToolContinuation(target, "receipt", false);
  assert.equal(answer.outcome.target, target);
  assert.deepEqual(answer.outcome.effect, { kind: "unknown" });
  assert.deepEqual(answer.outcome.delivery, { kind: "unknown" });
  assert.match((await f.run({ text: "choose" })).text, /application-result/);
});

test("Codex refuses a present checkpoint with null inner state after volume loss", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const first = await f.run();
  const checkpoint = { ...z.object({ state: z.unknown() }).passthrough().parse(first.checkpoint), state: null };
  await rm(f.profile.profile.stateDir, { recursive: true });
  const before = f.provider.requests.length;
  await assert.rejects(f.run({ runId: randomUUID(), text: "recall", checkpoint }), /checkpoint/i);
  assert.equal(f.provider.requests.length, before);
});

test("Codex snapshots the configured profile before awaiting authorization", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.profile.profile.authorize = async () => { f.profile.profile.model = "gpt-5.5"; };
  const result = await f.run({ tools: [] });
  for (const surface of f.provider.toolSurfaces) assert.deepEqual(catalog.parse(surface), []);
  const checkpoint = z.object({ state: z.object({ native: z.object({ state: z.object({ model: z.string() }) }) }) }).parse(result.checkpoint);
  assert.equal(checkpoint.state.native.state.model, "gpt-6.2-sol");
});

test("Codex continuation accepts equivalent tool declarations with different property order", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const first = await f.run();
  const { name, description, ...rest } = tool;
  const result = await f.run({ runId: randomUUID(), text: "recall", checkpoint: first.checkpoint,
    tools: [{ description, name, ...rest }] });
  assert.match(result.text, /private-context/);
});

test("Codex subscription resolver uses the scoped host route and restores without a model cache", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let resolutions = 0;
  const profile = { engine: "codex" as const, profile: { ...f.profile.profile, apiKey: undefined,
    subscription: async () => { resolutions++; return { accessToken: "SUBSCRIPTION-FIXTURE-SECRET", accountId: "fixture-account" }; } } };
  const first = await runTrustedNativeTurn(f.input, profile);
  const result = await runTrustedNativeTurn({ ...f.input, runId: randomUUID(), text: "recall", checkpoint: first.checkpoint }, profile);
  assert.match(result.text, /private-context/);
  assert.equal(resolutions, 2);
  for (const surface of f.provider.toolSurfaces) assert.deepEqual(catalog.parse(surface).flatMap(ns => ns.tools.map(t => t.name)), [tool.name]);
  assert.ok(!JSON.stringify({ first, result, requests: f.provider.requests }).includes("SUBSCRIPTION-FIXTURE-SECRET"));
});


test("Codex ordinary member context keeps its original instruction prefix", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const instructions: string[] = [];
  const provider = await startProvider(undefined, (_prompt, context) => instructions.push(context));
  t.after(provider.close);
  const result = await runCodexTurn({ threadId: f.input.threadId, runId: f.input.runId,
    text: f.input.text, projectContext: "MEMBER-CONTEXT-SENTINEL", checkpoint: null, signal: t.signal },
    { ...f.profile.profile, baseUrl: provider.url });
  assert.match(result.text, /private-context/);
  const context = provider.requests.flatMap(items => items.filter(item => item.role === "developer" || item.role === "system")
    .flatMap(item => z.array(z.object({ text: z.string() })).parse(item.content).map(part => part.text)));
  assert.ok([...instructions, ...context].some(text => text.includes("You are a BirbCrew coworker.\nMEMBER-CONTEXT-SENTINEL")));
  assert.ok(instructions.every(text => !text.includes("trusted application assistant")));
});

for (const model of ["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "openai/gpt-5.6-sol", "opaque/provider:route", 'provider:route "quoted"\\backslash', "路径/模型"]) {
  test(`Codex configured model ${model} preserves identity and application-only tools`, { timeout: 25_000 }, async t => {
    let native = false;
    const f = await fixture(t, prompt => prompt === "choose" ? native ?
      { kind: "custom-call", namespace: "functions", name: "exec", callId: "forced", input: "text('CREW_NATIVE_EXEC_CANARY')" } :
      { kind: "call", namespace: "application", name: tool.name, arguments: {}, callId: "registered" } : undefined);
    f.profile.profile.model = model;
    const first = await f.run();
    const next = await f.run({ runId: randomUUID(), text: "choose", checkpoint: first.checkpoint });
    assert.match(next.text, /application-result/);
    assert.deepEqual(f.provider.models, [model, model, model]);
    assert.deepEqual(f.provider.otherRequests, []);
    native = true;
    const refused = await f.run({ runId: randomUUID(), text: "choose", checkpoint: next.checkpoint });
    assert.match(refused.text, /unsupported custom tool call:/);
    assert.ok(!refused.text.includes("CREW_NATIVE_EXEC_CANARY"));
    assert.equal(f.calls.length, 1);
    for (const surface of f.provider.toolSurfaces) assert.deepEqual(catalog.parse(surface).flatMap(ns => ns.tools.map(t => t.name)), [tool.name]);
  });
}

for (const empty of [true, false]) test(`Codex refuses namespaced native custom exec with ${empty ? "empty" : "registered"} application tools`, { timeout: 25_000 }, async t => {
  const id = "native_custom_exec";
  const f = await fixture(t, () => ({ kind: "custom-call", namespace: "functions", name: "exec", callId: id, input: "text('CREW_NATIVE_EXEC_CANARY')" }));
  const result = await f.run({ text: "choose", tools: empty ? [] : [tool] });
  assert.match(result.text, /unsupported custom tool call:/);
  assert.ok(!result.text.includes("CREW_NATIVE_EXEC_CANARY"));
  assert.ok(f.provider.requests.flat().some(item => item.type === "custom_tool_call_output" && item.call_id === id && typeof item.output === "string" && item.output.includes("unsupported custom tool call:")));
  assert.deepEqual(f.calls, []);
});

test("Codex refuses a v1 application checkpoint", { timeout: 20_000 }, async t => {
  const f = await fixture(t); const first = await f.run();
  const before = f.provider.requests.length;
  const state = z.object({ formatVersion: z.number() }).passthrough().parse(first.checkpoint.state);
  await assert.rejects(f.run({ runId: randomUUID(), checkpoint: { ...first.checkpoint, state: { ...state, formatVersion: 1 } } }), /Unsupported trusted Codex checkpoint/);
  assert.equal(f.provider.requests.length, before);
});

test("Codex refuses a forbidden native file created during application dispatch", { timeout: 20_000 }, async t => {
  const f = await fixture(t, () => ({ kind: "call", namespace: "application", name: tool.name, arguments: {}, callId: "poison" }));
  const home = join(f.profile.profile.stateDir, "codex", createHash("sha256").update(f.profile.profile.ownerId).digest("hex"), f.profile.profile.memberId, f.input.threadId, "home");
  await assert.rejects(f.run({ text: "choose", async dispatch() {
    await writeFile(join(home, "models_cache.json"), "{}");
    return { text: "result", isError: false };
  } }), /Unexpected Codex configuration/);
});

test("Codex equivalent nested schema order resumes the same checkpoint", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const first = await f.run({ tools: [{ ...tool, inputSchema: { type: "object", properties: { a: { type: "string" }, b: { type: "integer" } }, additionalProperties: false } }] });
  const result = await f.run({ runId: randomUUID(), text: "recall", checkpoint: first.checkpoint,
    tools: [{ ...tool, inputSchema: { additionalProperties: false, properties: { b: { type: "integer" }, a: { type: "string" } }, type: "object" } }] });
  assert.match(result.text, /private-context/);
});

test("Codex snapshots direct callers' tool limits before native execution", { timeout: 20_000 }, async t => {
  const declaration = { ...tool, maxResultBytes: 1 };
  const f = await fixture(t, () => {
    declaration.maxResultBytes = 4096;
    return { kind: "call", namespace: "application", name: tool.name, arguments: {}, callId: "mutation" };
  });
  await assert.rejects(f.run({ tools: [declaration], text: "choose" }), /result exceeds bound/);
});

test("a synchronous account abort and throw is handled without an unhandled rejection", async t => {
  const f = await fixture(t), controller = new AbortController();
  f.profile.profile.authorize = () => { controller.abort(); throw new Error("fixture-account-refusal"); };
  await assert.rejects(f.run({ signal: controller.signal }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.provider.requests, []);
});

test("a stalled direct release hook obeys the batch budget",{timeout:10000},async t=>{
  const f=await fixture(t,()=>({kind:"call",namespace:"application",name:tool.name,arguments:{},callId:"hook"}));
  let entered!:()=>void,finish!:()=>void;const started=new Promise<void>(r=>{entered=r}),pending=new Promise<void>(r=>{finish=r});
  const failed=assert.rejects(f.run({tools:[{...tool,deadlineMs:100}],text:"choose",beforeToolResults:async()=>{entered();await pending;}}));
  try {await started;await Promise.race([failed,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error("stalled release hook ignored budget")),700))]);
    assert.ok(!f.provider.requests.flat().some(item=>item.type==="function_call_output"));
  } finally {finish();await failed;}
});
