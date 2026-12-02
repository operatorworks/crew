import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";
import { createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, contentText,
  InMemoryCredentialStore, InMemoryModelsStore, type Context } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { MemberStore } from "../../../src/service/store.ts";
import { DeviceAuth, sha256 } from "../../../src/service/device-auth.ts";
import { JobStore } from "../../../src/service/job-store.ts";
import { JobOperations } from "../../../src/service/job-operations.ts";
import { JobRuntimeClient, runtimeClientConfiguration } from "../../../src/service/job-runtime-client.ts";
import { JobToolRelay } from "../../../src/service/job-tool-relay.ts";
import { deliverCodingResult } from "../../../src/service/job-coding-results.ts";
import { appendCodingOwnerMessage, createCodingCheckpoint, parseCodingCheckpoint, codingAcknowledgement } from "../../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../../src/service/pi-coding.ts";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";

assert.equal(process.getuid?.(), 61001); assert.equal(process.getgid?.(), 61002);
const mode = z.enum(["start", "resume", "finish"]).parse(process.argv[3]);
const config = z.strictObject({ database: z.string().url(), ownerId: z.uuid(), jobId: z.uuid(), api: runtimeClientConfiguration }).parse(JSON.parse(await readFile(process.argv[2], "utf8")));
const pool = new Pool({ connectionString: config.database }), store = new MemberStore(pool), journal = new JobOperations(), client = new JobRuntimeClient(config.api);
const scope = { ownerId: config.ownerId, jobId: config.jobId, generation: 1 };
const model = fauxProvider({ api: "crew-runtime-relay-fixture" }).getModel();
const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
let requests = 0;
const stream = (_model: unknown, context: Context) => {
  requests++; assert.equal(requests, 1);
  let message;
  if (mode === "start") {
    assert.equal(context.messages.filter(message => message.role === "toolResult").length, 0);
    message = fauxAssistantMessage([fauxToolCall("run_command", { command: "printf relay_once >> relay-effects; sleep 2; printf native_completion", purpose: "test" }, { id: "relay-native-command" })], { stopReason: "toolUse" });
  } else {
    const results = context.messages.filter(message => message.role === "toolResult");
    assert.equal(results.length, 1); assert.equal(results[0].toolCallId, "relay-native-command");
    const actual = JSON.parse(contentText(results[0].content)); assert.equal(actual.stdout.text, "native_completion"); assert.equal(actual.exitCode, 0);
    assert.ok(!JSON.stringify(context.messages).includes(codingAcknowledgement));
    message = fauxAssistantMessage("Continued from the retained runtime result.");
  }
  const out = createAssistantMessageEventStream();
  const response = { ...message, api: model.api, provider: model.provider, model: model.id };
  out.push({ type: "start", partial: fauxAssistantMessage("") }); out.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message: response }); return out;
};
modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], auth: { apiKey: { name: "Offline fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
const profile = { model, modelRuntime, instructions: "Propose tools only. The host alone dispatches repository operations." };
async function checkpoint() {
  const { rows: [row] } = await pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2", [config.ownerId, config.jobId]);
  return parseCodingCheckpoint(row?.checkpoint);
}
try {
  if (mode === "start") {
    await store.migrate();
    const auth = new DeviceAuth(store);
    const { invitation } = await store.transaction(db => auth.invitation(db, config.ownerId));
    const deviceId = randomUUID(), bearer = `crewd.${deviceId}.${randomBytes(32).toString("base64url")}`;
    await auth.redeem({ invitation, deviceId, bearerDigest: sha256(bearer).toString("hex"), name: "Fixture worker", platform: "macos" }, randomUUID());
    const member = await store.spawn({ ownerId: config.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" }), jobs = new JobStore();
    await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.create(db, actor, member.memberId, { jobId: config.jobId, commandId: randomUUID(), title: "Actual runtime relay", text: "Run one operation" }));
    const job = await store.transaction(db => jobs.get(db, config.ownerId, config.jobId));
    const adoption = { ownerId: config.ownerId, jobId: config.jobId, previousGeneration: 0, adoptionId: randomUUID() };
    assert.equal(await store.transaction(db => journal.adopt(db, adoption)), 1);
    const { ownerId: _ownerId, ...runtimeAdoption } = adoption; assert.equal(await client.adopt(runtimeAdoption), 1);
    const initial = appendCodingOwnerMessage(createCodingCheckpoint({ jobId: config.jobId, episodeId: job.activeEpisode,
      model: { id: model.id, api: model.api, provider: model.provider } }), { commandId: randomUUID(), text: "Run one isolated command.", timestamp: Date.now() });
    const proposed = await runCodingPiSegment({ checkpoint: initial, segmentId: randomUUID(), signal: new AbortController().signal }, profile);
    assert.equal(proposed.kind, "proposed");
    await store.transaction(db => db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$3 WHERE owner_id=$1 AND job_id=$2", [config.ownerId, config.jobId, JSON.stringify(proposed.checkpoint)]));
    const relay = new JobToolRelay({ store, runtime: { dispatch: async value => {
      await client.dispatch(value);
      // Simulate the worker dying after the runtime accepted the start but before
      // the relay can retain its reply or deliver anything to the native session.
      process.exit(73);
    }, status: value => client.status(value), acknowledge: value => client.acknowledge(value) } });
    if (proposed.kind !== "proposed") throw new Error("Missing tool proposal");
    const call = proposed.proposals[0];
    await relay.advance({ ...scope, episodeId: job.activeEpisode, nativeCallId: call.nativeCallId, request: call.request });
    throw new Error("Lost-reply process must exit inside dispatch");
  }
  const prior = await checkpoint(), relay = new JobToolRelay({ store, runtime: client });
  const request = { ...scope, episodeId: prior.episodeId, nativeCallId: "relay-native-command",
    request: { kind: "command", command: "printf relay_once >> relay-effects; sleep 2; printf native_completion", purpose: "test" } };
  let saved = await relay.advance(request);
  for (let i = 0; saved.state.kind !== "completed" && i < 600; i++) { await delay(100); saved = await relay.advance(request); }
  assert.equal(saved.state.kind, "completed"); assert.equal(saved.delivered, false);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE native_call_id='relay-native-command'")).rows[0].n, 1);
  await relay.releaseResult({ ...scope, operationId: saved.operationId });
  if (mode === "resume") process.exit(74); // SQL completion committed; native delivery still absent.
  const target = { ...scope, operationId: saved.operationId, attemptId: saved.attemptId };
  await assert.rejects(store.transaction(async db => { await deliverCodingResult(db, target); throw new Error("Delivery transaction rolled back"); }), /rolled back/);
  assert.equal(canonicalDigest(await checkpoint()), canonicalDigest(prior));
  assert.equal((await store.transaction(db => journal.get(db, { ownerId: config.ownerId, operationId: saved.operationId }))).delivered, false);
  const delivered = await store.transaction(db => deliverCodingResult(db, target));
  assert.deepEqual(await store.transaction(db => deliverCodingResult(db, target)), delivered);
  const finished = await runCodingPiSegment({ checkpoint: await checkpoint(), segmentId: randomUUID(), signal: new AbortController().signal }, profile);
  assert.equal(finished.kind, "complete"); assert.equal(finished.text, "Continued from the retained runtime result.");
  const readRequest = { ...scope, episodeId: prior.episodeId, nativeCallId: "fixture-effect-count", request: { kind: "read", path: "relay-effects" } };
  let read = await relay.advance(readRequest);
  for (let i = 0; read.state.kind !== "completed" && i < 600; i++) { await delay(100); read = await relay.advance(readRequest); }
  assert.equal(read.state.kind, "completed"); if (read.state.kind !== "completed") throw new Error("Missing count readback");
  assert.equal(JSON.parse(read.state.result.text).text, "relay_once");
  await relay.releaseResult({ ...scope, operationId: read.operationId });
  const serverVersion = (await pool.query("SHOW server_version")).rows[0].server_version;
  process.stdout.write(JSON.stringify({ codingRuntimeRelay: "passed", postgresqlVersion: serverVersion, workerUid: process.getuid?.(), workerPrimaryGid: process.getgid?.(),
    actualConfinedPiWorker: true, committedSqlBeforeRuntime: true, workerDeathAfterDispatchRecovered: true, oneLogicalAttempt: true,
    actualWorkspaceEffectCount: 1, completionSurvivedNativeDeliveryLoss: true, deliveryRollbackAtomic: true, storedResultReachedFreshPiWorker: true,
    modelRequestsInFinishProcess: requests, operationId: saved.operationId, attemptId: saved.attemptId }));
} finally { await pool.end(); }
