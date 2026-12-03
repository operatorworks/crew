import { readFile, readdir, readlink } from "node:fs/promises";
import { createInterface } from "node:readline";
import { BrokerState, BrokerStateRefused } from "../../src/service/job-broker-state.ts";
import { z } from "zod";
const config = JSON.parse(await readFile(process.argv[3], "utf8"));
const state = await (config.create ? BrokerState.create : BrokerState.open).call(BrokerState, {
  directory: config.directory, installationId: config.installationId, instanceId: config.instanceId, policyDigest: config.policyDigest,
  lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD ?? process.env.CREW_RUNTIME_STATE_FD),
});
process.stdout.write('{"ready":true}\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { action, value, extra } = z.strictObject({ action: z.enum(["environment", "snapshot", "adopt", "reserve", "status", "handle", "spend", "running", "complete", "ack", "seal", "discovered", "death", "quiesce"]),
    value: z.unknown().optional(), extra: z.unknown().optional() }).parse(JSON.parse(line));
  try {
    let result: unknown;
    switch (action) {
      case "environment": result = { uid: process.getuid?.(), gid: process.getgid?.(), groups: process.getgroups?.(), kernelGroups: /^Groups:[^\n]*$/m.exec(await readFile("/proc/self/status", "utf8"))?.[0].trim() ?? null,
        canary: process.env.CREW_BROKER_TEST_CANARY ?? null, inheritedCanaryFd: (await Promise.allSettled((await readdir("/proc/self/fd")).map(fd => readlink(`/proc/self/fd/${fd}`))))
          .some(link => link.status === "fulfilled" && link.value.endsWith("/inherited-canary")) }; break;
      case "snapshot": result = await state.snapshot(); break;
      case "adopt": result = await state.adopt(value); break;
      case "reserve": result = await state.reserve(value); break;
      case "status": result = await state.status(value); break;
      case "handle": result = await state.retainHandle(value, extra); break;
      case "spend": result = await state.spendGate(value, extra); break;
      case "running": result = await state.running(value); break;
      case "complete": result = await state.complete(value, extra); break;
      case "ack": result = await state.acknowledge(value, z.string().parse(extra)); break;
      case "seal": result = await state.beginTermination(value); break;
      case "discovered": result = await state.retainDiscoveredScope(value, extra); break;
      case "death": result = await state.recordDeath(value, extra); break;
      case "quiesce": await state.quiesce(value); result = null; break;
    }
    process.stdout.write(JSON.stringify({ result }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ code: error instanceof BrokerStateRefused ? error.code : "invalid_input" }) + "\n");
  }
}
