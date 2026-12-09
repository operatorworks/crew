import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm, mkdir, copyFile, readFile, realpath, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeWorkspaceAttempt } from "../../src/service/job-runtime-state.ts";
import { runtimeCoverage, runtimeCoverageSettledFor, runtimeAdoptionMatches } from "../../src/service/job-runtime-api-contract.ts";
import { containerObservation } from "../../src/service/job-docker.ts";
import { JobRuntimeClient } from "../../src/service/job-runtime-client.ts";

function fixture() {
  const scope = { jobId: randomUUID(), generation: 1 }, adoptionId = randomUUID();
  const coverage = runtimeCoverage.parse({ registry: { version: 2, installationId: randomUUID(), policyDigest: "f".repeat(64),
    jobs: [{ ...scope, adoptionId, phase: "quiesced" }], attempts: [], network: null }, containers: [], orphanedContainerIds: [], changedContainerIds: [],
    network: { proxies: [], networks: [], unverifiedResources: [] } });
  return { scope, coverage, adoptionId };
}
test("complete runtime coverage cannot hide an orphan, a changed identity or a stopped retained container", () => {
  const { scope, coverage } = fixture();
  assert.equal(runtimeCoverageSettledFor(coverage, scope, true), true);
  const orphan = { containerId: "a".repeat(64), name: "/unknown", running: false, pid: 0, verified: false };
  assert.equal(runtimeCoverage.safeParse({ ...coverage, containers: [orphan] }).success, false);
  const occupied = runtimeCoverage.parse({ ...coverage, containers: [orphan], orphanedContainerIds: [orphan.containerId] });
  assert.equal(runtimeCoverageSettledFor(occupied, scope, true), false);
  const attemptId = randomUUID();
  const attempt = runtimeWorkspaceAttempt.parse({ ...scope, operationId: randomUUID(), attemptId, toolKind: "read", inputDigest: "b".repeat(64),
    containerName: "crew-attempt-" + attemptId, phase: { kind: "cancelled" } });
  const retained = { ...orphan, name: "/" + attempt.containerName, verified: true };
  const stopped = runtimeCoverage.parse({ ...coverage, registry: { ...coverage.registry, attempts: [attempt] }, containers: [retained] });
  assert.equal(runtimeCoverageSettledFor(stopped, scope, true), false, "Stopped metadata cannot replace physical removal");
  const changed = { ...stopped, containers: [{ ...retained, verified: false }] };
  assert.equal(runtimeCoverage.safeParse(changed).success, false);
  assert.equal(runtimeCoverageSettledFor(runtimeCoverage.parse({ ...changed, changedContainerIds: [retained.containerId] }), scope, true), false);
});
test("runtime quiescence requires exact sealed authority and a settled outcome for every attempt", () => {
  const { scope, coverage } = fixture();
  assert.equal(runtimeCoverageSettledFor(coverage, { ...scope, generation: 2 }, true), false);
  const active = structuredClone(coverage); active.registry.jobs[0].phase = "active";
  assert.equal(runtimeCoverageSettledFor(active, scope, false), false);
  const target = { ...scope, operationId: randomUUID(), attemptId: randomUUID(), toolKind: "read", inputDigest: "a".repeat(64), containerName: "crew-attempt-" + randomUUID() };
  for (const phase of [{ kind: "intent" }, { kind: "uncertain", containerId: null, reason: "handle_unproven", termination: null }]) {
    const attempt = runtimeWorkspaceAttempt.parse({ ...target, phase });
    assert.equal(runtimeCoverageSettledFor({ ...coverage, registry: { ...coverage.registry, attempts: [attempt] } }, scope, true), false);
  }
});
test("adoption replies bind the saved adoption id and generation, including historical sealed receipts", () => {
  const { scope, coverage, adoptionId } = fixture(), request = { jobId: scope.jobId, previousGeneration: 0, adoptionId };
  assert.equal(runtimeAdoptionMatches(request, { generation: 1, coverage }), true);
  assert.equal(runtimeAdoptionMatches({ ...request, adoptionId: randomUUID() }, { generation: 1, coverage }), false);
  assert.equal(runtimeAdoptionMatches(request, { generation: 2, coverage }), false);
});
test("network leases, leftover job bridges and unrecognized private endpoints hold runtime quiescence", () => {
  const { scope, coverage } = fixture();
  const id = "a".repeat(64);
  for (const network of [
    { proxies: [{ id, name: "/leftover", jobId: scope.jobId, verified: true, running: false, pid: 0 }], networks: [], unverifiedResources: [] },
    { proxies: [], networks: [{ id, name: "leftover", jobId: scope.jobId, verified: true, containerIds: [] }], unverifiedResources: [] },
    { proxies: [], networks: [{ id, name: "other-private-job", jobId: randomUUID(), verified: true, containerIds: ["b".repeat(64)] }], unverifiedResources: [] },
  ]) assert.equal(runtimeCoverageSettledFor(runtimeCoverage.parse({ ...coverage, network }), scope, true), false);
  const external = runtimeCoverage.parse({ ...coverage, network: { proxies: [], networks: [{ id, name: "shared", jobId: null, verified: true, containerIds: ["b".repeat(64)] }], unverifiedResources: [] } });
  assert.equal(runtimeCoverageSettledFor(external, scope, true), true, "An external shared-bridge service is visible without being claimed as a job descendant");
  const retained = runtimeCoverage.parse({ ...coverage, registry: { ...coverage.registry, network: { sharedNetworkId: null,
    leases: [{ jobId: scope.jobId, index: 1, phase: "revoking", networkId: null, proxyId: null }] } } });
  assert.equal(runtimeCoverageSettledFor(retained, scope, true), false);
});
test("the Unix client rejects incomplete or unrelated Stop coverage and never retries a lost reply", async () => {
  const uid = process.getuid?.(), gid = process.getgid?.(); assert.ok(uid !== undefined && gid !== undefined && uid >= 1000);
  const directory = await mkdtemp(join(tmpdir(), "crew-runtime-api-")), socket = join(directory, "socket"), { scope, coverage } = fixture();
  await chmod(directory, 0o750);
  let mode = "wrong_scope", calls = 0;
  // This owned peer exercises wire validation and loss only; its metadata is
  // controlled and is not a Docker or process-death qualification.
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Drain the one request. */ }
    calls++;
    if (mode === "lost") { response.destroy(); return; }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(mode === "legacy" ? { noDescendants: true, attempts: [] } :
      { scope: mode === "wrong_scope" ? { ...scope, generation: 2 } : scope, coverage }));
  });
  await new Promise<void>(resolve => server.listen(socket, resolve)); await chmod(socket, 0o660);
  const client = new JobRuntimeClient({ socket, executionUid: uid, executionGid: gid + 1, clientGid: gid });
  try {
    await assert.rejects(client.terminate(scope), /runtime_recovery_required/);
    mode = "legacy"; await assert.rejects(client.terminate(scope), /runtime_recovery_required/);
    mode = "valid"; assert.deepEqual(await client.terminate(scope), []);
    mode = "lost"; await assert.rejects(client.terminate(scope), /runtime_recovery_required/);
    assert.equal(calls, 4);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
test("native-locked runtime cleanup attempts every remaining scope after network and first-container failures", { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "crew-runtime-cleanup-"));
  let child: ReturnType<typeof spawn> | null = null;
  let closed: Promise<void> | null = null;
  const abort = () => { child?.kill("SIGKILL"); };
  try {
    await mkdir(join(directory, "state"), { mode: 0o700 });
    await copyFile(await realpath(process.execPath), join(directory, "node")); await chmod(join(directory, "node"), 0o700);
    let driver = await readFile(new URL("../fixtures/job-runtime-supervision.mts", import.meta.url), "utf8");
    driver = driver.replace('"zod"', JSON.stringify(new URL("../../node_modules/zod/index.js", import.meta.url).href));
    for (const name of ["job-runtime-state.ts", "job-runtime.ts", "job-docker.ts", "job-candidate-lifecycle.ts", "canonical-json.ts", "job-effects.ts"])
      driver = driver.replace(JSON.stringify("../../src/service/" + name), JSON.stringify(new URL("../../src/service/" + name, import.meta.url).href));
    await writeFile(join(directory, "driver.mts"), driver, { mode: 0o600 });
    await writeFile(join(directory, "config.json"), JSON.stringify({ directory: join(directory, "state") }), { mode: 0o600 });
    child = spawn(new URL("../../.proof/bin/job-runtime-launch", import.meta.url).pathname,
      [join(directory, "state"), join(directory, "node"), join(directory, "driver.mts"), join(directory, "config.json")], { stdio: ["ignore", "pipe", "pipe"] });
    t.signal.addEventListener("abort", abort, { once: true });
    let stdout = "", stderr = ""; child.stdout?.on("data", bytes => { stdout += bytes.toString(); }); child.stderr?.on("data", bytes => { stderr += bytes.toString(); });
    closed = new Promise<void>((resolve, reject) => { child?.once("error", reject); child?.once("close", () => resolve()); });
    await closed; assert.equal(child.exitCode, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { controlledFaultInjection: "passed", actualNativeLockAndJournal: true, allRemainingCleanupsAttempted: true,
      unrecognizedContainersPreserved: true, allocatorLifecycleOwnedByFacade: true, networkFailureHeld: true, fabricatedPhysicalQualification: false,
      candidateProxyQueueIndependent: true, candidateProxyWrongEpochHeld: true,
      candidateCaptureBeforeAsyncFence: true, candidateCaptureLostReplyHeld: true, candidateSealQueueIndependent: true, runtimeOriginalTargetAfterAdoption: true,
      preparationDoesNotBlockSiblingStop: true, sameJobPreparationSealedBeforeWaiting: true, latePreparationCannotStartContainer: true, lostSnapshotReplyFenced: true, preparedDispatchStartedOnce: true,
      shutdownRemovesKnownWriters: true, shutdownRejectsUnknownWriters: true });
  } finally { t.signal.removeEventListener("abort", abort); child?.kill("SIGKILL"); if (closed) await closed; await rm(directory, { recursive: true, force: true }); }
});

test("Docker observations preserve null unconfigured options without qualifying a helper", () => {
  const observed = containerObservation.parse({ Id: "a".repeat(64), Name: "/crew-preflight-" + randomUUID(), Image: "sha256:" + "b".repeat(64),
    Config: { User: "65534:65534", Labels: {}, OpenStdin: false, Tty: false, Entrypoint: ["/usr/local/bin/node"], Cmd: [] },
    State: { Status: "created", Running: false, Restarting: false, Dead: false, Pid: 0, ExitCode: 0, FinishedAt: "", StartedAt: "", OOMKilled: false },
    HostConfig: { ReadonlyRootfs: true, Privileged: false, NetworkMode: "none", PidMode: "", IpcMode: "private", AutoRemove: false,
      Memory: 134217728, MemorySwap: 134217728, NanoCpus: 250000000, PidsLimit: 32, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], RestartPolicy: { Name: "no" },
      CapAdd: null, GroupAdd: null, Devices: null, DeviceRequests: null, UsernsMode: "", UTSMode: "", CgroupnsMode: "private", Init: null, Tmpfs: null },
    Mounts: [], NetworkSettings: { Networks: {} } });
  assert.equal(observed.HostConfig.Devices, null); assert.equal(observed.HostConfig.Tmpfs, null);
  assert.deepEqual(observed.Mounts, []); assert.equal(observed.State.Running, false);
});
