import { jobServiceHttpServer } from "./job-service-http.ts";
import { JobBrokerClient } from "./job-broker-client.ts";
import { brokerClientConfiguration } from "./job-broker-api-contract.ts";
import { chmod, chown, lstat, realpath, unlink, open } from "node:fs/promises";
import { createConnection } from "node:net";
import { constants } from "node:fs";
import { parseArgs } from "node:util";
import { dirname } from "node:path";
import { z } from "zod";
import { JobRuntime, runtimePolicyDigest } from "./job-runtime.ts";
import { RuntimeState, RuntimeRefused, runtimeAdoption } from "./job-runtime-state.ts";
import { runtimeClientConfiguration } from "./job-runtime-client.ts";
import { JobDocker, dockerConfiguration } from "./job-docker.ts";
import { JobWorkspaces, workspaceClientConfiguration } from "./job-workspace-client.ts";
import { JobEgress, egressConfiguration, jobEgressPolicyDigest } from "./job-egress.ts";
import { runtimeAdoptionMatches, runtimeAdoptionReply, runtimeLifecycleReply, runtimeCoverageSettledFor, maximumRuntimeReplyBytes } from "./job-runtime-api-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { authenticateUnixPeer } from "./unix-peer.ts";

const legacyConfiguration = z.strictObject({ version: z.literal(1), installationId: z.uuid(), directory: z.string().startsWith("/"),
  docker: dockerConfiguration, workspaces: workspaceClientConfiguration, egress: egressConfiguration, api: runtimeClientConfiguration,
  clientUids:z.array(z.int().min(1000).max(65535)).max(16).default([]) });
export const runtimeCheckoutConfiguration=z.strictObject({broker:brokerClientConfiguration});
const checkoutConfiguration = legacyConfiguration.extend({ version: z.literal(2), checkout: runtimeCheckoutConfiguration });
export const jobRuntimeConfiguration = z.discriminatedUnion("version", [legacyConfiguration, checkoutConfiguration, checkoutConfiguration.extend({ version: z.literal(3) })]);
export const jobRuntimePolicyDigest = (config: z.infer<typeof jobRuntimeConfiguration>) =>
  runtimePolicyDigest({ docker: config.docker, workspaces: config.workspaces, networkPolicyDigest: jobEgressPolicyDigest(config.egress),
    ...(config.version === 1 ? { version: 1 } as const : { version: config.version, broker: config.checkout.broker }) });
export async function openJobRuntime(input: unknown) {
  const config = jobRuntimeConfiguration.parse(input);
  if (config.api.executionUid !== process.getuid?.() || config.api.executionGid !== process.getgid?.()) throw new RuntimeRefused("host_unqualified");
  const stage = (phase: string) => process.stderr.write(JSON.stringify({ event: "crew.runtime.bootstrap", phase, installationId: config.installationId }) + "\n");
  const policyDigest = jobRuntimePolicyDigest(config);
  stage("state");
  const state = await RuntimeState.open({ directory: config.directory, installationId: config.installationId, policyDigest,
    protocolVersion: config.version === 3 ? 4 : config.version === 2 ? 3 : 2 });
  stage("docker");
  const docker = await JobDocker.open(config.docker, config.installationId);
  stage("egress");
  const networks = await JobEgress.open({ state, docker }, config.egress);
  const workspaces=new JobWorkspaces(config.workspaces);
  const checkout = (() => {
    if (config.version === 1) return { kind: "disabled" } as const;
    if (config.checkout.broker.clientGid === config.api.executionGid || config.checkout.broker.clientGid === config.api.clientGid ||
        !process.getgroups?.().includes(config.checkout.broker.clientGid)) throw new RuntimeRefused("host_unqualified");
    return { kind: "enabled", qualification: config.version === 3 ? "enabled" : "disabled", broker: new JobBrokerClient(config.checkout.broker),
      starts:{claim:(input:unknown)=>workspaces.claimRuntimeStart(input)} } as const;
  })();
  const runtime = new JobRuntime({ state, docker, workspaces, networks, checkout });
  return { runtime, state, config };
}

export async function readJobRuntimeConfiguration(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.uid !== 0 || metadata.nlink !== 1 || (metadata.mode & 0o022) || metadata.size > 65536) throw new RuntimeRefused("host_unqualified");
    const config = jobRuntimeConfiguration.parse(JSON.parse(await file.readFile("utf8")));
    if (config.version !== 1 && (metadata.gid !== config.api.executionGid || (metadata.mode & 0o7777) !== 0o640)) throw new RuntimeRefused("host_unqualified");
    return config;
  } finally { await file.close(); }
}

/** Crew workers join only the API's client group, not the execution account's
 * primary group or Docker socket directory. No control socket enters a job. */
export async function jobRuntimeServer(runtime: JobRuntime, input: { socketPath: string; clientGid: number },clientUids:readonly number[]=[]) {
  const config = z.strictObject({ socketPath: z.string().startsWith("/"), clientGid: z.int().min(1000) }).parse(input);
  const uid = process.getuid?.(), directory = dirname(config.socketPath), metadata = await lstat(directory);
  if (uid === undefined || uid < 1000 || config.clientGid === process.getgid?.() || !process.getgroups?.().includes(config.clientGid) ||
      !metadata.isDirectory() || metadata.uid !== uid || (metadata.mode & 0o027) || await realpath(directory) !== directory) throw new RuntimeRefused("host_unqualified");
  await chown(directory, uid, config.clientGid); await chmod(directory, 0o750);
  try {
    const socket = await lstat(config.socketPath);
    if (!socket.isSocket() || socket.uid !== uid || socket.gid !== config.clientGid || (socket.mode & 0o7777) !== 0o660) throw new RuntimeRefused("host_unqualified");
    await new Promise<void>((resolve, reject) => {
      const peer = createConnection(config.socketPath);
      const timer = setTimeout(() => { peer.destroy(); reject(new RuntimeRefused("runtime_recovery_required")); }, 1000);
      peer.once("connect", () => { peer.destroy(); clearTimeout(timer); reject(new RuntimeRefused("runtime_busy")); });
      peer.once("error", error => { clearTimeout(timer); if ("code" in error && error.code === "ECONNREFUSED") resolve(); else reject(new RuntimeRefused("runtime_recovery_required")); });
    });
    await unlink(config.socketPath);
  } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  await runtime.preflight();
  const server = jobServiceHttpServer(async (request, response) => {
    const send = (status: number, body: unknown) => {
      if (response.destroyed) return;
      const encoded = JSON.stringify(body); if (Buffer.byteLength(encoded) > maximumRuntimeReplyBytes) throw new RuntimeRefused("runtime_capacity");
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" }); response.end(encoded);
    };
    if (request.method !== "POST") { request.resume(); send(404, { code: "not_found" }); return; }
    try {
      try{await authenticateUnixPeer(request.socket,[0,...(uid===undefined?[]:[uid]),...clientUids]);}
      catch{request.resume();send(403,{code:"host_unqualified"});return;}
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 600000) { send(413, { code: "request_too_large" }); request.destroy(); return; }
        chunks.push(chunk);
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      switch (request.url) {
        case "/v1/provision-candidates": send(200, await runtime.provisionCandidates(body)); return;
        case "/v1/candidate-capture": send(200, await runtime.candidateCapture(body)); return;
        case "/v1/candidate-control": send(200, await runtime.candidateControl(body)); return;
        case "/v1/inventory": z.strictObject({}).parse(body); send(200, await runtime.inventory()); return;
        case "/v1/adopt": {
          const input = runtimeAdoption.parse(body), reply = runtimeAdoptionReply.parse({ generation: await runtime.adopt(input), coverage: await runtime.inventory() });
          if (!runtimeAdoptionMatches(input, reply)) throw new RuntimeRefused("runtime_recovery_required"); send(200, reply); return;
        }
        case "/v1/authorize-linked-operation": send(200, await runtime.authorizeLinkedOperation(body)); return;
        case "/v1/inspect-linked-scope": send(200, await runtime.inspectLinkedScope(body)); return;
        case "/v1/capture-workspace": send(200, await runtime.captureWorkspace(body)); return;
        case "/v1/dispatch-checkout": send(200, await runtime.dispatchCheckout(body)); return;
        case "/v1/dispatch-qualification": send(200, await runtime.dispatchQualification(body)); return;
        case "/v1/dispatch": send(200, await runtime.dispatch(body)); return;
        case "/v1/status": send(200, await runtime.status(body)); return;
        case "/v1/progress": send(200, await runtime.progress(body)); return;
        case "/v1/terminate": case "/v1/quiesce": {
          const scope = effectScope.parse(body), quiesced = request.url === "/v1/quiesce";
          if (quiesced) await runtime.quiesce(scope); else await runtime.terminate(scope);
          const reply = runtimeLifecycleReply.parse({ scope, coverage: await runtime.inventory() });
          if (!runtimeCoverageSettledFor(reply.coverage, scope, quiesced)) throw new RuntimeRefused("runtime_recovery_required"); send(200, reply); return;
        }
        case "/v1/acknowledge": send(200, await runtime.acknowledge(body)); return;
        default: send(404, { code: "not_found" }); return;
      }
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) send(400, { code: "invalid_request" });
      else if (error instanceof RuntimeRefused) send(error.code === "runtime_busy" || error.code === "runtime_capacity" ? 429 : error.code === "stale_generation" || error.code === "runtime_conflict" ? 409 : 503, { code: error.code });
      else send(503, { code: "runtime_recovery_required" });
    }
  }, () => runtime.close());
  server.maxConnections = 32; server.maxRequestsPerSocket = 1;
  server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
  try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(config.socketPath, () => { server.off("error", reject); resolve(); }); }); }
  catch (error) { runtime.close(); throw error; }
  try { await chown(config.socketPath, uid, config.clientGid); await chmod(config.socketPath, 0o660); }
  catch (error) { server.close(); throw error; }
  return server;
}

if (import.meta.main) {
  try {
    const args = parseArgs({ options: { config: { type: "string" } }, strict: true, allowPositionals: false }).values;
    if (!args.config) throw new RuntimeRefused("host_unqualified");
    const { runtime, config } = await openJobRuntime(await readJobRuntimeConfiguration(args.config));
    const server = await jobRuntimeServer(runtime, { socketPath: config.api.socket, clientGid: config.api.clientGid },config.clientUids);
    let closing = false;
    const shutdown = () => {
      if (closing) return; closing = true;
      void (async () => {
        const stopped = await Promise.allSettled([server.stop()]);
        const runtimeStopped = await Promise.allSettled([runtime.shutdown()]);
        if ([...stopped, ...runtimeStopped].some(result => result.status === "rejected")) {
          process.stderr.write('{"event":"crew.runtime.shutdown_refused","code":"runtime_recovery_required"}\n'); process.exitCode = 1;
        } else process.stderr.write('{"event":"crew.runtime.stopped"}\n');
      })();
    };
    process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
    process.stderr.write(JSON.stringify({ event: "crew.runtime.ready" }) + "\n");
  } catch (error) {
    process.stderr.write(JSON.stringify({ event: "crew.runtime.startup_refused", code: error instanceof RuntimeRefused ? error.code : "host_unqualified" }) + "\n");
    process.exitCode = 1;
  }
}
