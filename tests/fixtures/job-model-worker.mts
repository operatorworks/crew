import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { MemberStore } from "../../src/service/store.ts";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";

const { config, input, url } = JSON.parse(await readFile(process.argv[2], "utf8"));
const pool = new Pool({ connectionString: url });
const model = fauxProvider({ api: "crew-durable-model-cycle" }).getModel();
const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
const stream = () => {
  const output = createAssistantMessageEventStream(), text = "Surviving partial reply e\u0301";
  output.push({ type: "text_delta", contentIndex: 0, delta: text, partial: { ...fauxAssistantMessage(text), api: model.api, provider: model.provider, model: model.id } });
  process.stdout.write("provider-entered\n"); return output;
};
modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], auth: { apiKey: { name: "Offline fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
try {
  await withJobModelWorker(config, new MemberStore(pool), worker => worker.advance(input,
    { profile: { model, modelRuntime, instructions: "Actual worker-loss fixture" }, signal: new AbortController().signal }));
} finally { await pool.end(); }
