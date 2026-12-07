import { jobServiceHttpServer } from "./job-service-http.ts";
import { chmod, chown, lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { WorkspaceAllocator, WorkspaceAllocationRefused } from "./job-workspace-allocation.ts";
import { CandidateLifecycleRefused } from "./job-candidate-lifecycle.ts";
import { authenticateUnixPeer } from "./unix-peer.ts";

/** Private Unix API. The parent directory and socket grant access only to the
 * rootless execution account. This process never listens on a network address. */
export async function workspaceAllocatorServer(allocator: WorkspaceAllocator, socketPath = "/run/crew-workspace/allocator.sock") {
  await allocator.preflight();
  const directory = dirname(socketPath), metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o022) || await realpath(directory) !== directory) throw new WorkspaceAllocationRefused("host_unqualified");
  await chown(directory, 0, allocator.config.execution.gid); await chmod(directory, 0o750);
  const server = jobServiceHttpServer(async (request, response) => {
    const send = (status: number, body: unknown) => { if (response.destroyed) return; response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" }); response.end(JSON.stringify(body)); };
    try {
      try{await authenticateUnixPeer(request.socket,[0,allocator.config.execution.uid]);}
      catch{request.resume();send(403,{code:"host_unqualified"});return;}
      if(request.method==="POST" && request.url==="/v1/runtime-start"){
        let size=0;const chunks:Buffer[]=[];
        for await(const chunk of request){size+=chunk.length;if(size>8192){send(413,{code:"request_too_large"});request.destroy();return;}chunks.push(chunk);}
        const input:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
        send(200,await allocator.claimRuntimeStart(input));return;
      }
      if (request.method === "POST" && (request.url === "/v1/checkout-stage" || request.url === "/v1/checkout-stage-inspect")) {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { size += chunk.length; if (size > 4096) { send(413, { code: "request_too_large" }); request.destroy(); return; } chunks.push(chunk); }
        const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        send(200, await (request.url === "/v1/checkout-stage" ? allocator.prepareCheckoutStage(body) : allocator.inspectCheckoutStage(body))); return;
      }
      if (request.method === "POST" && request.url === "/v1/candidate-provision") {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { size += chunk.length; if (size > 1024) { send(413, { code: "request_too_large" }); request.destroy(); return; } chunks.push(chunk); }
        const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        send(200, await allocator.provisionCandidates(body)); return;
      }
      const broker = /^\/v1\/broker-workspaces\/([a-f0-9-]{36})(\/inspect)?$/.exec(request.url ?? "");
      const inspection = /^\/v1\/workspaces\/([a-f0-9-]{36})\/inspect$/.exec(request.url ?? "");
      if (inspection && request.method === "POST") {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { size += chunk.length; if (size > 1024) { send(413, { code: "request_too_large" }); request.destroy(); return; } chunks.push(chunk); }
        z.strictObject({}).parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        send(200, await allocator.inspectWorkspace(z.uuid().parse(inspection[1]))); return;
      }
      if (broker && request.method === "POST") {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { size += chunk.length; if (size > 1024) { send(413, { code: "request_too_large" }); request.destroy(); return; } chunks.push(chunk); }
        z.strictObject({}).parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        send(200, await (broker[2] ? allocator.inspectBroker(z.uuid().parse(broker[1])) : allocator.allocateBroker(z.uuid().parse(broker[1])))); return;
      }
      const match = /^\/v1\/workspaces\/([a-f0-9-]{36})(?:\/snapshots\/([a-f0-9-]{36}))?$/.exec(request.url ?? "");
      const candidateAction = request.url === "/v1/candidate-control" || request.url === "/v1/capture-candidate";
      if (candidateAction && request.method === "POST") {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { size += chunk.length; if (size > 16 * 1024 * 1024) { send(413, { code: "request_too_large" }); request.destroy(); return; } chunks.push(chunk); }
        const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        send(200, request.url === "/v1/candidate-control" ? await allocator.controlCandidates(body) : await allocator.captureSelected(body));
        return;
      }
      if (!match || request.method !== "POST") { request.resume(); send(404, { code: "not_found" }); return; }
      const job = z.uuid().safeParse(match[1]);
      if (!job.success) { request.resume(); send(400, { code: "invalid_request" }); return; }
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of request) { size += chunk.length; if (size > 1024) { send(413, { code: "request_too_large" }); request.destroy(); return; } chunks.push(chunk); }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (match[2]) {
        const captureId = z.uuid().parse(match[2]), value = z.strictObject({ generation: z.int().positive().max(Number.MAX_SAFE_INTEGER) }).parse(body);
        try { send(200, await allocator.capture({ jobId: job.data, captureId, generation: value.generation })); }
        catch (error) {
          if (error instanceof WorkspaceAllocationRefused) send(error.code === "workspace_capacity" ? 429 : 503, { code: error.code });
          else send(503, { code: "allocator_recovery_required" });
        }
        return;
      }
      if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length) { send(400, { code: "invalid_request" }); return; }
      try { send(200, await allocator.allocate(job.data)); }
      catch (error) {
        if (error instanceof WorkspaceAllocationRefused) send(error.code === "workspace_capacity" ? 429 : 503, { code: error.code });
        else send(503, { code: "allocator_recovery_required" });
      }
    } catch (error) {
      // Root configuration paths, OS messages, and caller bodies never leave the API.
      if (error instanceof CandidateLifecycleRefused) send(error.code === "candidate_capacity" ? 429 : 409, { code: error.code });
      else if (error instanceof WorkspaceAllocationRefused) send(error.code === "workspace_capacity" ? 429 : 503, { code: error.code });
      else send(400, { code: "invalid_request" });
    }
  }, () => allocator.close());
  server.maxConnections = 32; server.maxRequestsPerSocket = 1;
  server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => { server.off("error", reject); resolve(); }); });
  try { await chown(socketPath, 0, allocator.config.execution.gid); await chmod(socketPath, 0o660); }
  catch (error) { server.close(); throw error; }
  return server;
}

if (import.meta.main) {
  try {
    const args = parseArgs({ options: { config: { type: "string" } }, strict: true, allowPositionals: false }).values;
    if (!args.config) throw new Error("Missing root configuration");
    const allocator = await WorkspaceAllocator.fromFile(args.config), server = await workspaceAllocatorServer(allocator);
    let closing = false;
    const shutdown = () => {
      if (closing) return; closing = true;
      void (async () => {
        const stopped = await Promise.allSettled([server.stop()]);
        const allocatorStopped = await Promise.allSettled([allocator.close()]);
        if ([...stopped, ...allocatorStopped].some(result => result.status === "rejected")) {
          process.stderr.write('{"event":"crew.allocator.close_unproven"}\n'); process.exitCode = 1;
        } else process.stderr.write('{"event":"crew.allocator.stopped"}\n');
      })();
    };
    process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
  } catch {
    process.stderr.write("Workspace allocator refused to start. Check the protected configuration, pool identity, and kernel lock.\n");
    process.exitCode = 1;
  }
}
