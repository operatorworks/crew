import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { JobEffects } from "../../src/service/job-effects.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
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
const policyDigest = runtimePolicyDigest({ version: 1, docker: dockerConfig, workspaces: workspaceConfig, networkPolicyDigest: "c".repeat(64) });
const state = await RuntimeState.open({ directory: config.directory, installationId, policyDigest, protocolVersion: 2 });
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
const removed: string[] = [], stopped: string[] = [], empty: string[] = []; let releaseCalls = 0, allocatorLifecycleCalls = 0;
const unused = async () => { throw new Error("Unexpected dispatch in a cleanup test"); };
const options: ConstructorParameters<typeof JobRuntime>[0] = { state, checkout: { kind: "disabled" }, docker: { config: dockerConfig,
  async managed() { return [...observations.keys()]; }, async inspect(identity) { return observations.get(identity) ?? [...observations.values()].find(value => value.Name === "/" + identity) ?? null; },
  async confirmEmpty(id) { assert.equal(observations.has(id), false); empty.push(id); return { path: "/controlled/" + id, observation: "absent" }; },
  async stop(id) { stopped.push(id); }, async remove(id) { removed.push(id); observations.delete(id); },
  confirmProcessScope: unused, commandProgress: unused, create: unused, start: unused, logs: unused },
  workspaces: { config: workspaceConfig, async controlCandidates() { allocatorLifecycleCalls++; throw new Error("Controlled allocator failure"); },
    prepareCheckoutStage: unused, provisionCandidates: unused, allocate: unused, capture: unused, captureSelected: unused },
  networks: { policyDigest: "c".repeat(64), acquire: unused, async release() { releaseCalls++; throw new Error("Controlled network failure"); },
    async inventory() { return { proxies: [], networks: [], unverifiedResources: [] }; } } };
const runtime = new JobRuntime(options);
await assert.rejects(runtime.terminate({ jobId, generation: 1 }));
assert.deepEqual(removed, attempts.slice(1).map(attempt => attempt.phase.containerId));
assert.deepEqual(stopped, removed); assert.equal(releaseCalls, 2);
assert.equal(allocatorLifecycleCalls, 0, "Runtime lifecycle cannot mutate allocator authority");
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
  assert.equal(await state.serial(async () => "runtime_queue_available"), "runtime_queue_available");
} finally { proxyReply.resolve(response); await pendingProxy; }
// Exercise the capture admission boundary with controlled Docker/Root replies,
// while retaining the real native lock and durable runtime journal above.
const captureJob = randomUUID(), captureAdoption = { jobId: captureJob, previousGeneration: 0, adoptionId: randomUUID() };
await state.adopt(captureAdoption);
const capture = { jobId: captureJob, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(),
  bindingRevision: 1, parentTreeDigest: "0".repeat(64), parentGitTree: { format: "sha1", hex: "0".repeat(40) }, format: "sha1", tracked: [], newPaths: [] };
const call = { version: 1, expectedIdentity: identity, input: capture };
let identityBarrier: Promise<void> = Promise.resolve(), captureCount = 0, sealBarrier: Promise<void> = Promise.resolve();
let identityCalls = 0, sealed = false, unsettledSeal = false;
let sealObserved = () => {};
const actor = { bootId: randomUUID(), pid: 1234, birth: "42" };
const captureOptions: ConstructorParameters<typeof JobRuntime>[0] = { ...options,
  docker: { ...options.docker, async managed() { return []; }, async inspect() { return null; },
    async confirmEmpty(id) { return { path: "/controlled/" + id, observation: "absent" }; } },
  networks: { ...options.networks, async release() {} },
  workspaces: { ...options.workspaces,
    async provisionCandidates() { identityCalls++; await identityBarrier; return identity; },
    async controlCandidates(input) {
      const action = z.object({ action: z.string() }).parse(input).action;
      if (action === "seal") { sealObserved(); await sealBarrier; sealed = true; }
      return candidateServiceCoverage.parse({ version: 1, identity, registry: { version: 1,
        authority: { jobId: captureJob, generation: 1, adoptionId: captureAdoption.adoptionId, phase: sealed ? "quiesced" : "active" }, attempts: unsettledSeal ? [{ jobId: captureJob, generation: 1, operationId: capture.operationId,
          attemptId: capture.attemptId, candidateId: capture.candidateId, requestDigest: canonicalDigest(capture), actor, phase: { kind: "intent" } }] : [] } });
    },
    async captureSelected() { captureCount++; throw new Error("Controlled lost capture reply"); } } };
const captureRuntime = new JobRuntime(captureOptions);
await assert.rejects(captureRuntime.candidateCapture({ ...call, expectedIdentity: { ...identity, registryId: randomUUID() } }), /runtime_recovery_required/);
assert.equal(captureCount, 0);
const ready = Promise.withResolvers<void>(); identityBarrier = ready.promise;
const pendingCapture = captureRuntime.candidateCapture(call); const rejectedCapture = assert.rejects(pendingCapture, /Controlled lost capture reply/);
const runtimeRequest = { jobId: captureJob, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), request: { kind: "read", path: "README.md" } };
await assert.rejects(captureRuntime.dispatch(runtimeRequest));
assert.equal(state.snapshot().attempts.filter(attempt => attempt.jobId === captureJob).length, 0, "A pending copy blocks command reservation");
await assert.rejects(captureRuntime.captureWorkspace({ jobId: captureJob, generation: 1, captureId: randomUUID() }), /runtime_recovery_required/);
await assert.rejects(captureRuntime.adopt(captureAdoption), /runtime_recovery_required/);
assert.equal(captureCount, 0); ready.resolve(); await rejectedCapture; assert.equal(captureCount, 1);
await assert.rejects(captureRuntime.dispatch(runtimeRequest), /runtime_recovery_required/);
await assert.rejects(captureRuntime.candidateCapture(call), /runtime_recovery_required/); assert.equal(captureCount, 1);
unsettledSeal = true;
await assert.rejects(captureRuntime.candidateControl({ version: 1, expectedIdentity: identity, input: { action: "seal", scope: { jobId: captureJob, generation: 1 } } }), /runtime_recovery_required/);
await assert.rejects(captureRuntime.dispatch(runtimeRequest), /runtime_recovery_required/);
unsettledSeal = false;
await captureRuntime.candidateControl({ version: 1, expectedIdentity: identity, input: { action: "seal", scope: { jobId: captureJob, generation: 1 } } });
assert.equal(await captureRuntime.adopt(captureAdoption), 1, "A positive Root seal releases the process fence without reopening authority");
// A verified, live command writer refuses capture before Root preparation.
const { attempt: writer } = await state.reserve(runtimeRequest), writerId = "e".repeat(64);
await state.replace({ ...writer, phase: { kind: "running", containerId: writerId, deadline: new Date(Date.now() + 60000).toISOString() } });
const writerObservation = containerObservation.parse({ ...original, Id: writerId, Name: "/" + writer.containerName,
  Config: { ...original.Config, Labels: { ...original.Config.Labels, "crew.job": captureJob, "crew.operation": writer.operationId,
    "crew.attempt": writer.attemptId, "crew.input": writer.inputDigest } },
  HostConfig: { ...original.HostConfig, NetworkMode: "crew-job-" + captureJob },
  Mounts: [{ Type: "bind", Source: config.directory + "/" + writer.attemptId + ".input.json", Destination: "/run/crew-input.json", RW: false },
    ...[["workspace", "/workspace"], ["home", "/home/job"], ["cache", "/cache"]].map(([source, destination]) =>
      ({ Type: "bind", Source: workspaceConfig.poolPath + "/" + captureJob + "/" + source, Destination: destination, RW: true }))] });
const emptyManaged = captureOptions.docker.managed, absentInspect = captureOptions.docker.inspect;
captureOptions.docker.managed = async () => [writerId];
captureOptions.docker.inspect = async id => id === writerId ? writerObservation : null;
const beforeIdentity = identityCalls;
await assert.rejects(captureRuntime.candidateCapture(call), /runtime_recovery_required/);
assert.equal(identityCalls, beforeIdentity); assert.equal(captureCount, 1);
captureOptions.docker.managed = emptyManaged; captureOptions.docker.inspect = absentInspect;
// A slow Root seal cannot occupy the runtime queue or delay command cleanup.
const sealReady = Promise.withResolvers<void>(), sealStarted = Promise.withResolvers<void>(); sealBarrier = sealReady.promise;
sealObserved = () => sealStarted.resolve();
const sealing = captureRuntime.candidateControl({ version: 1, expectedIdentity: identity, input: { action: "seal", scope: { jobId: captureJob, generation: 1 } } });
await sealStarted.promise;
const stopping = captureRuntime.terminate({ jobId: captureJob, generation: 1 });
try {
  assert.equal(await state.serial(async () => state.snapshot().jobs.find(job => job.jobId === captureJob)?.phase), "quiescing");
} finally { sealReady.resolve(); await Promise.all([stopping, sealing]); }
// The private runtime read is fenced by current authority but returns the
// original attempt. This case uses a real journal and a never-launched attempt.
const readJob = randomUUID(); await state.adopt({ jobId: readJob, previousGeneration: 0, adoptionId: randomUUID() });
const { attempt: historical } = await state.reserve({ jobId: readJob, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), request: { kind: "read", path: "README.md" } });
await state.replace({ ...historical, phase: { kind: "cancelled" } });
await state.beginTermination({ jobId: readJob, generation: 1 }); await state.quiesce({ jobId: readJob, generation: 1 });
await state.adopt({ jobId: readJob, previousGeneration: 1, adoptionId: randomUUID() });
const effects = new JobEffects({ installationId, runtimePolicyDigest: policyDigest,
  broker: { installationId, instanceId: randomUUID(), policyDigest: "f".repeat(64) }, allocator: identity }, {
  runtime: captureRuntime,
  broker: { inventory: unused, adopt: unused, prepareWorkspace: unused, dispatch: unused, status: unused, acknowledge: unused, terminate: unused, quiesce: unused },
  allocator: { config: workspaceConfig, controlCandidates: unused, captureSelected: unused } });
const historicalRead = await effects.status({ backend: "runtime", input: { version: "legacy_runtime", ownerId: "fixture", jobId: readJob,
  generation: 1, operationId: historical.operationId, attemptId: historical.attemptId, inputDigest: historical.inputDigest } });
assert.equal(historicalRead.attempt.generation, 1); assert.equal(historicalRead.attempt.phase.kind, "cancelled");
// Controlled slow Root callbacks exercise runtime scheduling with the real
// locked journal. They do not qualify physical copy or container death.
for (const mode of ["status", "allocation", "snapshot", "inspection"] as const) {
  const preparingJob = randomUUID(), siblingJob = randomUUID();
  for (const jobId of [preparingJob, siblingJob]) await state.adopt({ jobId, previousGeneration: 0, adoptionId: randomUUID() });
  const scope = { jobId: preparingJob, generation: 1 }, request = { ...scope, operationId: randomUUID(), attemptId: randomUUID(), request: { kind: "read", path: "README.md" } };
  if (mode === "inspection") {
    const { attempt } = await state.reserve(request);
    await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: "a".repeat(64), reason: "result_unproven", termination: {
      containerId: "a".repeat(64), terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "b".repeat(64) } } });
  }
  const started = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  const barrier = async () => { started.resolve(); await ready.promise; };
  const prior = { ...captureOptions.workspaces }, priorAcquire = captureOptions.networks.acquire, priorCreate = captureOptions.docker.create;
  let allocations = 0, launches = 0;
  captureOptions.networks.acquire = async () => { launches++; return unused(); };
  captureOptions.docker.create = async () => { launches++; return unused(); };
  captureOptions.workspaces.controlCandidates = async input => {
    const value = z.object({ action: z.string(), scope: z.object({ jobId: z.uuid(), generation: z.int() }) }).parse(input);
    if (mode === "status" && value.action === "status") await barrier();
    return candidateServiceCoverage.parse({ version: 1, identity, registry: { version: 1,
      authority: { ...value.scope, adoptionId: state.snapshot().jobs.find(job => job.jobId === value.scope.jobId)?.adoptionId,
        phase: value.action === "seal" ? "quiesced" : "active" }, attempts: [] } });
  };
  captureOptions.workspaces.allocate = async jobId => {
    allocations++; if (mode === "allocation" || mode === "inspection") await barrier();
    return { jobId, phase: "ready", projectId: 1000000, policyDigest: workspaceConfig.policyDigest, poolUuid: workspaceConfig.poolUuid,
      device: workspaceConfig.device, bytes: 1048576, inodes: 512, root: workspaceConfig.poolPath + "/" + jobId };
  };
  captureOptions.workspaces.capture = async () => { await barrier(); throw new Error("Controlled lost snapshot reply"); };
  const preparing = mode === "snapshot" ? captureRuntime.captureWorkspace({ ...scope, captureId: randomUUID() }) : mode === "inspection"
    ? captureRuntime.inspectLinkedScope({ ...scope, operationId: request.operationId, attemptId: request.attemptId }) : captureRuntime.dispatch(request);
  const outcome = Promise.allSettled([preparing]); await started.promise;
  const siblingStop = captureRuntime.terminate({ jobId: siblingJob, generation: 1 }); let ownStop: Promise<unknown> | undefined;
  try {
    await siblingStop;
    if (mode === "status" || mode === "allocation") {
      assert.equal((await captureRuntime.status({ ...scope, operationId: request.operationId, attemptId: request.attemptId })).phase.kind, "intent");
      assert.equal((await captureRuntime.dispatch(request)).phase.kind, "intent", "Readback during preparation cannot corrupt its retained intent");
    }
    await assert.rejects(captureRuntime.quiesce(scope), /runtime_recovery_required/);
    let stopped = false; ownStop = captureRuntime.terminate(scope).then(value => { stopped = true; return value; });
    assert.equal(await state.serial(async () => state.snapshot().jobs.find(job => job.jobId === preparingJob)?.phase), "quiescing");
    await delay(20); assert.equal(stopped, false, "Same-job cleanup waits after sealing its command authority");
  } finally { ready.resolve(); await Promise.all([outcome, siblingStop, ownStop]); }
  assert.equal(state.snapshot().attempts.find(attempt => attempt.attemptId === request.attemptId)?.phase.kind,
    mode === "snapshot" ? undefined : mode === "inspection" ? "uncertain" : "cancelled");
  if (mode === "snapshot") {
    const adoptionId = state.snapshot().jobs.find(job => job.jobId === preparingJob)?.adoptionId; assert.ok(adoptionId);
    await assert.rejects(captureRuntime.adopt({ jobId: preparingJob, previousGeneration: 0, adoptionId }), /runtime_recovery_required/);
    await captureRuntime.candidateControl({ version: 1, expectedIdentity: identity, input: { action: "seal", scope } });
    assert.equal(await captureRuntime.adopt({ jobId: preparingJob, previousGeneration: 0, adoptionId }), 1);
  }
  assert.equal(allocations, mode === "status" ? 0 : 1);
  assert.equal(launches, 0, "A late preparation cannot acquire connectivity or create a container after Stop");
  Object.assign(captureOptions.workspaces, prior);
  captureOptions.networks.acquire = priorAcquire; captureOptions.docker.create = priorCreate;
}
// Positive dispatch keeps its real journal intent across asynchronous Root
// preparation, then creates and starts exactly one controlled container.
const positiveJob = randomUUID(), positiveAdoption = { jobId: positiveJob, previousGeneration: 0, adoptionId: randomUUID() };
await state.adopt(positiveAdoption);
let positiveObservation: z.infer<typeof containerObservation> | null = null, positiveStarts = 0;
const positiveId = "e".repeat(64);
captureOptions.workspaces.controlCandidates = async () => candidateServiceCoverage.parse({ version: 1, identity,
  registry: { version: 1, authority: { jobId: positiveJob, generation: 1, adoptionId: positiveAdoption.adoptionId, phase: "active" }, attempts: [] } });
captureOptions.workspaces.allocate = async jobId => ({ jobId, phase: "ready", projectId: 1000000, policyDigest: workspaceConfig.policyDigest,
  poolUuid: workspaceConfig.poolUuid, device: workspaceConfig.device, bytes: 1048576, inodes: 512, root: workspaceConfig.poolPath + "/" + jobId });
captureOptions.networks.acquire = async jobId => ({ jobId, name: "crew-job-" + jobId, proxy: "http://192.0.2.1:8080" });
captureOptions.docker.create = async (name, body) => {
  const value = z.object({ Labels: z.record(z.string(), z.string()), HostConfig: z.object({ NetworkMode: z.string(),
    Mounts: z.array(z.object({ Source: z.string(), Target: z.string(), Type: z.string(), ReadOnly: z.boolean() })) }) }).parse(body);
  positiveObservation = containerObservation.parse({ ...original, Id: positiveId, Name: "/" + name,
    Config: { ...original.Config, Labels: value.Labels }, HostConfig: { ...original.HostConfig, NetworkMode: value.HostConfig.NetworkMode },
    State: { ...original.State, Status: "created", Running: false, Pid: 0 },
    Mounts: value.HostConfig.Mounts.map(mount => ({ Type: mount.Type, Source: mount.Source, Destination: mount.Target, RW: !mount.ReadOnly })) });
  return positiveId;
};
captureOptions.docker.managed = async () => positiveObservation ? [positiveId] : [];
captureOptions.docker.inspect = async id => positiveObservation && (id === positiveId || "/" + id === positiveObservation.Name) ? positiveObservation : null;
captureOptions.docker.start = async () => { assert.ok(positiveObservation); positiveStarts++; positiveObservation.State = { ...positiveObservation.State, Status: "running", Running: true, Pid: 1234 }; };
captureOptions.docker.remove = async () => { positiveObservation = null; };
const positiveRequest = { jobId: positiveJob, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), request: { kind: "read", path: "README.md" } };
assert.equal((await captureRuntime.dispatch(positiveRequest)).phase.kind, "running"); assert.equal(positiveStarts, 1);
const shuttingDown = captureRuntime.shutdown();
assert.equal(captureRuntime.shutdown(), shuttingDown);
await shuttingDown;
assert.equal(positiveObservation, null);
assert.equal(positiveStarts, 1);
assert.equal(state.snapshot().jobs.every(job => job.phase === "quiesced"), true);
await assert.rejects(runtime.shutdown(), /runtime_recovery_required/);
assert.equal(observations.has(orphanId), true, "Shutdown cannot remove an unrecognized container");
process.stdout.write(JSON.stringify({ controlledFaultInjection: "passed", actualNativeLockAndJournal: true, allRemainingCleanupsAttempted: true,
  unrecognizedContainersPreserved: true, allocatorLifecycleOwnedByFacade: true, networkFailureHeld: true, fabricatedPhysicalQualification: false,
  candidateProxyQueueIndependent: true, candidateProxyWrongEpochHeld: true,
  candidateCaptureBeforeAsyncFence: true, candidateCaptureLostReplyHeld: true, candidateSealQueueIndependent: true, runtimeOriginalTargetAfterAdoption: true,
  preparationDoesNotBlockSiblingStop: true, sameJobPreparationSealedBeforeWaiting: true, latePreparationCannotStartContainer: true, lostSnapshotReplyFenced: true, preparedDispatchStartedOnce: true,
  shutdownRemovesKnownWriters: true, shutdownRejectsUnknownWriters: true }) + "\n");
