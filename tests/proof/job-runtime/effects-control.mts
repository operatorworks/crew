import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, chown, readFile } from "node:fs/promises";
import { z } from "zod";
import { JobRuntimeClient, runtimeClientConfiguration } from "../../../src/service/job-runtime-client.ts";
import { JobBrokerClient } from "../../../src/service/job-broker-client.ts";
import { brokerClientConfiguration } from "../../../src/service/job-broker-api-contract.ts";
import { JobCandidateClient } from "../../../src/service/job-candidate-client.ts";
import { JobEffects } from "../../../src/service/job-effects.ts";
import { runtimeAdoption } from "../../../src/service/job-runtime-state.ts";
import { effectScope } from "../../../src/service/job-operation-contract.ts";

// Application-account lifecycle control for the adversarial Docker journey.
// The trusted runtime has a separate broker group and private SQL config;
// the model helper receives neither. This worker has no execution group.
assert.equal(process.getuid?.(), 61001); assert.equal(process.getgid?.(), 61002);
const config = z.strictObject({ api: runtimeClientConfiguration, broker: brokerClientConfiguration, installationId: z.uuid(),
  socket: z.string().startsWith("/run/crew-job-runtime-proof/effects/"), jobs: z.tuple([z.uuid(), z.uuid(), z.uuid()]) }).parse(JSON.parse(await readFile(process.argv[2], "utf8")));
assert.equal(process.getgroups?.().includes(config.api.executionGid), false); assert.equal(process.getgroups?.().includes(2000), false);
const runtime = new JobRuntimeClient(config.api), allocator = new JobCandidateClient(await runtime.provisionCandidates({}), runtime), broker = new JobBrokerClient(config.broker);
const effects = new JobEffects({ installationId: config.installationId, runtimePolicyDigest: (await runtime.inventory()).registry.policyDigest,
  broker: config.broker.identity, allocator: allocator.config }, { runtime, broker, allocator });
const call = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("adopt"), input: runtimeAdoption }),
  z.strictObject({ action: z.literal("terminate"), input: effectScope }),
  z.strictObject({ action: z.literal("quiesce"), input: effectScope }),
]);
const server = createServer({ maxHeaderSize: 4096 }, async (request, response) => {
  const send = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json", connection: "close" }); response.end(JSON.stringify(body)); };
  try {
    if (request.method !== "POST" || request.url !== "/lifecycle") { request.resume(); send(404, {}); return; }
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 2048) throw new Error("fixture_request_limit"); chunks.push(chunk); }
    const value = call.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!config.jobs.includes(value.input.jobId)) throw new Error("fixture_scope_refused");
    switch (value.action) {
      case "adopt": send(200, { result: (await effects.adopt(value.input)).generation }); break;
      case "terminate": { const result = await effects.terminate(value.input); send(200, { result: result.coverage.runtime.registry.attempts.filter(attempt => attempt.jobId === value.input.jobId) }); break; }
      case "quiesce": await effects.quiesce(value.input); send(200, { result: null }); break;
      default: { const exhaustive: never = value; return exhaustive; }
    }
  } catch { process.stderr.write('{"event":"crew.proof.effects_refused"}\n'); if (!response.destroyed) send(503, { code: "effects_recovery_required" }); }
});
await new Promise<void>(resolve => server.listen(config.socket, resolve)); await chown(config.socket, 61001, config.api.clientGid); await chmod(config.socket, 0o660);
let closing = false;
process.once("SIGTERM", () => { if (closing) return; closing = true; server.close(); });
process.stderr.write('{"event":"crew.proof.effects_ready"}\n');
