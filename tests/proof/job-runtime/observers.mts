import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { CrewClient } from "@birbcrew/client";
import { createJobObserver } from "@birbcrew/client/agui";
import { jobSnapshotSchema } from "@birbcrew/client/contract";
import type { MemberStore } from "../../../src/service/store.ts";
import { DeviceAuth, sha256 } from "../../../src/service/device-auth.ts";
import { createDeviceGateway } from "../../../src/service/device-api.ts";
import { until } from "../delegation-control-fixture.mts";

export async function withJobObservers<T>(input: { store: MemberStore; ownerId: string; jobId: string; bearer: string }, run: (views: Awaited<ReturnType<typeof open>>) => Promise<T>) {
  const views = await open(input);
  try { return await run(views); } finally { await views.close(); }
}
async function open(input: { store: MemberStore; ownerId: string; jobId: string; bearer: string }) {
  const auth = new DeviceAuth(input.store), { invitation } = await input.store.transaction(db => auth.invitation(db, input.ownerId));
  const deviceId = randomUUID(), bearer = `crewd.${deviceId}.${randomBytes(32).toString("base64url")}`;
  await auth.redeem({ invitation, deviceId, bearerDigest: sha256(bearer).toString("hex"), name: "Runtime progress observer", platform: "ios" }, "127.0.0.1");
  const server = createDeviceGateway(input.store); server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new CrewClient({ baseUrl, token: input.bearer, allowInsecureLoopback: true });
  const all: Array<{ agent: ReturnType<typeof createJobObserver>; done: Promise<unknown> }> = [];
  const attach = (token = bearer) => {
    const agent = createJobObserver({ baseUrl, token, allowInsecureLoopback: true, jobId: input.jobId });
    const done = agent.runAgent().then(() => undefined, (error: unknown) => error); all.push({ agent, done });
    return { agent, done, snapshot: () => jobSnapshotSchema.parse(agent.state) };
  };
  const first = attach(input.bearer), second = attach();
  const close = async () => {
    for (const observer of all) observer.agent.abortRun();
    await Promise.all(all.map(observer => observer.agent.detachActiveRun()));
    server.closeAllConnections(); await server.stopped(); await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled(all.map(observer => observer.done));
  };
  try {
    await until(() => Promise.resolve(jobSnapshotSchema.safeParse(first.agent.state).success && jobSnapshotSchema.safeParse(second.agent.state).success || undefined), "Two authenticated official observers attach", 5000);
    return { client, first, second, attach, close };
  } catch (error) { await close(); throw error; }
}
