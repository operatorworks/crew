import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RuntimeState } from "../../src/service/job-runtime-state.ts";
import { JobRuntime, runtimePolicyDigest } from "../../src/service/job-runtime.ts";
import { containerObservation } from "../../src/service/job-docker.ts";
import { candidateServiceIdentity, candidateServiceCoverage } from "../../src/service/job-candidate-lifecycle.ts";
import { setTimeout as delay } from "node:timers/promises";

// Docker and allocator replies are controlled fault injection. Only the native
// state lock, journal writes and production supervision are real here.
const config = z.strictObject({ directory: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const installationId = randomUUID(), jobId = randomUUID(), dockerConfig = { socket: "/owned-unused/docker.sock", imageId: "sha256:" + "a".repeat(64) };
const workspaceConfig = { socket: "/owned-unused/allocator.sock", poolPath: "/owned-unused/pool", poolUuid: randomUUID(), device: "7", policyDigest: "b".repeat(64),
  executionGid: 1000, writableUid: 65536, writableGid: 65536 };
const policyDigest = runtimePolicyDigest({ docker: dockerConfig, workspaces: workspaceConfig, networkPolicyDigest: "c".repeat(64) });
const state = await RuntimeState.open({ directory: config.directory, installationId, policyDigest });
await state.adopt({ jobId, previousGeneration: 0, adoptionId: randomUUID() });
const attempts = [];
for (let index = 0; index < 3; index++) {
  const { attempt } = await state.reserve({ jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), request: { kind: "read", path: "README.md" } });
  const containerId = String(index + 1).repeat(64);
  const phase = { kind: "running", containerId, deadline: new Date(Date.now() + 60000).toISOString() } as const;
  attempts.push({ ...attempt, phase });
  await state.replace({ ...attempt, phase: { kind: "completed", result: { text: "controlled", isError: false }, exit: {
    containerId, exitCode: 0, finishedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "d".repeat(64) } } });
}
for (const attempt of attempts) await state.replace(attempt);
const observations = new Map<string, z.infer<typeof containerObservation>>();
for (const [index, attempt] of attempts.entries()) {
  const observation = containerObservation.parse({ Id: attempt.phase.containerId, Name: "/" + attempt.containerName,
    Image: index === 0 ? "sha256:" + "0".repeat(64) : dockerConfig.imageId,
    Config: { User: "65534:65534", Labels: { "crew.role": "attempt", "crew.installation": installationId, "crew.policy": policyDigest, "crew.job": jobId,
      "crew.operation": attempt.operationId, "crew.attempt": attempt.attemptId, "crew.generation": "1", "crew.input": attempt.inputDigest },
      OpenStdin: false, Tty: false, Entrypoint: ["/usr/local/bin/crew-tool-launch", "/usr/local/bin/node", "--disable-sigusr1", "/opt/crew-tool.mjs"], Cmd: [] },
    State: { Status: "running", Running: true, Restarting: false, Dead: false, Pid: 100 + index, ExitCode: 0, FinishedAt: "", StartedAt: new Date().toISOString(), OOMKilled: false },
    HostConfig: { ReadonlyRootfs: true, Privileged: false, NetworkMode: "crew-job-" + jobId, PidMode: "", IpcMode: "private", AutoRemove: false,
      Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3, NanoCpus: 1000000000, PidsLimit: 256, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], RestartPolicy: { Name: "no" } },
    Mounts: [{ Type: "bind", Source: config.directory + "/" + attempt.attemptId + ".input.json", Destination: "/run/crew-input.json", RW: false },
      ...[["workspace", "/workspace"], ["home", "/home/job"], ["cache", "/cache"]].map(([source, destination]) => ({ Type: "bind", Source: workspaceConfig.poolPath + "/" + jobId + "/" + source, Destination: destination, RW: true }))],
    NetworkSettings: { Networks: {} } });
  observations.set(observation.Id, observation);
}
const original = observations.get(attempts[1].phase.containerId); assert.ok(original);
const orphanId = "f".repeat(64); observations.set(orphanId, { ...original, Id: orphanId, Name: "/crew-attempt-" + randomUUID() });
const removed: string[] = [], stopped: string[] = [], empty: string[] = []; let releaseCalls = 0;
const unused = async () => { throw new Error("Unexpected dispatch in a cleanup test"); };
const options: ConstructorParameters<typeof JobRuntime>[0] = { state, docker: { config: dockerConfig,
  async managed() { return [...observations.keys()]; }, async inspect(identity) { return observations.get(identity) ?? [...observations.values()].find(value => value.Name === "/" + identity) ?? null; },
  async confirmEmpty(id) { assert.equal(observations.has(id), false); empty.push(id); return { path: "/controlled/" + id, observation: "absent" }; },
  async stop(id) { stopped.push(id); }, async remove(id) { removed.push(id); observations.delete(id); },
  confirmProcessScope: unused, commandProgress: unused, create: unused, start: unused, logs: unused },
  workspaces: { config: workspaceConfig, async controlCandidates() { throw new Error("Controlled allocator failure"); },
    provisionCandidates: unused, allocate: unused, capture: unused },
  networks: { policyDigest: "c".repeat(64), acquire: unused, async release() { releaseCalls++; throw new Error("Controlled network failure"); },
    async inventory() { return { proxies: [], networks: [], unverifiedResources: [] }; } } };
const runtime = new JobRuntime(options);
await assert.rejects(runtime.terminate({ jobId, generation: 1 }));
assert.deepEqual(removed, attempts.slice(1).map(attempt => attempt.phase.containerId));
assert.deepEqual(stopped, removed); assert.equal(releaseCalls, 2);
assert.equal(observations.has(attempts[0].phase.containerId), true); assert.equal(observations.has(orphanId), true);
const coverage = await runtime.inventory();
assert.deepEqual(coverage.orphanedContainerIds, [orphanId]); assert.deepEqual(coverage.changedContainerIds, [attempts[0].phase.containerId]);
await assert.rejects(runtime.quiesce({ jobId, generation: 1 }));
const saved = JSON.parse(await readFile(config.directory + "/runtime.json", "utf8")); assert.equal(saved.jobs[0].phase, "quiescing");
assert.equal(saved.attempts.filter((attempt: { phase: { kind: string } }) => attempt.phase.kind === "uncertain").length, 2);
assert.deepEqual([...new Set(empty)].sort(), removed.toSorted());
const identity = candidateServiceIdentity.parse({ installationId, registryId: randomUUID(), poolUuid: workspaceConfig.poolUuid, device: workspaceConfig.device,
  policyDigest: workspaceConfig.policyDigest, candidatePolicyDigest: "e".repeat(64) });
const proxyStarted = Promise.withResolvers<void>(), proxyReply = Promise.withResolvers<z.infer<typeof candidateServiceCoverage>>(); let forwarded = 0;
options.workspaces.provisionCandidates = async () => identity;
options.workspaces.controlCandidates = async () => { forwarded++; proxyStarted.resolve(); return proxyReply.promise; };
const input = { version: 1, expectedIdentity: identity, input: { action: "status", scope: { jobId, generation: 1 } } };
await assert.rejects(runtime.candidateControl({ ...input, expectedIdentity: { ...identity, registryId: randomUUID() } }), /runtime_recovery_required/);
assert.equal(forwarded, 0);
const pendingProxy = runtime.candidateControl(input); await proxyStarted.promise;
const response = candidateServiceCoverage.parse({ version: 1, identity, registry: { version: 1, authority: { jobId, generation: 1,
  adoptionId: state.snapshot().jobs[0].adoptionId, phase: "quiesced" }, attempts: [] } });
try {
  assert.equal(await Promise.race([state.serial(async () => "runtime_queue_available"), delay(1000).then(() => "blocked")]), "runtime_queue_available");
} finally { proxyReply.resolve(response); await pendingProxy; }
process.stdout.write(JSON.stringify({ controlledFaultInjection: "passed", actualNativeLockAndJournal: true, allRemainingCleanupsAttempted: true,
  unrecognizedContainersPreserved: true, allocatorAndNetworkFailuresHeld: true, fabricatedPhysicalQualification: false,
  candidateProxyQueueIndependent: true, candidateProxyWrongEpochHeld: true }) + "\n");
