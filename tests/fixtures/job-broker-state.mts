import { readFile, readdir, readlink } from "node:fs/promises";
import { createInterface } from "node:readline";
import { BrokerState, BrokerStateRefused } from "../../src/service/job-broker-state.ts";
import { BrokerArchive, BrokerArchiveRefused } from "../../src/service/job-broker-archive.ts";
import { BrokerLaunchSeals, type BrokerLaunchTarget } from "../../src/service/job-broker-launch-fence.ts";
import { brokerTarget } from "../../src/service/job-broker-contract.ts";
import { pushReadPermission, pushReadPermissionTarget, pushReadTarget } from "../../src/service/job-push-readback-contract.ts";
import { BrokerSupervision } from "../../src/service/job-broker.ts";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { z } from "zod";
import { inspect } from "node:util";
import { PassThrough } from "node:stream";
import { readFileSync } from "node:fs";
const config = JSON.parse(await readFile(process.argv[3], "utf8"));
const state = await (config.create ? BrokerState.create : BrokerState.open).call(BrokerState, {
  directory: config.directory, installationId: config.installationId, instanceId: config.instanceId, policyDigest: config.policyDigest,
  lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD ?? process.env.CREW_RUNTIME_STATE_FD),
});
const supervisor = config.processes ? new BrokerSupervision({ state, processes: await BrokerProcesses.open(config.processes) }) : null;
const archiveConfiguration = { directory: config.directory, installationId: config.installationId,
  instanceId: config.instanceId, policyDigest: config.policyDigest,
  lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD ?? process.env.CREW_RUNTIME_STATE_FD) };
const archive = config.archive ? await BrokerArchive.open(archiveConfiguration) : null;
function fence(target: BrokerLaunchTarget, input: unknown) {
  const mode = z.enum(["cancelled", "sealed", "wrong_target"]).optional().parse(input), owner = new BrokerLaunchSeals(), cancellation = new AbortController();
  if (mode === "cancelled") cancellation.abort();
  if (mode === "sealed") owner.seal(target.kind === "original" ? target.target : target.target.original);
  const binding = mode !== "wrong_target" ? target : target.kind === "original" ?
    { ...target, target: { ...target.target, inputDigest: "0".repeat(64) } } :
    { ...target, target: { ...target.target, permissionDigest: "0".repeat(64) } };
  return owner.fence({ target: binding, signal: cancellation.signal });
}
const gateWrites: string[] = [];
const gateDeliveries: Array<{ bytes: string; authority: string }> = [];
function gate() {
  const pipe = new PassThrough(); pipe.on("data", bytes => {
    const text = bytes.toString("utf8"); gateWrites.push(text);
    const registry = z.object({ jobs: z.tuple([z.object({ phase: z.string() })]) }).parse(JSON.parse(readFileSync(config.directory + "/broker.json", "utf8")));
    gateDeliveries.push({ bytes: text, authority: registry.jobs[0].phase });
  }); return pipe;
}
process.stdout.write('{"ready":true}\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { action, value, extra } = z.strictObject({ action: z.enum(["environment", "snapshot", "private-snapshot", "adopt", "reserve", "launch-check", "status", "handle", "spend", "running", "gate-writes", "gate-race", "exit", "complete", "ack", "seal", "uncertain", "discovered", "death", "quiesce", "supervised-inventory", "supervised-adopt", "supervised-terminate", "supervised-quiesce",
    "read-sync", "read-seal", "read-reserve", "read-status", "read-launching", "read-handle", "read-spend", "read-running", "read-exit", "read-complete", "read-unlaunched", "read-uncertain", "read-discovered", "read-death", "read-removing", "read-removed", "ack-reconciled", "archive-publish", "archive-operation", "archive-physical", "archive-second", "archive-concurrent"]),
    value: z.unknown().optional(), extra: z.unknown().optional() }).parse(JSON.parse(line));
  try {
    let result: unknown;
    switch (action) {
      case "environment": result = { uid: process.getuid?.(), gid: process.getgid?.(), groups: process.getgroups?.(), kernelGroups: /^Groups:[^\n]*$/m.exec(await readFile("/proc/self/status", "utf8"))?.[0].trim() ?? null,
        canary: process.env.CREW_BROKER_TEST_CANARY ?? null, inheritedCanaryFd: (await Promise.allSettled((await readdir("/proc/self/fd")).map(fd => readlink(`/proc/self/fd/${fd}`))))
          .some(link => link.status === "fulfilled" && link.value.endsWith("/inherited-canary")) }; break;
      case "snapshot": result = await state.snapshot(); break;
      case "private-snapshot": result = await state.privateSnapshot(); break;
      case "adopt": result = await state.adopt(value); break;
      case "reserve": result = await state.reserve(value, fence({ kind: "original", target: brokerTarget.strip().parse(value) }, extra)); break;
      case "launch-check": await state.assertHotLaunch(value, fence({ kind: "original", target: brokerTarget.strip().parse(value) }, extra)); result = null; break;
      case "status": result = await state.status(value); break;
      case "handle": result = await state.retainHandle(value, extra); break;
      case "spend": result = await state.spendGate(value, extra); break;
      case "running": { const pipe = gate(); try { result = await state.openGate(value, pipe); } finally { pipe.destroy(); } break; }
      case "gate-writes": result = gateWrites; break;
      case "gate-race": {
        const target = z.object({ jobId: z.uuid(), generation: z.int().positive() }).parse(value), pipe = gate();
        const order = z.enum(["seal_first", "gate_first", "closed_pipe"]).parse(extra);
        const calls = order === "seal_first" ? [() => state.beginTermination(target), () => state.openGate(value, pipe)] :
          [() => state.openGate(value, pipe), () => state.beginTermination(target)];
        if (order === "closed_pipe") pipe.destroy();
        try { result = { order, outcomes: (await Promise.allSettled(calls.map(run => run()))).map(item => item.status), writes: [...gateWrites], deliveries: [...gateDeliveries] }; }
        finally { pipe.destroy(); }
        break;
      }
      case "exit": result = await state.recordExit(value, extra); break;
      case "complete": result = await state.complete(value, extra); break;
      case "ack": result = await state.acknowledge(value, z.string().parse(extra)); break;
      case "seal": result = await state.beginTermination(value); break;
      case "uncertain": result = await state.markUncertain(value, z.enum(["launch_unproven", "result_unproven"]).parse(extra)); break;
      case "discovered": result = await state.retainDiscoveredScope(value, extra); break;
      case "death": result = await state.recordDeath(value, extra); break;
      case "quiesce": await state.quiesce(value); result = null; break;
      case "read-sync": await state.syncReadSeal(value); result = null; break;
      case "read-seal": await state.sealReads(value); result = null; break;
      case "read-reserve": result = await state.reserveRead(value, fence({ kind: "read", target: pushReadPermissionTarget(pushReadPermission.parse(value)) }, extra)); break;
      case "read-status": result = await state.readStatus(value); break;
      case "read-launching": result = await state.beginReadLaunch(value, fence({ kind: "read", target: pushReadTarget.parse(value) }, extra)); break;
      case "read-handle": result = await state.retainReadHandle(value, extra); break;
      case "read-spend": result = await state.spendReadGate(value, extra); break;
      case "read-running": { const pipe = gate(); try { result = await state.openReadGate(value, pipe); } finally { pipe.destroy(); } break; }
      case "read-exit": result = await state.recordReadExit(value, extra); break;
      case "read-complete": result = await state.completeRead(value, extra); break;
      case "read-unlaunched": {
        const terminal = z.strictObject({ receipt: z.unknown(), withdrawn: z.unknown() }).parse(extra);
        result = await state.completeReadUnlaunched(value, terminal.receipt, terminal.withdrawn); break;
      }
      case "read-uncertain": result = await state.markReadUncertain(value, z.enum(["launch_unproven", "result_unproven"]).parse(extra)); break;
      case "read-discovered": result = await state.retainReadDiscoveredScope(value, extra); break;
      case "read-death": result = await state.recordReadDeath(value, extra); break;
      case "read-removing": result = await state.beginReadRemoval(value); break;
      case "read-removed": result = await state.finishReadRemoval(value); break;
      case "ack-reconciled": result = await state.acknowledgeReconciled(value); break;
      case "archive-publish": if (!archive) throw new Error("missing-archive"); result = await archive.publish(value); break;
      case "archive-operation": if (!archive) throw new Error("missing-archive"); result = await archive.lookupOperation(value); break;
      case "archive-physical": if (!archive) throw new Error("missing-archive"); result = await archive.lookupPhysical(value); break;
      case "archive-second": result = await BrokerArchive.open(archiveConfiguration); break;
      case "archive-concurrent": {
        if (!archive) throw new Error("missing-archive");
        let writes = 0, published = 0, done = false, publication: unknown;
        const writing = (async () => { while (!done && writes < 2048) { await state.quiesce(extra); writes++; } })();
        writing.catch(() => {});
        try {
          for (let index = 0; index < 64; index++) {
            const receipt = await archive.publish(value); published++;
            publication = { kind: "published", evidenceDigest: receipt.evidenceDigest };
          }
        } catch (error) { publication = { kind: "held", code: error instanceof BrokerArchiveRefused ? error.code : "invalid_input" }; }
        finally { done = true; await writing; }
        result = { publication, writes, published }; break;
      }
      case "supervised-inventory": if (!supervisor) throw new Error("missing-supervisor"); result = await supervisor.inventory(); break;
      case "supervised-adopt": if (!supervisor) throw new Error("missing-supervisor"); result = await supervisor.adopt(value); break;
      case "supervised-terminate": if (!supervisor) throw new Error("missing-supervisor"); result = await supervisor.terminate(value); break;
      case "supervised-quiesce": if (!supervisor) throw new Error("missing-supervisor"); result = await supervisor.quiesce(value); break;
    }
    process.stdout.write(JSON.stringify({ result }) + "\n");
  } catch (error) {
    if (supervisor) process.stderr.write(inspect(error, { depth: 5 }) + "\n");
    process.stdout.write(JSON.stringify({ code: error instanceof BrokerStateRefused || error instanceof BrokerArchiveRefused ? error.code : "invalid_input" }) + "\n");
  }
}
