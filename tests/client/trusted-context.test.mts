import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { CrewClient, CrewProtocolError } from "@birbcrew/client";
import { trustedContextCapabilityV1, trustedContextCapabilityV1Schema } from "@birbcrew/client/contract";

test("client discovers trusted engines and refuses false Codex delivery guarantees", async t => {
  let trustedContext: unknown = trustedContextCapabilityV1;
  const server = createServer((request, response) => {
    assert.equal(request.url, "/v1/capabilities");
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ apiVersion: "1", requestContract: "sql-admission-temporal-queue-v1",
      observation: { protocol: "AG-UI", mode: "snapshot-and-bounded-tail" }, initiatorKinds: ["owner"], trustedContext }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const client = new CrewClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: "fixture-only" });
  const report = (await client.capabilities()).trustedContext; assert.ok(report);
  const parsed = trustedContextCapabilityV1Schema.safeParse(report);
  assert.ok(parsed.success);
  assert.equal(parsed.data.engines.includes("codex"), true);
  assert.deepEqual(parsed.data.engines, ["pi", "claude", "codex"]);
  assert.equal(report.httpSubmission, false);
  assert.deepEqual(report.codex, { checkpointFormat: "trusted-codex-host-v2", legacyCheckpoints: "refused-recover-and-rotate",
    requiresNativeState: true, toolResultDelivery: "unknown", modelPolicy: "configured-host-route", retiredModelFamilies: ["gpt-5.4"],
    nativeToolPolicy: "registered-application-only" });
  trustedContext = { ...trustedContextCapabilityV1, codex: { ...trustedContextCapabilityV1.codex, toolResultDelivery: "confirmed" } };
  await assert.rejects(client.capabilities(), CrewProtocolError);
  trustedContext = { ...trustedContextCapabilityV1, codex: { ...trustedContextCapabilityV1.codex, additionalQualification: "future" } };
  assert.equal((await client.capabilities()).apiVersion, "1");
  trustedContext = { version: 2, futureContract: "opaque" };
  assert.deepEqual((await client.capabilities()).trustedContext, trustedContext);
  trustedContext = undefined;
  assert.equal((await client.capabilities()).trustedContext, undefined);
});
