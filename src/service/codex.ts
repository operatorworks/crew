import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { finished } from "node:stream/promises";
import { Writable } from "node:stream";
import { codexModelPolicy, type CodexModelPolicy } from "./codex-model-policy.ts";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codexHostAdapter } from "@operatorworks/switchboard/host/codex";
import { z } from "zod";
import { codexRouteModelSchema } from "@birbcrew/client/contract";
import { codexSubscriptionEndpoint } from "./accounts.ts";
import { exitGraceMs } from "./codex-subscription.ts";
import { codexExecutable } from "./codex-executable.ts";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { redact, warn } from "./diagnostics.ts";
import { turnTextBytes } from "./domain.ts";
import { codexAdapterTotal, codexUsage, modelName, type SegmentUsage } from "./usage-capture.ts";

const uuid = z.uuid();
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
const bindingSchema = z.strictObject({
  engine: z.string(), nativeVersion: z.string(), account: z.string(),
  authorizedScope: z.string(), nativeFormat: z.string(),
});
const sessionSchema = z.strictObject({
  kind: z.literal("session"), formatVersion: z.literal(1), binding: bindingSchema, opaque: uuid,
});
const fingerprintSchema = z.strictObject({
  kind: z.literal("checkpoint"), formatVersion: z.literal(1), binding: bindingSchema,
  sessionOpaque: z.string(), opaque: z.string(),
});
const legacyCheckpoint = z.strictObject({
  version: z.literal(1), engine: z.literal("codex"),
  state: z.strictObject({ rollout: z.string() }).passthrough(),
});
const checkpointSchema = z.strictObject({
  version: z.literal(1), engine: z.literal("codex"), state: z.strictObject({
    threadId: uuid, nativeId: uuid, memberId: uuid, ownerDigest: z.hash("sha256"), model: z.string(),
    requestId: uuid, session: sessionSchema, fingerprint: fingerprintSchema.nullable(),
    priorTotal: z.record(z.string(), z.unknown()).nullable(),
  }),
});
export type CodexCheckpoint = z.infer<typeof checkpointSchema>;
const applicationCheckpointSchema = z.strictObject({
  kind: z.literal("trusted-codex-host"), formatVersion: z.literal(2),
  policyDigest: z.hash("sha256"),
  native: checkpointSchema.refine(value => value.state.fingerprint !== null),
});
type OpenedAdapter = Extract<Awaited<ReturnType<typeof codexHostAdapter.open>>, { kind: "ok" }>["value"];
type CodexSegment = Awaited<ReturnType<OpenedAdapter["run"]>>;
export type CodexToolCall = Extract<CodexSegment, { kind: "pending" }>["calls"][number];
export interface CodexHold {
  readonly tool: "record_work_item" | "choose_next_step";
  answer(call: CodexToolCall, signal: AbortSignal): Promise<ReturnType<typeof codexToolContinuation>>;
  delivered?(nativeCallId: string, text: string): void | Promise<void>;
}
interface CodexInput {
  threadId: string; runId: string; text: string; checkpoint: unknown; signal: AbortSignal;
  projectContext?: string;
  onText?: (text: string) => void | Promise<void>;
  onThreadStarted?: (nativeId: string) => void | Promise<void>;
  onToolDelivered?: (nativeCallId: string, text: string) => void | Promise<void>;
  hold?: CodexHold;
}
export interface CodexApplicationInput extends Pick<CodexInput, "threadId" | "runId" | "text" | "checkpoint" | "signal"> {
  context: string;
  binding: string;
  tools: NonNullable<Parameters<typeof codexHostAdapter.open>[0]["tools"]>;
  dispatch(call: { nativeCallId: string; toolName: string; args: unknown; signal: AbortSignal }): Promise<{ text: string; isError: boolean }>;
  withNativeWrite?: (send: (signal: AbortSignal) => Promise<void>, signal: AbortSignal, calls?: readonly { nativeCallId: string; toolName: string; args: unknown }[]) => Promise<void>;
  beforeToolResults?: (calls: readonly { nativeCallId: string; toolName: string; args: unknown }[], signal: AbortSignal) => Promise<AbortSignal | void>;
  onToolDelivered?: (call: { nativeCallId: string; toolName: string }) => void | Promise<void>;
}
function applicationPolicy(input: CodexApplicationInput, catalog: CodexModelPolicy) {
  return {
    instructions: "You are a trusted application assistant. Use only the registered application tools.\n" + input.context,
    tools: structuredClone(input.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: z.record(z.string(),z.unknown()).parse(JSON.parse(canonical(inputSchema))) }))),
    builtInTools: [], subagents: "off" as const, sandbox: "read-only" as const,
    configArgs: codexTrustedConfigArgs, catalog,
  };
}
type CodexExecution =
  | { lane: "member"; input: CodexInput }
  | { lane: "application"; input: CodexApplicationInput; policy: ReturnType<typeof applicationPolicy> };
export interface CodexProfile {
  ownerId: string; memberId: string; stateDir: string; model: string; apiKey?: string; baseUrl?: string;
  authorize?: () => Promise<void>;
  subscription?: () => Promise<{ accessToken: string; accountId: string }>;
  proxyTransport?: (signal: AbortSignal) => Promise<{ baseUrl: string; apiKey: string; close: () => Promise<void> }>;
}

const extension = (data: Readonly<Record<string, unknown>>) =>
  ({ namespace: "codex", schemaVersion: 1, data });

/** The text a host tool returns to the model. `isError` marks a refusal the model can read. */
export function codexToolContinuation(target: CodexToolCall["pending"]["target"], text: string, isError: boolean) {
  const body = extension({ text });
  return {
    formatVersion: 1 as const, kind: "tool" as const,
    outcome: {
      target,
      result: isError ? { kind: "error" as const, error: body } : { kind: "ok" as const, value: body },
      effect: { kind: "known" as const, effect: "none" as const, evidence: extension({}) },
      delivery: { kind: "unknown" as const },
    },
  };
}

/** Application effects and provider durability remain the trusted store's responsibility. */
export function codexApplicationToolContinuation(target: CodexToolCall["pending"]["target"], text: string, isError: boolean) {
  const answer = codexToolContinuation(target, text, isError);
  return { ...answer, outcome: { ...answer.outcome, effect: { kind: "unknown" as const } } };
}

/** The host lane declines `request_user_input`. A payload that is not a list of identified questions is refused. */
function declineUserInput(call: CodexToolCall) {
  if (!Array.isArray(call.arguments) || call.arguments.length === 0) throw new Error("Unexpected native Codex tool");
  const answers: Record<string, { answers: string[] }> = {};
  for (const question of call.arguments) {
    if (!question || typeof question !== "object" || !("id" in question) || typeof question.id !== "string" || question.id === "") {
      throw new Error("Unexpected native Codex tool");
    }
    answers[question.id] = { answers: ["No person is attached."] };
  }
  return {
    formatVersion: 1 as const, kind: "tool" as const,
    outcome: {
      target: call.pending.target,
      result: { kind: "ok" as const, value: extension({ answers }) },
      effect: { kind: "known" as const, effect: "none" as const, evidence: extension({}) },
      delivery: { kind: "unknown" as const },
    },
  };
}

export function codexTurnFailure(code: string, message: unknown): Error {
  const failure = new Error("Codex native turn failed");
  const reason = typeof message === "string" ? redact(message, 64) : undefined;
  Object.assign(failure, { code, ...(reason && { reason }) });
  return failure;
}

function canonicalEndpoint(raw: string) {
  const url = new URL(raw);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected a scoped loopback endpoint");
  }
  return url.href;
}

/** Stable for the life of the native thread. The host adapter refuses a resume whose declarations differ, so a
 * per-turn operation id stays out of the schema and out of the owner text. The approval store binds the id. */
function toolSchema(tool: CodexHold["tool"]): Readonly<Record<string, unknown>> {
  if (tool === "choose_next_step") return { type: "object", additionalProperties: false, properties: {} };
  return {
    type: "object", additionalProperties: false, required: ["operation_id"],
    properties: { operation_id: { type: "string" }, note: { type: "string", maxLength: 4096, description: "At most 4096 UTF-8 bytes." } },
  };
}

export async function runCodexTurn(input: CodexInput, profile: CodexProfile): Promise<{ text: string; checkpoint: CodexCheckpoint; usage: SegmentUsage }> {
  profile = { ...profile };
  requireCodexRouteModel(profile.model);
  return runCodexExecution({ lane: "member", input }, profile);
}

/** Backend-only application execution; no member holds or speculative text observer. */
export async function runCodexApplicationTurn(input: CodexApplicationInput, profile: CodexProfile) {
  profile = { ...profile };
  input = { ...input, tools: structuredClone(input.tools) };
  requireCodexRouteModel(profile.model);
  const policy = applicationPolicy(input, await codexModelPolicy(input.signal));
  const policyDigest = canonicalDigest({
    formatVersion: 2, binding: input.binding, model: profile.model,
    ...policy, catalog: { policyVersion: policy.catalog.policyVersion, nativeVersion: policy.catalog.nativeVersion, sha256: policy.catalog.sha256 },
    pinnedConfigArgs: codexPinnedConfigArgs,
    tools: policy.tools.map(tool => ({ namespace: "application", ...tool })),
  });
  const previous = input.checkpoint === null ? null : applicationCheckpointSchema.safeParse(input.checkpoint);
  if (previous && !previous.success) throw new Error("Unsupported trusted Codex checkpoint; recover and rotate");
  const prior = previous?.success ? previous.data : null;
  if (prior && prior.policyDigest !== policyDigest) throw new Error("Trusted Codex checkpoint scope or policy changed");
  try {
    const result = await runCodexExecution({ lane: "application", policy, input: { ...input, checkpoint: prior?.native ?? null } }, profile);
    return { ...result, checkpoint: applicationCheckpointSchema.parse({
      kind: "trusted-codex-host", formatVersion: 2, policyDigest, native: result.checkpoint,
    }) };
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "EEXIST" || error.code === "ENOENT")) {
      throw new Error("Trusted Codex checkpoint storage is missing or already exists; recover and rotate");
    }
    throw error;
  }
}

export function requireCodexRouteModel(model: unknown) {
  if (!codexRouteModelSchema.safeParse(model).success) {
    throw new Error("Invalid Codex model route; gpt-5.4 is retired");
  }
}

async function runCodexExecution(execution: CodexExecution, profile: CodexProfile) {
  if (!profile.proxyTransport) return executeCodexTurn(execution, profile);
  if (profile.subscription) throw new Error("Proxy transport cannot use a subscription");
  const transport = await profile.proxyTransport(execution.input.signal);
  try {
    return await executeCodexTurn(execution, { ...profile, baseUrl: transport.baseUrl, apiKey: transport.apiKey, authorize: profile.authorize ?? (async () => {}) });
  } finally { await transport.close(); }
}

/** Holds each assistant item until that item completes, the next item starts, a tool call, or the end of the turn.
 * A final-answer delta can arrive before `item/completed`. A wait prompt completes the item and leaves the turn open. */
function codexTranscript(onText?: (text: string) => void | Promise<void>) {
  let transcript = "", itemId = "", pending = "", closed = false;
  const completed = new Set<string>();
  const publish = async (text: string) => {
    if (!text) return;
    transcript += text;
    if (Buffer.byteLength(transcript) > 65_536) throw new Error("Codex reply exceeds limit");
    await onText?.(text);
  };
  async function flush() {
    const text = pending;
    pending = "";
    await publish(text);
  }
  return {
    async delta(id: string, text: string) {
      if (closed) throw new Error("Codex text arrived after the transcript closed");
      if (itemId && id !== itemId) await flush();
      itemId = id;
      if (Buffer.byteLength(transcript + pending + text) > 65_536) throw new Error("Codex reply exceeds limit");
      pending += text;
      if (completed.has(id)) await flush();
    },
    async complete(id: string) {
      completed.add(id);
      if (id === itemId) await flush();
    },
    flush,
    async finish() {
      closed = true;
      await flush();
    },
    text: () => transcript,
  };
}

async function executeCodexTurn(execution: CodexExecution, profile: CodexProfile): Promise<{ text: string; checkpoint: CodexCheckpoint; usage: SegmentUsage }> {
  const input = execution.input;
  const member = execution.lane === "member" ? execution.input : undefined;
  input.signal.throwIfAborted();
  const threadId = uuid.parse(input.threadId), requestId = uuid.parse(input.runId), memberId = uuid.parse(profile.memberId);
  const ownerDigest = hash(profile.ownerId);
  if (!isAbsolute(profile.stateDir) || !profile.model || !input.text || Buffer.byteLength(input.text) > turnTextBytes) throw new Error("Invalid Codex member input");
  // The stored envelope stays version 1: domain.checkpointSchema rejects any other version, so a
  // host-adapter turn would never commit. A pre-adapter checkpoint is the one whose state names a rollout.
  if (input.checkpoint !== null && legacyCheckpoint.safeParse(input.checkpoint).success) {
    throw new Error("Codex checkpoint predates the host adapter");
  }
  const prior = input.checkpoint === null ? null : checkpointSchema.parse(input.checkpoint).state;
  if (prior && (prior.threadId !== threadId || prior.memberId !== memberId || prior.ownerDigest !== ownerDigest ||
      prior.model !== profile.model || prior.requestId === requestId || prior.session.opaque !== prior.nativeId)) {
    throw new Error("Codex checkpoint identity mismatch");
  }
  const approved = profile.authorize !== undefined;
  const credentialCount = Number(profile.apiKey !== undefined) + Number(profile.subscription !== undefined);
  if (credentialCount !== Number(approved) || profile.apiKey === "" || (!approved && !profile.baseUrl)) {
    throw new Error("Approved Codex account required");
  }
  if (member?.hold && member.hold.tool !== "record_work_item" && member.hold.tool !== "choose_next_step") throw new Error("Invalid Codex tool binding");
  if (!prior) await mkdir(profile.stateDir, { mode: 0o700, recursive: true });
  let parent = await realpath(profile.stateDir);
  for (const part of ["codex", ownerDigest, memberId]) {
    parent = join(parent, part);
    if (!prior) await mkdir(parent, { recursive: true, mode: 0o700 });
    if (await realpath(parent) !== parent) throw new Error("Invalid Codex member directory");
  }
  const root = join(parent, threadId), home = join(root, "home"), scratch = join(root, "workspace");
  const sqliteHome = join(root, "sqlite"), logDir = join(root, "logs");
  if (!prior) {
    for (const directory of [root, home, scratch, sqliteHome, logDir]) await mkdir(directory, { mode: 0o700 });
  }
  if (await realpath(home) !== home || await realpath(scratch) !== scratch ||
      await realpath(sqliteHome) !== sqliteHome || await realpath(logDir) !== logDir) throw new Error("Invalid Codex storage");
  const ambient = ["auth.json", "config.toml", "mcp.json", "hooks.json", "AGENTS.md", "AGENTS.override.md", "plugins", "rules", "agents", ".codex", ".agents"];
  if (execution.lane === "application") ambient.push("models_cache.json");
  const guardAmbient = async () => {
    if ((await readdir(home)).some((name) => ambient.includes(name)) || (await readdir(scratch)).some((name) => ambient.includes(name))) {
      throw new Error("Unexpected Codex configuration in native storage");
    }
  };
  await guardAmbient();
  await abortableAccountRead(() => profile.authorize?.() ?? Promise.resolve(), input.signal);
  const subscription = await abortableAccountRead(() => profile.subscription?.() ?? Promise.resolve(undefined), input.signal);
  if (profile.subscription && (!subscription?.accessToken || !subscription.accountId)) throw new Error("Missing Codex subscription identity");
  input.signal.throwIfAborted();
  const endpoint = canonicalEndpoint(profile.baseUrl ?? (profile.apiKey ? "https://api.openai.com/v1" : codexSubscriptionEndpoint));
  const url = new URL(endpoint);
  const loopbackRelay = url.hostname === "127.0.0.1";
  if (profile.baseUrl && (!loopbackRelay || url.protocol !== "http:" || url.port === "")) throw new Error("Expected a scoped loopback endpoint");
  const form = profile.apiKey || subscription ? "bearer" as const : "none" as const;
  const envKey = subscription ? "BIRBCREW_CODEX_BEARER" : "CODEX_API_KEY";
  const variables: Record<string, string> = {
    HOME: home, CODEX_HOME: home, PATH: "", TMPDIR: home,
    ...(subscription && { BIRBCREW_CODEX_BEARER: subscription.accessToken, BIRBCREW_CODEX_ACCOUNT: subscription.accountId }),
    ...(profile.apiKey && { CODEX_API_KEY: profile.apiKey }),
  };
  const account = ownerDigest;
  const principal = `crew:${form}:${ownerDigest}:${memberId}`;
  const route = {
    config: {
      kind: "host-route" as const, endpoint, protocol: "responses" as const, credentialPurpose: "host-route" as const,
      credentialForm: form, principal, model: profile.model,
      resolve: () => form === "none" ? { purpose: "host-route" as const, form } : {
        purpose: "host-route" as const, form, token: subscription?.accessToken ?? profile.apiKey ?? "",
        ...(subscription && { headers: { "ChatGPT-Account-Id": subscription.accountId } }),
      },
    },
    scope: { engine: "codex", account, adapterInstanceId: "crew", sessionId: threadId },
  };
  const launcher = fileURLToPath(new URL("../../.proof/bin/member-launch", import.meta.url));
  const launched: { child: ChildProcess; processExit: Promise<unknown> }[] = [];
  const itemCompleted: { note: (id: string) => void } = { note: () => {} };
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  let adapter: OpenedAdapter | undefined;
  let subscriptionHandle: ReturnType<OpenedAdapter["events"]["subscribe"]> | undefined;
  let executionFailed = false;
  let releasing: { calls: readonly { nativeCallId: string; toolName: string; args: unknown }[]; signal: AbortSignal } | undefined;
  const stopLaunched = async () => {
    const starts = launched.splice(0);
    for (const start of starts) start.child.kill("SIGKILL");
    await Promise.all(starts.map(start => start.processExit));
    // Let the process channel report its exit before reader.close().
    if (starts.length > 0) await new Promise(resolve => setTimeout(resolve, exitGraceMs));
  };
  try {
    const options: Parameters<typeof codexHostAdapter.open>[0] = {
      launch: { kind: "spawn", spawn: async (request, signal) => {
        const started = borrowLauncher(launcher, request, signal, port, sqliteHome, logDir,
          execution.lane === "application" ? execution.policy.configArgs : [],
          execution.lane === "application" ? execution.policy.catalog : undefined);
        launched.push(started);
        await started.ready;
        const channel = observeCodexItemCompletions(started.channel, id => itemCompleted.note(id));
        const withWrite = execution.lane === "application" ? execution.input.withNativeWrite : undefined;
        return { processExit: started.processExit, channel: execution.lane === "application" ? { ...channel,
          write: (frame, signal) => {
            const guarded = releasing ? AbortSignal.any([signal,releasing.signal]) : signal;
            return withWrite ? withWrite(bounded => channel.write(frame,bounded),guarded,releasing?.calls) : channel.write(frame,guarded);
          },
        } : channel };
      } },
      environment: {
        variables,
        nativeConfig: {
          home, cwd: scratch, executable: codexExecutable(), sqliteHome, logDir, providerId: "crew",
          loopbackRelay, sandbox: execution.lane === "application" ? execution.policy.sandbox : "read-only",
          ...(form === "bearer" && { envKey, ...(subscription && { headerEnv: { "ChatGPT-Account-Id": "BIRBCREW_CODEX_ACCOUNT" } }) }),
        },
      },
      instructions: execution.lane === "application" ? execution.policy.instructions :
        "You are a BirbCrew coworker." + (member?.projectContext ? "\n" + member.projectContext : ""),
      ...(execution.lane === "application" ? { tools: execution.policy.tools } : member?.hold ? { tools: [{
        name: member.hold.tool,
        description: member.hold.tool === "record_work_item" ? "Ask the owner to record a work item." : "Ask the owner to choose the next step.",
        inputSchema: toolSchema(member.hold.tool),
      }] } : {}),
      builtInTools: execution.lane === "application" ? execution.policy.builtInTools : ["view_image", "request_user_input"],
      subagents: execution.lane === "application" ? execution.policy.subagents : "off",
      route,
      ...(prior && { resume: { session: prior.session, ...(prior.fingerprint && { expectedHistory: prior.fingerprint }) } }),
    };
    const opened = await openAdapter(options, input.signal, execution.lane === "application");
    if (opened.kind === "error") throw codexTurnFailure(opened.error.code, opened.error.message);
    adapter = opened.value;
    const answered = new Map<string, { text: string; name: string }>();
    const observerStop = new AbortController();
    const turnSignal = AbortSignal.any([input.signal, observerStop.signal]);
    const reply = codexTranscript(member?.onText);
    let observerError: unknown, observed = Promise.resolve();
    itemCompleted.note = (id) => { observed = observed.then(() => reply.complete(id)); };
    // The host stream holds 64 events and awaits this callback. onText waits on SQL, so the
    // chain below is the queue. Returning `observed` overflows the stream and drops the rest of the item.
    subscriptionHandle = adapter.events.subscribe((event) => {
      observed = observed.then(async () => {
        if (event.kind === "text-delta" && event.text) await reply.delta(event.nativeItemId, event.text);
        if (event.kind !== "tool-delivery") return;
        const answer = answered.get(event.target.nativeToolCallId);
        if (!answer) return;
        if (execution.lane === "application") {
          if (event.delivery.kind === "confirmed") await execution.input.onToolDelivered?.({
            nativeCallId: event.target.nativeToolCallId, toolName: answer.name,
          });
        } else {
          await member?.onToolDelivered?.(event.target.nativeToolCallId, answer.text);
          await member?.hold?.delivered?.(event.target.nativeToolCallId, answer.text);
        }
      }).catch((error: unknown) => { observerError ??= error; observerStop.abort(); });
    });
    const recordIntent = (_identity: unknown, signal: AbortSignal) => { signal.throwIfAborted(); };
    const failedObserver = () => { if (observerError) throw observerError; };
    if (subscriptionHandle.kind === "ok") {
      void subscriptionHandle.value.ended.then((reason) => {
        if (reason === "overflow" || reason === "listener-error") {
          observerError ??= new Error("Codex event stream ended");
          observerStop.abort();
        }
      });
    }
    if (subscriptionHandle.kind === "error") throw new Error("Codex event subscription failed");
    const whenIdle = async () => {
      let cursor: Promise<void>;
      do {
        cursor = observed;
        await cursor;
      } while (cursor !== observed);
    };
    let segment = await adapter.run({ hostOperationId: requestId, prompt: input.text, recordIntent, signal: turnSignal });
    let announced = false;
    while (segment.kind === "pending" || (segment.kind === "complete" && !announced)) {
      failedObserver();
      if (!announced && (segment.kind === "pending" || segment.kind === "complete")) {
        announced = true;
        if (prior && segment.session.opaque !== prior.nativeId) throw new Error("Unexpected Codex thread identity");
        await member?.onThreadStarted?.(segment.session.opaque);
      }
      if (segment.kind !== "pending") break;
      if (execution.lane === "application" && (segment.approvals.length ||
          segment.calls.some(call => !execution.policy.tools.some(tool => tool.name === call.name)))) {
        throw new Error("Undeclared trusted Codex interaction");
      }
      // The preamble is one completed item once the model asks for a tool. Publish it on the
      // subscriber chain, as finish does, so a delta that arrives during onText stays in this item.
      await whenIdle();
      observed = observed.then(() => reply.flush());
      await whenIdle();
      const answers = [];
      for (const call of segment.calls) {
        failedObserver();
        if (execution.lane === "application") {
          const result = await execution.input.dispatch({ nativeCallId: call.pending.target.nativeToolCallId,
            toolName: call.name, args: call.arguments, signal: turnSignal });
          answered.set(call.pending.target.nativeToolCallId, { text: result.text, name: call.name });
          answers.push(codexApplicationToolContinuation(call.pending.target, result.text, result.isError));
        } else if (call.name === "request_user_input") answers.push(declineUserInput(call));
        else if (member?.hold && call.name === member.hold.tool) {
          const answer = await member.hold.answer(call, turnSignal);
          const data = answer.outcome.result.kind === "ok" ? answer.outcome.result.value.data : answer.outcome.result.error.data;
          const text = data && typeof data === "object" && "text" in data && typeof data.text === "string" ? data.text : undefined;
          if (text !== undefined) answered.set(call.pending.target.nativeToolCallId, { text, name: call.name });
          answers.push(answer);
        } else throw new Error("Unexpected native Codex tool");
      }
      failedObserver();
      if (execution.lane === "application") {
        const calls = segment.calls.map(call => ({ nativeCallId: call.pending.target.nativeToolCallId, toolName: call.name, args: call.arguments }));
        const signal = await execution.input.beforeToolResults?.(calls, turnSignal);
        releasing = { calls, signal: signal ?? turnSignal };
      }
      try { segment = await adapter.continue({ hostOperationId: requestId, answers, recordIntent, signal: turnSignal }); }
      finally { releasing = undefined; }
    }
    // finish runs on the subscriber chain. A delta still awaiting onText cannot clear the tail first.
    await whenIdle();
    observed = observed.then(() => reply.finish());
    await whenIdle();
    failedObserver();
    if (segment.kind !== "complete") throw codexTurnFailure(segment.error.code, segment.error.message);
    const text = reply.text();
    // `segment.text` is the last segment only. The preamble is already in `text`.
    // `text === segment.text` would fail every tool turn.
    if (!text || !text.endsWith(segment.text) || Buffer.byteLength(text) > 65_536) throw new Error("Incomplete native Codex turn");
    const adapterUsage = adapter.capabilities.usage;
    const fingerprintApi = adapter.capabilities.fingerprint;
    if (fingerprintApi.kind !== "supported" || fingerprintApi.api.validity !== "segment-end") throw new Error("Codex history fingerprint is unavailable");
    const fingerprint = await fingerprintApi.api.read(turnSignal);
    if (fingerprint.kind === "error") throw codexTurnFailure(fingerprint.error.code, fingerprint.error.message);
    if (execution.lane === "application") {
      if (subscriptionHandle.kind === "ok") subscriptionHandle.value.dispose();
      await stopLaunched();
      await adapter.close();
      adapter = undefined;
      await guardAmbient();
      // Resume checks the complete settled history. The segment-end fingerprint can be
      // a prefix while native writes drain; never commit a checkpoint that cannot resume.
      const verified = await openAdapter({ ...options,
        resume: { session: segment.session, expectedHistory: fingerprint.value },
      }, input.signal, true);
      if (verified.kind === "error") throw codexTurnFailure(verified.error.code, verified.error.message);
      adapter = verified.value;
      await stopLaunched();
      await adapter.close();
      adapter = undefined;
      await guardAmbient();
    }
    const cumulative = segment.usage.scope === "cumulative" && adapterUsage === "cumulative";
    const total = cumulative ? codexAdapterTotal(segment.usage.native.data) : null;
    const baseline = prior && cumulative ? codexAdapterTotal(prior.priorTotal) : null;
    const priorUsage = prior ? (prior.priorTotal === null || baseline === null ? undefined : baseline) : null;
    return {
      text,
      checkpoint: { version: 1, engine: "codex", state: {
        threadId, requestId, nativeId: segment.session.opaque, memberId, ownerDigest, model: profile.model,
        session: segment.session, fingerprint: fingerprint.value, priorTotal: cumulative ? total : null,
      } },
      usage: codexUsage(cumulative ? total : undefined, cumulative ? priorUsage : undefined, modelName.safeParse(profile.model).data ?? null),
    };
  } catch (error) {
    executionFailed = true;
    throw error;
  } finally {
    try {
      try {
        if (subscriptionHandle?.kind === "ok") subscriptionHandle.value.dispose();
      } finally {
        await stopLaunched();
        await adapter?.close();
      }
    } catch (error) {
      if (!executionFailed) throw error;
      warn("codex_cleanup_failed");
    }
  }
}

/** Features the previous driver forced off. The host adapter does not emit these, and 0.169.0 defaults the first four on.
 * `web_search` is separate: 0.169.0 defaults an unset mode to Cached. */
export const codexPinnedConfigArgs = [
  "-c", "features.plugins=false", "-c", "features.apps=false", "-c", "features.goals=false",
  "-c", "features.image_generation=false", "-c", "features.code_mode=false",
  "-c", "analytics.enabled=false", "-c", "feedback.enabled=false",
  "-c", "web_search=\"disabled\"",
] as const;

export const codexTrustedConfigArgs = [
  "-c", "tools.experimental_request_user_input.enabled=false",
  "-c", "tools.update_plan.enabled=false",
  "-c", "agents.enabled=false",
  "-c", "features.sleep_tool=false",
  "-c", "features.code_mode_host=false",
  "-c", "features.code_mode={enabled=false}",
  "-c", "features.api_key_model_discovery=false",
  "-c", "features.code_mode_only=false",
] as const;

async function abortableAccountRead<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try { return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return read(); }), cancelled]); }
  finally { signal.removeEventListener("abort", stop); }
}

async function openAdapter(options: Parameters<typeof codexHostAdapter.open>[0], signal: AbortSignal, bounded: boolean) {
  if (!bounded) return codexHostAdapter.open(options, signal);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("Codex native startup deadline exceeded")), 10_000);
  try { return await codexHostAdapter.open(options, AbortSignal.any([signal, deadline.signal])); }
  finally { clearTimeout(timer); }
}

function borrowLauncher(launcher: string, request: { executable: string; args: readonly string[]; cwd: string; env: Readonly<Record<string, string>> },
  signal: AbortSignal, port: string, sqliteHome: string, logDir: string, configArgs: readonly string[], catalog?: CodexModelPolicy) {
  if (signal.aborted) throw signal.reason;
  if (request.args[0] !== request.executable || request.args[1] !== "app-server" || request.args[2] !== "--stdio") {
    throw new Error("Unexpected Codex launcher arguments");
  }
  if (Object.hasOwn(request.env, "BIRBCREW_NATIVE_CATALOG_BYTES")) throw new Error("Reserved Codex launcher environment");
  const child = spawn(launcher, [...request.args.slice(1), ...codexPinnedConfigArgs, ...configArgs,
    ...(catalog ? ["-c", 'model_catalog_json="/proc/self/fd/3"'] : [])], {
    cwd: request.cwd, stdio: catalog ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    env: {
      ...request.env, ...(catalog && { BIRBCREW_NATIVE_CATALOG_BYTES: String(Buffer.byteLength(catalog.contents)) }),
      BIRBCREW_NATIVE_BINARY: request.executable, BIRBCREW_NATIVE_PARENT: String(process.pid),
      BIRBCREW_NATIVE_WORKSPACE: request.cwd, BIRBCREW_NATIVE_PROVIDER_PORT: port,
      BIRBCREW_NATIVE_SQLITE_HOME: sqliteHome, BIRBCREW_NATIVE_LOG_DIR: logDir,
    },
  });
  child.on("error", () => {});
  const channel = codexProcessChannel(child);
  const stopChild = () => { child.kill("SIGKILL"); };
  const onAbort = () => stopChild();
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  child.once("close", () => signal.removeEventListener("abort", onAbort));
  const pipe = child.stdio[3];
  if (pipe) pipe.on("error", () => {});
  const ready = catalog ? Promise.resolve().then(async () => {
    if (!(pipe instanceof Writable)) throw new Error("Missing Codex policy pipe");
    signal.throwIfAborted();
    const written = finished(pipe, { readable: false, cleanup: true });
    pipe.end(catalog.contents, "utf8");
    await written;
    signal.throwIfAborted();
  }) : Promise.resolve();
  return {
    child,
    processExit: new Promise((resolve) => { child.once("close", resolve); }),
    ready,
    channel,
  };
}

/** `item/completed` is not a host-adapter event. The item id is enough: a final-answer delta stays held until this line. */
export function observeCodexItemCompletions<T extends { listen(next: CodexChannelNext): () => void }>(channel: T, note: (id: string) => void): T {
  let rest = Buffer.alloc(0);
  return {
    ...channel,
    listen(next) {
      return channel.listen({
        ...next,
        data(bytes) {
          next.data(bytes);
          const chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
          rest = Buffer.concat([rest, chunk]);
          if (rest.length > 1_048_576) { rest = Buffer.alloc(0); return; }
          let newline = rest.indexOf(10);
          while (newline >= 0) {
            const line = rest.subarray(0, newline);
            rest = rest.subarray(newline + 1);
            const id = completedItemId(line);
            if (id) note(id);
            newline = rest.indexOf(10);
          }
        },
      });
    },
  };
}

function completedItemId(line: Buffer) {
  if (line.length === 0 || line.length > 262_144) return undefined;
  let message: unknown;
  try { message = JSON.parse(line.toString("utf8")); } catch { return undefined; }
  if (!message || typeof message !== "object" || !("method" in message) || message.method !== "item/completed") return undefined;
  if (!("params" in message) || !message.params || typeof message.params !== "object" || !("item" in message.params)) return undefined;
  const item = message.params.item;
  return item && typeof item === "object" && "id" in item && typeof item.id === "string" && item.id !== "" ? item.id : undefined;
}

type CodexChannelNext = {
  data: (bytes: Uint8Array) => void;
  diagnostic: (bytes: Uint8Array) => void;
  ended: (reason: "process-exit") => void;
};

/** The stdio channel for one app-server process. Stdin stays open. A descendant that inherited the pipes
 * cannot hold the turn: after exit, unread bytes are kept for `exitGraceMs`, then the pipes are destroyed. */
export function codexProcessChannel(child: ChildProcess) {
  const stdin = child.stdin, stdout = child.stdout, stderr = child.stderr;
  if (!stdin || !stdout || !stderr) throw new Error("The host launcher returned no channel");
  for (const stream of [stdin, stdout, stderr]) stream.on("error", () => {});
  const processClosed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let reported = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let markReported: () => void = () => {};
  const whenReported = new Promise<void>((resolve) => { markReported = resolve; });
  let sink: { ended: (reason: "process-exit") => void } | undefined;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  let detach = () => {};
  const report = (releasePipes: boolean) => {
    if (reported || !sink) return;
    reported = true;
    clearTimeout(grace);
    grace = undefined;
    if (releasePipes) {
      stdout.destroy();
      stderr.destroy();
    }
    sink.ended("process-exit");
    markReported();
    detach();
  };
  const armGrace = () => {
    if (reported || grace) return;
    grace = setTimeout(() => report(true), exitGraceMs);
  };
  return {
    listen(next: { data: (bytes: Uint8Array) => void; diagnostic: (bytes: Uint8Array) => void; ended: (reason: "process-exit") => void }) {
      sink = next;
      const onData = (chunk: Buffer) => next.data(chunk);
      const onError = (chunk: Buffer) => next.diagnostic(chunk);
      const onClose = () => report(false);
      stdout.on("data", onData);
      stderr.on("data", onError);
      child.on("exit", armGrace);
      child.on("close", onClose);
      if (exited()) armGrace();
      detach = () => {
        if (!reported) return;
        clearTimeout(grace);
        grace = undefined;
        stdout.off("data", onData);
        stderr.off("data", onError);
        child.off("exit", armGrace);
        child.off("close", onClose);
      };
      return () => detach();
    },
    write(frame: Uint8Array, writeSignal: AbortSignal) {
      if (writeSignal.aborted) return Promise.reject(writeSignal.reason);
      return new Promise<void>((resolve, reject) => {
        let settled = false, aborting = false;
        const settle = (failed: boolean, error?: unknown) => {
          if (settled) return;
          settled = true;
          writeSignal.removeEventListener("abort", abort);
          if (failed) reject(error); else resolve();
        };
        // Rejecting before process-exit makes the transport close the reader and drop frames still in the pipe.
        const afterExit = (failed: boolean, error?: unknown) => {
          if (aborting) return;
          if (failed && exited() && !reported) {
            armGrace();
            void whenReported.then(() => settle(true, error));
            return;
          }
          settle(failed, error);
        };
        const abort = () => {
          if (aborting || settled) return;
          aborting = true;
          stdin.destroy();
          child.kill("SIGKILL");
          // The generation fence must outlive queued bytes and their native reader.
          void processClosed.then(() => settle(true, writeSignal.reason));
        };
        writeSignal.addEventListener("abort", abort, { once: true });
        if (!stdin.writable) {
          afterExit(true, new Error("Codex launcher stdin is closed"));
          return;
        }
        try {
          stdin.write(frame, (error) => afterExit(error != null, error));
        } catch (error) {
          afterExit(true, error);
        }
      });
    },
  };
}
