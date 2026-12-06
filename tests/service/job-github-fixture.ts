import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { Agent, createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import type { TestContext } from "node:test";
import { JobGitHub } from "../../src/service/job-github.ts";

export const githubFixtureToken = "fixture_only_gh_token_without_live_access";
export type Received = { path: string; method: string; authorization: string | undefined; version: string | string[] | undefined; body: unknown;
  etag?: string | string[]; modifiedSince?: string | string[] };
export type Reply = { status: number; body: unknown; headers?: Record<string,string>; disconnect?: boolean };
export async function ownedGitHubFixture(t: TestContext,handler: (request: Received) => Reply) {
  const directory = await mkdtemp(join(tmpdir(),"crew-gh-")), key = join(directory,"key.pem"), certificate = join(directory,"cert.pem");
  execFileSync("/usr/bin/openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",certificate,"-days","1",
    "-subj","/CN=api.github.com","-addext","subjectAltName=DNS:api.github.com"],{ stdio: "ignore" });
  const cert = await readFile(certificate), received: Received[] = [];
  const server = createServer({ key: await readFile(key), cert },(request,response) => {
    void (async () => {
      const chunks = []; for await (const chunk of request) { assert.ok(Buffer.isBuffer(chunk)); chunks.push(chunk); }
      const raw = Buffer.concat(chunks).toString(), body: unknown = raw ? JSON.parse(raw) : null;
      const record = { path: request.url ?? "", method: request.method ?? "", authorization: request.headers.authorization,
        version: request.headers["x-github-api-version"], body,
        ...(request.headers["if-none-match"] === undefined ? {} : {etag: request.headers["if-none-match"]}),
        ...(request.headers["if-modified-since"] === undefined ? {} : {modifiedSince: request.headers["if-modified-since"]}) }; received.push(record);
      const reply = handler(record); if (reply.disconnect) { request.socket.destroy(); return; }
      response.writeHead(reply.status,{ "Content-Type": "application/json", ...reply.headers }); response.end(reply.status === 304 ? undefined : JSON.stringify(reply.body));
    })().catch(error => response.destroy(error));
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const agent = new Agent({ keepAlive: false });
  // Real TLS, certificate validation and gh requests; only the network address
  // is routed into this owned fixture. No DNS or external connection occurs.
  agent.createConnection = () => connect({ host: "127.0.0.1", port: address.port, servername: "api.github.com", ca: cert });
  t.after(async () => { agent.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory,{ recursive: true, force: true }); });
  const api = await JobGitHub.open({ directory, token: githubFixtureToken },{ agent });
  t.after(() => api.close());
  return { api, received, directory, assertClean: async () => assert.deepEqual((await readdir(directory)).filter(name => name.startsWith(".crew-gh-")),[]) };
}
