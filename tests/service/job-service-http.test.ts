import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { jobServiceHttpServer } from "../../src/service/job-service-http.ts";

test("private service stop joins an asynchronous mutation after its caller disconnects", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let mutationCompleted = false;
  let resourcesClosed = false;
  const server = jobServiceHttpServer(async (request, response) => {
    request.resume(); entered.resolve(); await release.promise;
    mutationCompleted = true; response.end("settled");
  }, async () => { assert.equal(mutationCompleted, true); resourcesClosed = true; });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const caller = request({ host: "127.0.0.1", port: address.port, method: "POST" });
  caller.on("error", () => {}); caller.end();
  try {
    await entered.promise; caller.destroy();
    let stopped = false; const stopping = server.stop().then(() => { stopped = true; });
    assert.equal(server.stop(), server.stop());
    await delay(20); assert.equal(stopped, false); assert.equal(mutationCompleted, false);
    release.resolve(); await stopping; assert.equal(mutationCompleted, true); assert.equal(resourcesClosed, true);
    await assert.rejects(new Promise((resolve, reject) => {
      const late = request({ host: "127.0.0.1", port: address.port }, resolve); late.on("error", reject); late.end();
    }));
  } finally { release.resolve(); caller.destroy(); await server.stop(); }
});

test("private service stop reports failed resource closure", async () => {
  const server = jobServiceHttpServer(async (_request, response) => { response.end(); },
    async () => { throw new Error("Controlled resource closure refusal"); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  await assert.rejects(server.stop(), /Controlled resource closure refusal/);
});
