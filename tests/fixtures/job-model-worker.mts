import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { createAssistantMessageEventStream, createProvider, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { MemberStore } from "../../src/service/store.ts";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";

const { config, input, url } = JSON.parse(await readFile(process.argv[2], "utf8"));
const pool = new Pool({ connectionString: url });
const model = fauxProvider({ api: "crew-durable-model-cycle" }).getModel();
const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
const stream = () => { process.stdout.write("provider-entered\n"); return createAssistantMessageEventStream(); };
modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], auth: { apiKey: { name: "Offline fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
try {
  await withJobModelWorker(config, new MemberStore(pool), worker => worker.advance(input,
    { profile: { model, modelRuntime, instructions: "Actual worker-loss fixture" }, signal: new AbortController().signal }));
} finally { await pool.end(); }
