import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall,
  InMemoryCredentialStore, InMemoryModelsStore, type Context, type AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobModelSegments } from "../../src/service/job-model-segments.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobEpisodes } from "../../src/service/job-episodes.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";

export async function modelFixture(t: TestContext, tools: boolean | ((context: Context, ordinal: number) => AssistantMessage) = false,
  publish?: (output: ReturnType<typeof createAssistantMessageEventStream>, message: AssistantMessage) => void, initialText?: string,
  database?:Awaited<ReturnType<typeof nativeDatabase>>) {
  const { store, pool, auth } = database??await nativeDatabase(t), actor = await enrolled(auth), jobs = new JobStore(), executions = new JobExecutions(), models = new JobModelSegments();
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" }), jobId = randomUUID(), commandId = randomUUID();
  const text = initialText ?? "  Preserve e\u0301 exactly.\n";
  await auth.within(actor.header, (db, device) => jobs.create(db, device, member.memberId, { jobId, commandId, title: "Model cycle", text }));
  const job = await store.transaction(db => jobs.get(db, actor.ownerId, jobId));
  const claim = await store.transaction(db => executions.acquire(db, { ownerId: actor.ownerId, jobId }));
  assert.equal(claim.kind, "acquired"); if (claim.kind !== "acquired") throw new Error("No execution claim");
  const execution = claim.execution, scope = { ownerId: actor.ownerId, jobId, workerId: execution.workerId, generation: execution.generation };
  // This synthetic model isolates the 2 MiB checkpoint contract. The actual
  // exposed Go windows and payload encoding are qualified separately.
  const model = { ...fauxProvider({ api: "crew-durable-model-cycle" }).getModel(), contextWindow: 4_000_000 };
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  let requests = 0;
  const stream = (_model: unknown, context: Context) => {
    requests++; const output = createAssistantMessageEventStream();
    const message = { ...(typeof tools === "function" ? tools(context, requests) : tools ? fauxAssistantMessage([fauxToolCall("read_file", { path: "source.txt" }, { id: "native-read" })], { stopReason: "toolUse" }) : fauxAssistantMessage("Native reply.")),
      api: model.api, provider: model.provider, model: model.id };
    output.push({ type: "start", partial: fauxAssistantMessage("") });
    assert.ok(message.stopReason === "toolUse" || message.stopReason === "stop");
    if (publish) publish(output, message);
    else output.push({ type: "done", reason: message.stopReason, message });
    return output;
  };
  modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], auth: { apiKey: { name: "Offline fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
  const checkpoint = await store.transaction(async db => {
    const commands = new JobCommands(), key = { ownerId: actor.ownerId, jobId };
    await commands.initialize(db, key, { api: model.api, provider: model.provider, id: model.id });
    await commands.applyMessage(db, { ...key, commandId });
    const { rows: [row] } = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [job.activeEpisode]);
    return parseCodingCheckpoint(row.checkpoint);
  });
  const input = { ...scope, episodeId: job.activeEpisode };
  const proof = { workerId: scope.workerId, terminatedAt: new Date().toISOString(), evidenceDigest: "a".repeat(64) };
  const profile = { model, modelRuntime, instructions: "Propose explicit tools only. The host owns physical execution." };
  return { store, pool, auth, actor, jobs, models, executions, scope, input, checkpoint, proof, profile, requests: () => requests,
    readCheckpoint: async () => (await pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [job.activeEpisode])).rows[0].checkpoint,
    async start() {
      await store.transaction(db => new JobEpisodes().pinProfile(db, { ownerId: scope.ownerId, jobId }, profile));
      const saved = await store.transaction(db => models.reserve(db, input));
      const target = { ...scope, segmentId: saved.segmentId };
      assert.equal((await store.transaction(db => models.claimStart(db, target))).kind, "start");
      const result = await runCodingPiSegment({ checkpoint, segmentId: saved.segmentId, signal: new AbortController().signal }, profile);
      return { saved, target, completion: { ...target, checkpoint: result.checkpoint, text: result.text, usage: result.usage, termination: proof } };
    } };
}
