import { RestoredJobHistory } from "./job-restored-history.ts";
import { createConnection } from "node:net";
import { constants } from "node:fs";
import { chmod, chown, lstat, open, realpath, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { JobBroker } from "./job-broker.ts";
import { BrokerState, BrokerStateRefused } from "./job-broker-state.ts";
import { BrokerProcesses } from "./job-broker-processes.ts";
import { JobPhysicalStarts } from "./job-physical-start.ts";
import { JobWorkspaces } from "./job-workspace-client.ts";
import { JobBrokerCredentials } from "./job-broker-credentials.ts";
import { JobBrokerCandidates } from "./job-broker-candidates.ts";
import { brokerRegistryIdentity } from "./job-broker-contract.ts";
import { brokerApiReply, brokerApiRequest, brokerClientConfiguration, brokerReplyMatches, maximumBrokerReplyBytes, maximumBrokerRequestBytes } from "./job-broker-api-contract.ts";
import { jobBrokerConfiguration, jobBrokerPolicyDigest } from "./job-broker-configuration.ts";
import { brokerArtifactRead, brokerArtifactSelection } from "./job-broker-artifact-contract.ts";
import { brokerCandidateRead } from "./job-candidate-stream.ts";
import { brokerHttpServer } from "./job-broker-http.ts";
import { authenticateUnixPeer } from "./unix-peer.ts";

const hold = () => new BrokerStateRefused("broker_recovery_required");
function rootRequired() { if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.getgid?.() !== 0 || process.getegid?.() !== 0) throw hold(); }
async function protectedAncestors(path: string) {
  if (await realpath(path) !== path) throw hold();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = await lstat(parent); if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw hold(); if (parent === "/") break;
  }
}
export async function readJobBrokerConfiguration(path: string) {
  rootRequired(); await protectedAncestors(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n || (before.mode & 0o077n) || before.size < 1n || before.size > 131072n) throw hold();
    const buffer = Buffer.alloc(131073); let bytes = 0;
    while (bytes < buffer.length) { const next = await file.read(buffer, bytes, buffer.length - bytes, null); if (!next.bytesRead) break; bytes += next.bytesRead; }
    const after = await file.stat({ bigint: true }), named = await lstat(path, { bigint: true });
    if (bytes !== Number(before.size) || after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.nlink !== 1n ||
      named.ino !== before.ino || named.dev !== before.dev || named.ctimeNs !== before.ctimeNs) throw hold();
    return jobBrokerConfiguration.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytes))));
  } finally { await file.close(); }
}

/** Initialization is an explicit provisioning operation. Ordinary service
 * startup always opens the retained marker and registry. */
export async function openJobBroker(input: unknown, mode: "open" | "initialize" = "open") {
  rootRequired(); const config = jobBrokerConfiguration.parse(input), policyDigest = jobBrokerPolicyDigest(config);
  if (mode === "initialize" && config.history) throw hold();
  if ((await lstat(config.directory, { bigint: true })).dev.toString() === config.workspaces.device) throw hold();
  const state = await BrokerState.openRoot({ mode, configuration: { directory: config.directory, installationId: config.installationId,
    instanceId: config.instanceId, policyDigest, lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD) } });
  const history = new RestoredJobHistory({ currentBroker: { installationId: config.installationId, instanceId: config.instanceId, policyDigest },
    restoration: (await state.privateSnapshot()).restoredFrom ?? null, selector: config.history ?? null });
  const processes = await BrokerProcesses.open({ cgroupRoot: config.dispatch.cgroupRoot, credentialUid: config.dispatch.credentialUid });
  const pool = new Pool({ connectionString: config.databaseUrl, max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 1000,
    statement_timeout: 15000, lock_timeout: 10000, query_timeout: 20000, application_name: "crew-job-broker" });
  pool.on("error", () => process.stderr.write('{"event":"crew.broker.database_unavailable"}\n'));
  const workspaces = new JobWorkspaces(config.workspaces);
  const broker = new JobBroker({ state, processes, history, starts: new JobPhysicalStarts(pool), workspaces, credentials: new JobBrokerCredentials(config.credentials),
    candidates: new JobBrokerCandidates({ workspaces, configuration: { installationId: config.installationId, executionUid: config.executionUid } }), configuration: config.dispatch });
  const api = brokerClientConfiguration.parse({ ...config.api, identity: { installationId: config.installationId, instanceId: config.instanceId, policyDigest } });
  let closing: Promise<void> | null = null;
  const close = () => closing ??= (async () => {
    try { await broker.shutdown(); }
    finally { const results = await Promise.allSettled([pool.end(), processes.close()]); if (results.some(result => result.status === "rejected")) throw hold(); }
  })();
  try { await broker.preflight(); } catch (error) { await close(); throw error; }
  broker.startMaintenance();
  return { broker, state, config, api, close };
}

/** The caller owns shutdown and resource closure. The Unix group grants only
 * trusted application workers access; job processes never receive this socket. */
export async function jobBrokerServer(broker: JobBroker, input: unknown,clientUids:readonly number[]=[]) {
  rootRequired(); const config = brokerClientConfiguration.parse(input), directory = dirname(config.socket);
  await protectedAncestors(directory);
  const parent = await lstat(directory);
  if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022)) throw hold();
  const actual = await broker.inventory();
  if (canonicalDigest(brokerRegistryIdentity.strip().parse(actual.registry)) !== canonicalDigest(config.identity)) throw hold();
  try {
    const existing = await lstat(config.socket);
    if (!existing.isSocket() || existing.uid !== 0 || existing.gid !== config.clientGid || (existing.mode & 0o7777) !== 0o660) throw hold();
    await new Promise<void>((resolve, reject) => {
      const peer = createConnection(config.socket), timer = setTimeout(() => { peer.destroy(); reject(hold()); }, 1000);
      peer.once("connect", () => { clearTimeout(timer); peer.destroy(); reject(new BrokerStateRefused("broker_busy")); });
      peer.once("error", error => { clearTimeout(timer); peer.destroy(); if ("code" in error && error.code === "ECONNREFUSED") resolve(); else reject(hold()); });
    });
    await unlink(config.socket);
  } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  await chown(directory, 0, config.clientGid); await chmod(directory, 0o750);
  const server = brokerHttpServer(async (request, response, classify) => {
    const send = (status: number, body: unknown) => {
      if (response.destroyed) return; if (response.headersSent) { response.destroy(); return; }
      const encoded = JSON.stringify(body); if (Buffer.byteLength(encoded) > maximumBrokerReplyBytes) throw hold();
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" }); response.end(encoded);
    };
    if (request.method !== "POST" || !["/v1/broker", "/v1/broker/artifact", "/v1/broker/candidate"].includes(request.url ?? "")) { request.resume(); send(404, { code: "not_found" }); return; }
    try {
      try{await authenticateUnixPeer(request.socket,[0,...clientUids]);}
      catch{request.resume();send(403,{code:"broker_recovery_required"});return;}
      let bytes = 0; const chunks: Buffer[] = [];
      for await (const chunk of request) { bytes += chunk.length; if (bytes > maximumBrokerRequestBytes) { send(413, { code: "request_too_large" }); request.destroy(); return; } chunks.push(chunk); }
      const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
      if (request.url === "/v1/broker/candidate") {
        const read = brokerCandidateRead.parse(decoded), digest = canonicalDigest(read.candidate);
        if (canonicalDigest(read.expectedIdentity) !== canonicalDigest(config.identity)) throw new BrokerStateRefused("broker_conflict");
        if (!classify("ordinary")) throw new BrokerStateRefused("broker_busy");
        const disconnected = new AbortController(), closed = () => { if (!response.writableFinished) disconnected.abort(); };
        response.once("close", closed);
        try {
          await broker.readCandidate(read, response, {
            ready: () => response.writeHead(200, { "content-type": "application/vnd.crew.candidate.v1", "cache-control": "no-store", connection: "close",
              trailer: "x-crew-candidate-verified", "x-crew-candidate-receipt": digest, "x-crew-broker-identity": canonicalDigest(config.identity) }),
            verified: () => response.addTrailers({ "x-crew-candidate-verified": digest }),
          }, AbortSignal.any([disconnected.signal, AbortSignal.timeout(180000)]));
        } finally { response.removeListener("close", closed); }
        return;
      }
      if (request.url === "/v1/broker/artifact") {
        const read = brokerArtifactRead.parse(decoded), descriptor = brokerArtifactSelection(read);
        if (canonicalDigest(read.expectedIdentity) !== canonicalDigest(config.identity)) throw new BrokerStateRefused("broker_conflict");
        if (!classify("ordinary")) throw new BrokerStateRefused("broker_busy");
        const disconnected = new AbortController(), closed = () => { if (!response.writableFinished) disconnected.abort(); };
        response.once("close", closed);
        try {
          await broker.readArtifact(read, response, {
            ready: () => response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", connection: "close",
              trailer: "x-crew-artifact-verified", "x-crew-artifact-descriptor": canonicalDigest(descriptor), "x-crew-broker-identity": canonicalDigest(config.identity) }),
            verified: () => response.addTrailers({ "x-crew-artifact-verified": descriptor.digest }),
          }, AbortSignal.any([disconnected.signal, AbortSignal.timeout(180000)]));
        } finally { response.removeListener("close", closed); }
        return;
      }
      const call = brokerApiRequest.parse(decoded);
      if (canonicalDigest(call.expectedIdentity) !== canonicalDigest(config.identity)) throw new BrokerStateRefused("broker_conflict");
      if (!classify(call.action === "terminate" || call.action === "quiesce" || call.action==="watch_cancel" ? "control" : "ordinary")) throw new BrokerStateRefused("broker_busy");
      let body: object;
      switch (call.action) {
        case "history_operation": body = { action: call.action, target: call.input, result: await broker.historyOperation(call.input) }; break;
        case "inventory": body = { action: call.action, coverage: await broker.inventory() }; break;
        case "adopt": body = { action: call.action, generation: await broker.adopt(call.input), coverage: await broker.inventory() }; break;
        case "prepare_workspace": body = { action: call.action, preparation: await broker.prepareWorkspace(call.input) }; break;
        case "dispatch": body = { action: call.action, attempt: await broker.dispatch(call.input) }; break;
        case "status": body = { action: call.action, attempt: await broker.status(call.input) }; break;
        case "read_dispatch": body = { action: call.action, probe: await broker.readDispatch(call.input) }; break;
        case "read_status": body = { action: call.action, ...await broker.readStatus(call.input) }; break;
        case "authorize_publication": body={action:call.action,grant:await broker.authorizePublication(call.input)}; break;
        case "inspect_publication_scope": body = { action: call.action, scope: await broker.inspectPublicationScope(call.input) }; break;
        case "read_retire": body = { action: call.action, result: await broker.readRetire(call.input) }; break;
        case "watch_dispatch":body={action:call.action,result:await broker.watchDispatch(call.input)};break;
        case "watch_status":body={action:call.action,result:await broker.watchStatus(call.input)};break;
        case "watch_retire":body={action:call.action,result:await broker.watchRetire(call.input)};break;
        case "watch_cancel":body={action:call.action,result:await broker.watchCancel(call.input)};break;
        case "acknowledge": body = { action: call.action, attempt: await broker.acknowledge(call.input) }; break;
        case "terminate": await broker.terminate(call.input); body = { action: call.action, scope: call.input, coverage: await broker.inventory() }; break;
        case "quiesce": body = { action: call.action, scope: call.input, coverage: await broker.quiesce(call.input) }; break;
        default: { const exhaustive: never = call; throw exhaustive; }
      }
      const reply = brokerApiReply.parse({ version: 1, identity: config.identity, ...body }); if (!brokerReplyMatches(call, reply)) throw hold(); send(200, reply);
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) send(400, { code: "invalid_request" });
      else if (error instanceof BrokerStateRefused) send(error.code === "broker_busy" || error.code === "broker_capacity" ? 429 : error.code === "broker_conflict" || error.code === "stale_generation" ? 409 : 503, { code: error.code });
      else send(503, { code: "broker_recovery_required" });
    }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(config.socket, () => { server.off("error", reject); resolve(); }); });
  try { await chown(config.socket, 0, config.clientGid); await chmod(config.socket, 0o660); } catch (error) { await server.stop(); throw error; }
  return server;
}

if (import.meta.main) {
  try {
    const args = parseArgs({ options: { config: { type: "string" } }, strict: true, allowPositionals: false }).values;
    if (!args.config) throw hold();
    const configuration=await readJobBrokerConfiguration(args.config),opened = await openJobBroker(configuration);
    const server = await jobBrokerServer(opened.broker, opened.api,[configuration.executionUid,...configuration.clientUids]).catch(async error => { await opened.close(); throw error; });
    let closing = false;
    const shutdown = () => { if (closing) return; closing = true;
      const stopped = server.stop();
      void (async () => {
        const results = await Promise.allSettled([opened.broker.shutdown(), stopped]);
        results.push(...await Promise.allSettled([opened.close()]));
        if (results.some(result => result.status === "rejected")) {
          process.stderr.write('{"event":"crew.broker.shutdown_refused","code":"broker_recovery_required"}\n'); process.exitCode = 1;
        }
      })();
    };
    process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
    process.stderr.write('{"event":"crew.broker.ready"}\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ event: "crew.broker.startup_refused", code: error instanceof BrokerStateRefused ? error.code : "broker_recovery_required" }) + "\n"); process.exitCode = 1;
  }
}
