import { createServer } from "node:http";
import { chmod, chown, lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { JobRuntime } from "./job-runtime.ts";
import { RuntimeRefused } from "./job-runtime-state.ts";

/** Crew workers join only the API's client group, not the execution account's
 * primary group or Docker socket directory. No control socket enters a job. */
export async function jobRuntimeServer(runtime: JobRuntime, input: { socketPath: string; clientGid: number }) {
  const config = z.strictObject({ socketPath: z.string().startsWith("/"), clientGid: z.int().min(1000) }).parse(input);
  const uid = process.getuid?.(), directory = dirname(config.socketPath), metadata = await lstat(directory);
  if (uid === undefined || uid < 1000 || config.clientGid === process.getgid?.() || !process.getgroups?.().includes(config.clientGid) ||
      !metadata.isDirectory() || metadata.uid !== uid || (metadata.mode & 0o027) || await realpath(directory) !== directory) throw new RuntimeRefused("host_unqualified");
  await runtime.preflight();
  await chown(directory, uid, config.clientGid); await chmod(directory, 0o750);
  const server = createServer({ maxHeaderSize: 4096 }, async (request, response) => {
    const send = (status: number, body: unknown) => {
      if (response.destroyed) return;
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" }); response.end(JSON.stringify(body));
    };
    if (request.method !== "POST") { request.resume(); send(404, { code: "not_found" }); return; }
    try {
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 600000) { send(413, { code: "request_too_large" }); request.destroy(); return; }
        chunks.push(chunk);
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      switch (request.url) {
        case "/v1/adopt": send(200, { generation: await runtime.adopt(body) }); return;
        case "/v1/dispatch": send(200, await runtime.dispatch(body)); return;
        case "/v1/status": send(200, await runtime.status(body)); return;
        case "/v1/terminate": send(200, { attempts: await runtime.terminate(body), noDescendants: true }); return;
        case "/v1/quiesce": await runtime.quiesce(body); send(200, {}); return;
        case "/v1/acknowledge": send(200, await runtime.acknowledge(body)); return;
        default: send(404, { code: "not_found" }); return;
      }
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) send(400, { code: "invalid_request" });
      else if (error instanceof RuntimeRefused) send(error.code === "runtime_busy" || error.code === "runtime_capacity" ? 429 : error.code === "stale_generation" || error.code === "runtime_conflict" ? 409 : 503, { code: error.code });
      else send(503, { code: "runtime_recovery_required" });
    }
  });
  server.maxConnections = 32; server.maxRequestsPerSocket = 1;
  server.once("close", () => runtime.close());
  server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(config.socketPath, () => { server.off("error", reject); resolve(); }); });
  try { await chown(config.socketPath, uid, config.clientGid); await chmod(config.socketPath, 0o660); }
  catch (error) { server.close(); throw error; }
  return server;
}
