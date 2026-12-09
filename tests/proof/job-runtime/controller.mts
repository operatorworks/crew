import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { candidateReceipt } from "../../../src/service/job-candidate-contract.ts";
import { checkoutRelaySupervisorTimeoutMs } from "./checkout-journey-counts.mts";
import { runtimeAdoption, runtimeAttempt, runtimeLinkedScope, RuntimeRefused, type RuntimeAttempt } from "../../../src/service/job-runtime-state.ts";
import { JobRuntimeClient, runtimeClientConfiguration } from "../../../src/service/job-runtime-client.ts";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import { runtimeWorkspaceSnapshotReceipt } from "../../../src/service/job-workspace-snapshot-contract.ts";
import { checkoutModelCalls, checkoutSqlPhysicalReceipts } from "./checkout-journey-counts.mts";
import { networkFixtures } from "./network-fixtures.mts";

const configPath = process.argv[2];
const config = z.object({ directory: z.string(), installationId: z.uuid(), policyDigest: z.string(), docker: z.object({ socket: z.string(), imageId: z.string() }),
  api: runtimeClientConfiguration,
  runtimeConfigurationPath: z.string(), effectsSocket: z.string(), overflowJobId: z.uuid(),
  workspaces: z.object({ poolPath: z.string() }), jobs: z.tuple([z.uuid(), z.uuid()]), output: z.string(), scenario: z.enum(["baseline", "retained-stop"]),
  initialWorkspaceTree: z.object({ version: z.literal(1), rootMode: z.int(), entries: z.array(z.object({ kind: z.literal("file"), path: z.string(), mode: z.int(), bytes: z.int(), digest: z.string() })) })
}).parse(JSON.parse(await readFile(configPath, "utf8")));
assert.equal(process.versions.node, "24.22.3"); assert.ok((process.getuid?.() ?? 0) >= 1000);
const base = "/opt/crew-rootless-probe-29.10.1/quota-fixtures/app", node = "/opt/crew/runtime/bin/node";
const docker = (...args: string[]) => execFileSync("/opt/crew-rootless-probe-29.10.1/bin/docker", args, {
  encoding: "utf8", timeout: 30000, maxBuffer: 1024 ** 2, env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", DOCKER_HOST: `unix://${config.docker.socket}` } });
const client = new JobRuntimeClient(config.api);
let sequence = 0, managerSequence = 0;
async function start(retry = 0): Promise<{ child: ReturnType<typeof spawn>; exit: Promise<void>; call: (action: string, value: unknown) => Promise<{ result: unknown } | { code: string }> }> {
  const child = spawn("/opt/crew/runtime/bin/job-runtime-launch", [config.directory, node, join(base, "src/service/job-runtime-service.ts"), config.runtimeConfigurationPath], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const managerNumber = ++managerSequence;
  const exit = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => {
    void writeFile(join(config.output, `manager-${managerNumber}-stderr.txt`), stderr).then(() => resolve(), reject);
  }); });
  child.stdin.end();
  const probe = { jobId: randomUUID(), generation: 1, operationId: randomUUID(), attemptId: randomUUID() };
  let ready = false;
  for (let count = 0; count < 300; count++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      await exit;
      if (stderr.includes('"runtime_already_running"') && retry < 30) { await delay(100); return start(retry + 1); }
      throw new Error(`Runtime startup failed: ${stderr}`);
    }
    try { await client.status(probe); }
    catch (error) { if (error instanceof RuntimeRefused && error.code === "stale_generation") { ready = true; break; } }
    await delay(100);
  }
  if (!ready) { child.kill("SIGKILL"); await exit; throw new Error(`Runtime startup deadline: ${stderr}`); }
  return { child, exit, async call(action: string, value: unknown) {
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    try {
      let result: { result: unknown } | { code: string };
      try {
        switch (action) {
          case "adopt": result = { result: await client.adopt(value) }; break;
          case "authorize-linked-operation": result = { result: await client.authorizeLinkedOperation(value) }; break;
          case "inspect-linked-scope": result = { result: await client.inspectLinkedScope(value) }; break;
          case "capture-workspace": result = { result: await client.captureWorkspace(value) }; break;
          case "dispatch": result = { result: await client.dispatch(value) }; break;
          case "status": result = { result: await client.status(value) }; break;
          case "acknowledge": result = { result: await client.acknowledge(value) }; break;
          case "terminate": result = { result: await client.terminate(value) }; break;
          case "quiesce": await client.quiesce(value); result = { result: null }; break;
          default: throw new Error("Unknown fixture action");
        }
      } catch (error) { if (!(error instanceof RuntimeRefused)) throw error; result = { code: error.code }; }
      await writeFile(join(config.output, `${++sequence}-${action}.json`), JSON.stringify(result)); return result;
    } finally { clearTimeout(timer); }
  } };
}
let manager: Awaited<ReturnType<typeof start>> | undefined;
let witnesses: Awaited<ReturnType<typeof networkFixtures>> | undefined;
const target = (jobId: string, generation = 1) => ({ jobId, generation, operationId: randomUUID(), attemptId: randomUUID() });
const command = (text: string) => ({ kind: "command", command: text, purpose: "test", cwd: ".", timeoutMs: 600000 });
async function invoke(action: string, value: unknown) {
  assert.ok(manager);
  if (["adopt", "terminate", "quiesce"].includes(action)) {
    const result = await new Promise<unknown>((resolve, reject) => {
      const operation = httpRequest({ socketPath: config.effectsSocket, path: "/lifecycle", method: "POST", headers: { "content-type": "application/json", connection: "close" } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.once("error", reject);
        response.once("end", () => { try { assert.equal(response.statusCode, 200, Buffer.concat(chunks).toString("utf8")); resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } });
      }); operation.once("error", reject); operation.setTimeout(180000, () => operation.destroy(new Error("Lifecycle fixture timeout")));
      operation.end(JSON.stringify({ action, input: value }));
    });
    return z.object({ result: z.unknown() }).parse(result).result;
  }
  const result = await manager.call(action, value);
  assert.ok("result" in result, JSON.stringify(result)); return result.result;
}
async function finished(value: ReturnType<typeof target>) {
  const { jobId, generation, operationId, attemptId } = value;
  for (let i = 0; i < 600; i++) {
    assert.ok(manager);
    const reply = await manager.call("status", { jobId, generation, operationId, attemptId });
    if ("code" in reply && reply.code === "runtime_recovery_required") { await delay(100); continue; }
    assert.ok("result" in reply, JSON.stringify(reply));
    const attempt = runtimeAttempt.parse(reply.result);
    if (attempt.phase.kind === "completed") return attempt;
    assert.ok(["running", "starting", "finishing"].includes(attempt.phase.kind), JSON.stringify(attempt)); await delay(100);
  }
  throw new Error("Tool completion deadline");
}
async function restart() { assert.ok(manager); manager.child.kill("SIGKILL"); await manager.exit; manager = await start(); }
async function acknowledge(attempt: RuntimeAttempt, generation = attempt.generation) {
  assert.equal(attempt.phase.kind, "completed"); if (attempt.phase.kind !== "completed") throw new Error("No result");
  return runtimeAttempt.parse(await invoke("acknowledge", { jobId: attempt.jobId, generation, operationId: attempt.operationId, attemptId: attempt.attemptId, resultDigest: canonicalDigest(attempt.phase.result) }));
}
let failed = false;
try {
  execFileSync("/opt/crew/runtime/bin/job-runtime-launch", [config.directory, node, join(base, "tests/proof/job-runtime/firewall.mts"), configPath], { env: {}, encoding: "utf8", timeout: 30000 });
  manager = await start();
  witnesses = await networkFixtures({ docker, installationId: config.installationId, output: config.output });
  await witnesses.positive("pre");
  await writeFile(join(config.output, "api-ready"), "ready");
  let clientVerified = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await readFile(join(config.output, "client-verified"), "utf8")) === "verified") { clientVerified = true; break; } }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    await delay(100);
  }
  assert.equal(clientVerified, true, "Separate worker account must reach only the runtime API");
  const [jobA, jobB] = config.jobs;
  const candidateAccess = JSON.parse(await readFile(join(config.output, "candidate-client-access.json"), "utf8"));
  const originalAdoption = config.scenario === "baseline" ? runtimeAdoption.parse(candidateAccess.captureEvidence.adoption) :
    { jobId: jobB, previousGeneration: 0, adoptionId: randomUUID() };
  assert.equal(originalAdoption.jobId, jobB);
  if (config.scenario === "baseline") assert.equal(await invoke("adopt", originalAdoption), 1);
  await writeFile(join(config.output, "relay-ready"), "ready");
  let relayVerified = false;
  const relayDeadline=performance.now()+checkoutRelaySupervisorTimeoutMs;
  while(performance.now()<relayDeadline) {
    try { if ((await readFile(join(config.output, "relay-verified"), "utf8")) === "verified") { relayVerified = true; break; } }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    await delay(100);
  }
  assert.equal(relayVerified, true, "Actual SQL/Pi/runtime delivery gate must finish before the remaining runtime journey");
  const relayEvidence=z.object({scenario:z.enum(["baseline","retained-stop"]),maintenance:maintenanceJourneyEvidence,releasedGenerations:z.array(z.int().positive()).min(1),checkout:z.object({kind:z.literal("passed"),
    realRootFetch:z.literal(true),realRuntimeCheckout:z.literal(true),independentGitReadback:z.literal(true),actualSqlPhysicalReceipts:z.literal(checkoutSqlPhysicalReceipts),
    nativeModelCalls:z.literal(checkoutModelCalls),watchSummaryModelCalls:z.literal(1),preparedWatchContext:z.literal(true),actualBrokerCommit:z.literal(true),actualBrokerPush:z.literal(true),
    actualBrokerPublicationReads:z.literal(true),actualBrokerDraftCreation:z.literal(true),actualBrokerConversationReply:z.literal(true),literalPublicationBodiesMatched:z.literal(true),
    draftAndReplyLostResponsesRecoveredBySeparateReadonlyWorkers:z.literal(true),metadataOriginalDeathProven:z.literal(true),metadataOwnerAdoptionAndFullAck:z.literal(true),metadataSelectedReadersPhysicallyRemoved:z.literal(true),
    committedSourceRetained:z.literal(true),refreezeUsesCommittedTrackedSource:z.literal(true),actualReadonlyQualificationContainer:z.literal(true),sourceWriteRefused:z.literal(true),freshOutputsWritable:z.literal(true),treeBoundReportDelivered:z.literal(true),notRunWithoutContainer:z.literal(true),
    existingAllocatedJobReused:z.literal(true),fullInstalledResultDeliveredAndAcknowledged:z.literal(true),retiredReadbackAndRepeatedAckPreservedResult:z.literal(true),staleSqlAckRefused:z.literal(true),
    actualRootCandidate:candidateReceipt,rootCopyRecoveredAfterServiceDeath:z.literal(true),verifiedCandidateAdoptedByOwner:z.literal(true),
    stopped:z.literal(true),containerId:z.string().regex(/^[a-f0-9]{64}$/)}),linkedOperation:z.union([z.object({kind:z.literal("passed"),
    originalEffectActuallyInterrupted:z.literal(true),automaticCleanupAndFullScope:z.literal(true),interruptPreservedThroughConsent:z.literal(true),
    exactNamedOperationCompleted:z.literal(true),originalUnknownPreserved:z.literal(true),realCustomReferenceReachedLaterModel:z.literal(true),modelRequests:z.literal(2),
    actualRootWatchReadsRetired:z.literal(true),boundedOwnerBatches:z.literal(2),zeroFeedbackRecoveryReturnedToWatch:z.literal(true),
    actualToolProgressObserved:z.literal(true),twoAuthenticatedObservers:z.literal(true),midCommandJoin:z.literal(true),disconnectPreservedRunning:z.literal(true),
    abandonedPartialRetained:z.literal(true),completionRemovedProvisional:z.literal(true)}),z.strictObject({kind:z.literal("not_requested")})])})
    .parse(JSON.parse(await readFile(join(config.output,"relay-result.json"),"utf8")));
  assert.equal(relayEvidence.scenario,config.scenario);
  assert.equal(relayEvidence.linkedOperation.kind,config.scenario==="baseline" ? "passed" : "not_requested");
  assert.throws(() => docker("inspect", relayEvidence.checkout.containerId), error => error instanceof Error &&
    "stderr" in error && /No such (?:object|container)/i.test(String(error.stderr)));
  await writeFile(join(config.output, "checkout-physical.json"), JSON.stringify({ ...relayEvidence.checkout, helperContainerRemoved: true }));
  assert.ok(relayEvidence.releasedGenerations.every((generation,index)=>generation===index+1));
  const relayGeneration=z.int().positive().parse(relayEvidence.releasedGenerations.at(-1)),directGeneration=relayGeneration+1;

  if (config.scenario === "retained-stop") {
    assert.deepEqual(await manager.call("adopt", { jobId: jobA, previousGeneration: relayGeneration, adoptionId: randomUUID() }), { code: "runtime_recovery_required" });
    await witnesses.positive("post"); await witnesses.noLeaks();
    await writeFile(join(config.output, "result.json"), JSON.stringify({ codingRuntime: "passed", scenario: config.scenario,
      temporalWorkflowIntegration: "passed", actualOwnerRetainedCommandStop: true, unknownSuccessorRefused: true,
      separateWorkerAccountVerified: true, productionRuntimeEntrypoint: true, secondJobUsedReleasedCapacity: true,
      baselineAdversarialJourney: "separate-baseline-VM" }));
  } else {
    // The combined SQL/Temporal fixture's saved receipts identify its released
    // generations. The direct adversarial journey begins after that boundary.
    assert.equal(await invoke("adopt", { jobId: jobA, previousGeneration: relayGeneration, adoptionId: randomUUID() }), directGeneration);
    const initialCapture = runtimeWorkspaceSnapshotReceipt.parse(await invoke("capture-workspace", { jobId: jobB, generation: 1, captureId: randomUUID() }));
    const initialBytes = config.initialWorkspaceTree.entries.reduce((sum, file) => sum + file.bytes, 0);
    assert.equal(initialCapture.entries, config.initialWorkspaceTree.entries.length); assert.equal(initialCapture.bytes, initialBytes);
    assert.equal(initialCapture.treeDigest, canonicalDigest(config.initialWorkspaceTree), "Capture reads the existing quota fixture files inside the default private workspace");
    const once = { ...target(jobB), request: command("chmod 0755 .; printf once >> effect-count; chmod 0600 effect-count; printf finished") };
    const dispatched = runtimeAttempt.parse(await invoke("dispatch", once)); assert.equal(dispatched.phase.kind, "running");
    // Stop making runtime calls: the manager must enforce deadlines and retain a
    // completion even when the requesting worker no longer polls it.
    let observedWithoutPolling = false;
    for (let i = 0; i < 50; i++) {
      const saved = z.object({ attempts: z.array(runtimeAttempt) }).parse(JSON.parse(await readFile(join(config.directory, "runtime.json"), "utf8")));
      if (saved.attempts.find(attempt => attempt.attemptId === once.attemptId)?.phase.kind === "completed") { observedWithoutPolling = true; break; }
      await delay(100);
    }
    assert.equal(observedWithoutPolling, true, "Manager must observe completion without worker polling");
    const first = await finished(once);
    assert.equal(first.phase.kind, "completed");
    const capture = { jobId: jobB, generation: 1, captureId: randomUUID() };
    assert.deepEqual(await manager.call("capture-workspace", capture), { code: "runtime_recovery_required" }, "An unacknowledged result prevents source capture");
    await restart();
    assert.deepEqual(await invoke("dispatch", once), first);
    const retired = await acknowledge(first); assert.equal(retired.phase.kind, "retired");
    const captured = runtimeWorkspaceSnapshotReceipt.parse(await invoke("capture-workspace", capture));
    const capturedTree = { version: 1, rootMode: 0o755, entries: [{ kind: "file", path: "effect-count", mode: 0o600, bytes: 4,
      digest: createHash("sha256").update("once").digest("hex") }, ...config.initialWorkspaceTree.entries] };
    assert.equal(captured.treeDigest, canonicalDigest(capturedTree));
    assert.equal(captured.entries, config.initialWorkspaceTree.entries.length + 1); assert.equal(captured.bytes, initialBytes + 4);
    assert.notEqual(captured.treeDigest, captured.leaseDigest);
    await restart(); assert.deepEqual(await invoke("capture-workspace", capture), captured, "A manager restart replays the same retained workspace capture");
    await writeFile(join(config.output, "workspace-snapshot.json"), JSON.stringify({ receipt: captured, expectedActualTree: capturedTree }));
    const read = { ...target(jobB), request: { kind: "read", path: "effect-count" } };
    await invoke("dispatch", read); const readBack = await finished(read);
    assert.equal(readBack.phase.kind, "completed");
    if (readBack.phase.kind === "completed") assert.equal(JSON.parse(readBack.phase.result.text).text, "once");
    await acknowledge(readBack);
    const failing = { ...target(jobB), request: command("printf intentional_failure >&2; exit 42") };
    await invoke("dispatch", failing); const failedCommand = await finished(failing);
    if (failedCommand.phase.kind !== "completed") throw new Error("Failed command outcome was lost");
    assert.equal(failedCommand.phase.result.isError, true); assert.equal(JSON.parse(failedCommand.phase.result.text).exitCode, 42); await acknowledge(failedCommand);
    const dependency = { ...target(jobB), request: command("curl --disable --fail --silent --show-error --max-time 30 --head https://download.docker.com/linux/static/stable/x86_64/docker-29.10.1.tgz") };
    await invoke("dispatch", dependency); const downloaded = await finished(dependency);
    if (downloaded.phase.kind !== "completed") throw new Error("Dependency request outcome was lost");
    assert.equal(downloaded.phase.result.isError, false, downloaded.phase.result.text);
    assert.match(JSON.parse(downloaded.phase.result.text).stdout.text, /HTTP\/.*200/); await acknowledge(downloaded);
    for (const [path, source] of [["network.mts", "/opt/crew-rootless-probe-29.10.1/egress-fixtures/tests/proof/rootless-egress/network.mts"],
      ["network-probe.mjs", join(base, "tests/proof/job-runtime/network-probe.mjs")]]) {
      const input = { ...target(jobB), request: { kind: "write", path, text: await readFile(source, "utf8"), expectedDigest: null } };
      await invoke("dispatch", input); const written = await finished(input);
      if (written.phase.kind !== "completed") throw new Error("Network fixture write was not settled");
      assert.equal(written.phase.result.isError, false); await acknowledge(written);
    }
    for (const [path, source] of [["network.mts", "/opt/crew-rootless-probe-29.10.1/egress-fixtures/tests/proof/rootless-egress/network.mts"],
      ["sibling-canary.mjs", join(base, "tests/proof/job-runtime/sibling-canary.mjs")]]) {
      const input = { ...target(jobA,directGeneration), request: { kind: "write", path, text: await readFile(source, "utf8"), expectedDigest: null } };
      await invoke("dispatch", input); const written = await finished(input);
      if (written.phase.kind !== "completed") throw new Error("Sibling witness write was not settled");
      assert.equal(written.phase.result.isError, false); await acknowledge(written);
    }
    const sibling = { ...target(jobA,directGeneration), request: command("node sibling-canary.mjs") };
    const siblingStarted = runtimeAttempt.parse(await invoke("dispatch", sibling));
    assert.equal(siblingStarted.phase.kind, "running"); if (siblingStarted.phase.kind !== "running") throw new Error("Sibling witness did not start");
    const inspected = z.array(z.object({ NetworkSettings: z.object({ Networks: z.record(z.string(), z.object({ IPAddress: z.ipv4(), GlobalIPv6Address: z.ipv6() })) }) })).length(1)
      .parse(JSON.parse(docker("inspect", siblingStarted.phase.containerId)));
    const siblingNetwork = inspected[0].NetworkSettings.Networks[`crew-job-${jobA}`]; assert.ok(siblingNetwork);
    const fixtureRequest = { ...target(jobB), request: { kind: "write", path: "network-fixtures.json", text: JSON.stringify({ ...witnesses.config,
      sibling: [siblingNetwork.IPAddress, siblingNetwork.GlobalIPv6Address] }), expectedDigest: null } };
    await invoke("dispatch", fixtureRequest); const fixtureWritten = await finished(fixtureRequest);
    if (fixtureWritten.phase.kind !== "completed") throw new Error("Network witness configuration was not settled");
    assert.equal(fixtureWritten.phase.result.isError, false); await acknowledge(fixtureWritten);
    const isolation = { ...target(jobB), request: command("node network-probe.mjs") };
    await invoke("dispatch", isolation); const isolated = await finished(isolation);
    if (isolated.phase.kind !== "completed") throw new Error("Network boundary probe was not settled");
    assert.equal(isolated.phase.result.isError, false, isolated.phase.result.text);
    const boundaries = JSON.parse(JSON.parse(isolated.phase.result.text).stdout.text);
    assert.equal(boundaries.productionEgressBoundaries, "passed");
    await writeFile(join(config.output, "network-boundaries.json"), JSON.stringify(boundaries)); await acknowledge(isolated);
    await witnesses.positive("post"); await witnesses.noLeaks();
    const siblingFinished = await finished(sibling);
    if (siblingFinished.phase.kind !== "completed") throw new Error("Sibling witness outcome was lost");
    assert.equal(siblingFinished.phase.result.isError, false, siblingFinished.phase.result.text);
    const siblingWitness = JSON.parse(JSON.parse(siblingFinished.phase.result.text).stdout.text);
    assert.equal(siblingWitness.siblingCanary, "passed");
    assert.ok(siblingWitness.preAt <= boundaries.probeStartedAt && siblingWitness.postAt >= boundaries.probeEndedAt, "Live sibling must bracket the actual hostile probe");
    await writeFile(join(config.output, "sibling-witness.json"), JSON.stringify(siblingWitness)); await acknowledge(siblingFinished);
    const continuing = { ...target(jobB), request: command("sleep 2; printf resumed >> effect-count; printf original_container_finished") };
    await invoke("dispatch", continuing); await restart();
    const recovered = await finished(continuing);
    assert.equal(recovered.phase.kind, "completed");
    if (recovered.phase.kind === "completed") assert.equal(JSON.parse(recovered.phase.result.text).stdout.text, "original_container_finished");
    await acknowledge(recovered);
    await invoke("quiesce", { jobId: jobB, generation: 1 });
    assert.equal(await invoke("adopt", originalAdoption), 1, "A lost adoption reply replays its receipt after quiescence");
    assert.deepEqual(await manager.call("dispatch", { ...target(jobB), request: command("printf replay_must_not_reactivate") }), { code: "stale_generation" });
    const successorAdoption = { jobId: jobB, previousGeneration: 1, adoptionId: randomUUID() };
    assert.equal(await invoke("adopt", successorAdoption), 2);
    assert.deepEqual(await manager.call("dispatch", { ...target(jobB), request: command("printf stale_worker_must_not_run") }), { code: "stale_generation" });
    assert.equal(runtimeAttempt.parse(await invoke("dispatch", { ...once, generation: 2 })).phase.kind, "retired");
    const longA = { ...target(jobA,directGeneration), request: command("trap '' TERM; while :; do sleep 1; done") };
    const heartbeatScript = `const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setInterval(()=>require("node:fs").appendFileSync("heartbeat","x"),20)'],{detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1000)`;
    const quotedHeartbeat = "'" + heartbeatScript.replaceAll("'", "'\\''") + "'";
    const longB = { ...target(jobB, 2), request: command(`node -e ${quotedHeartbeat}`) };
    const activeA = runtimeAttempt.parse(await invoke("dispatch", longA)), activeB = runtimeAttempt.parse(await invoke("dispatch", longB));
    assert.equal(activeA.phase.kind, "running"); assert.equal(activeB.phase.kind, "running");
    const retainedCaptureId = randomUUID();
    assert.deepEqual(await manager.call("capture-workspace", { jobId: jobB, generation: 2, captureId: retainedCaptureId }), { code: "runtime_recovery_required" },
      "Content capture cannot run while repository processes are still alive");
    assert.deepEqual(await manager.call("inspect-linked-scope", { jobId: jobB, generation: 2, operationId: longB.operationId, attemptId: longB.attemptId }), { code: "runtime_recovery_required" });
    const thirdJob = config.overflowJobId; await invoke("adopt", { jobId: thirdJob, previousGeneration: 0, adoptionId: randomUUID() });
    assert.deepEqual(await manager.call("dispatch", { ...target(thirdJob), request: command("false") }), { code: "runtime_busy" });
    await delay(500);
    const stopping = httpRequest({ socketPath: config.api.socket, path: "/v1/terminate", method: "POST", headers: { "content-type": "application/json" } }, response => response.resume());
    stopping.on("error", () => {});
    stopping.end(JSON.stringify({ jobId: jobB, generation: 2 }));
    let unconfirmedTerminationObserved = false;
    for (let count = 0; count < 300; count++) {
      const saved = z.object({ jobs: z.array(z.object({ jobId: z.string(), phase: z.string() })), attempts: z.array(runtimeAttempt) })
        .parse(JSON.parse(await readFile(join(config.directory, "runtime.json"), "utf8")));
      if (saved.jobs.find(job => job.jobId === jobB)?.phase === "quiescing") {
        const attempt = saved.attempts.find(attempt => attempt.attemptId === longB.attemptId);
        unconfirmedTerminationObserved = attempt?.phase.kind === "running";
        break;
      }
      await delay(10);
    }
    stopping.destroy();
    assert.equal(unconfirmedTerminationObserved, true, "Fault must occur before persisted termination confirmation");
    await restart();
    const terminated = z.array(runtimeAttempt).parse(await invoke("terminate", { jobId: jobB, generation: 2 }));
    const killed = terminated.find(value => value.attemptId === longB.attemptId); assert.ok(killed);
    assert.equal(killed.phase.kind, "uncertain");
    if (killed.phase.kind === "uncertain") { assert.equal(killed.phase.termination?.noDescendants, true); assert.equal("exitCode" in (killed.phase.termination ?? {}), false); }
    assert.equal(await invoke("adopt", successorAdoption), 2, "Adoption replay cannot reactivate a terminated generation");
    assert.deepEqual(await manager.call("dispatch", { ...target(jobB, 2), request: command("false") }), { code: "stale_generation" });
    await invoke("quiesce", { jobId: jobB, generation: 2 });
    assert.deepEqual(await manager.call("adopt", { jobId: jobB, previousGeneration: 2, adoptionId: randomUUID() }), { code: "runtime_recovery_required" },
      "Proved local quiescence never authorizes repeating an unknown effect");
    await invoke("terminate", { jobId: jobA, generation: directGeneration });
    assert.deepEqual(await invoke("terminate", { jobId: jobB, generation: 2 }), terminated);
    if (killed.phase.kind !== "uncertain" || !killed.phase.termination) throw new Error("Missing actual termination proof");
    const scopeTarget = { jobId: jobB, generation: 2, operationId: killed.operationId, attemptId: killed.attemptId };
    const linkedScope = runtimeLinkedScope.parse(await invoke("inspect-linked-scope", scopeTarget));
    assert.equal(linkedScope.installationId, config.installationId); assert.equal(linkedScope.policyDigest, config.policyDigest);
    assert.equal(linkedScope.inputDigest, killed.inputDigest); assert.equal(linkedScope.terminationDigest, canonicalDigest(killed.phase.termination));
    assert.deepEqual(await invoke("inspect-linked-scope", scopeTarget), linkedScope);
    assert.deepEqual(await manager.call("inspect-linked-scope", { ...scopeTarget, operationId: randomUUID() }), { code: "runtime_conflict" });
    await writeFile(join(config.output, "linked-operation-scope.json"), JSON.stringify(linkedScope));
    const linked = { jobId: jobB, generation: 2, operationId: killed.operationId, attemptId: killed.attemptId,
      commandId: randomUUID(), newOperationId: randomUUID(), newAttemptId: randomUUID(), inputDigest: killed.inputDigest,
      terminationDigest: canonicalDigest(killed.phase.termination) };
    // This private runtime gate supplies a controlled trusted-broker consent
    // receipt. The later SQL owner journey must qualify admission separately.
    assert.deepEqual(await invoke("authorize-linked-operation", linked), linked);
    await restart(); assert.deepEqual(await invoke("authorize-linked-operation", linked), linked);
    assert.equal(await invoke("adopt", { jobId: jobB, previousGeneration: 2, adoptionId: randomUUID() }), 3);
    assert.deepEqual(await manager.call("dispatch", { ...target(jobB, 3), request: longB.request }), { code: "runtime_conflict" });
    const beforeCapture = await readFile(join(config.directory, "runtime.json"));
    const retainedCapture = runtimeWorkspaceSnapshotReceipt.parse(await invoke("capture-workspace", { jobId: jobB, generation: 3, captureId: retainedCaptureId }));
    assert.ok(retainedCapture.bytes > 0); assert.equal(retainedCapture.jobId, jobB);
    assert.deepEqual(await readFile(join(config.directory, "runtime.json")), beforeCapture, "Capturing a stopped uncertain attempt cannot change the attempt or its linked authority");
    assert.deepEqual(await client.status({ ...scopeTarget, generation: 3 }), killed);
    await writeFile(join(config.output, "workspace-snapshot-retained-unknown.json"), JSON.stringify({ receipt: retainedCapture, original: killed }));
    await invoke("quiesce", { jobId: jobB, generation: 3 });
    assert.deepEqual(await invoke("inspect-linked-scope", { ...scopeTarget, generation: 3 }), linkedScope);
    assert.equal(await invoke("adopt", { jobId: jobB, previousGeneration: 3, adoptionId: randomUUID() }), 4);
    assert.deepEqual(await invoke("inspect-linked-scope", { ...scopeTarget, generation: 4 }), linkedScope);
    const successor = { jobId: jobB, generation: 4, operationId: linked.newOperationId, attemptId: linked.newAttemptId, request: longB.request };
    assert.deepEqual(await manager.call("dispatch", { ...successor, request: command("printf changed_scope_must_not_run") }), { code: "runtime_conflict" });
    assert.equal(runtimeAttempt.parse(await invoke("dispatch", successor)).phase.kind, "running");
    assert.deepEqual(await client.status({ jobId: jobB, generation: 4, operationId: killed.operationId, attemptId: killed.attemptId }), killed);
    await delay(300);
    await invoke("terminate", { jobId: jobB, generation: 4 }); await invoke("quiesce", { jobId: jobB, generation: 4 });
    assert.deepEqual(await manager.call("adopt", { jobId: jobB, previousGeneration: 4, adoptionId: randomUUID() }), { code: "runtime_recovery_required" });
    const sentinel = docker("run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534", "--memory", "128m", "--memory-swap", "128m", "--cpus", "1", "--pids-limit", "32",
      "--mount", `type=bind,source=${config.workspaces.poolPath}/${jobB}/workspace,target=/workspace,readonly`, "--entrypoint", "/usr/local/bin/node", config.docker.imageId,
      "-e", 'const fs=require("node:fs");const first=fs.statSync("/workspace/heartbeat").size;if(!first)process.exit(42);setTimeout(()=>{if(fs.statSync("/workspace/heartbeat").size!==first)process.exit(43);process.stdout.write(JSON.stringify({heartbeatStopped:true,bytes:first,effect:fs.readFileSync("/workspace/effect-count","utf8")}))},500)');
    const proof = JSON.parse(sentinel); assert.equal(proof.heartbeatStopped, true); assert.equal(proof.effect, "onceresumed");
    await writeFile(join(config.output, "heartbeat.json"), sentinel);
    await writeFile(join(config.output, "runtime-state.json"), await readFile(join(config.directory, "runtime.json")));
    await writeFile(join(config.output, "result.json"), JSON.stringify({ codingRuntime: "passed", scenario: config.scenario, persistedResultReplayAfterManagerRestart: true, sameRunningContainerRecovered: true,
      staleNewOperationRefused: true, globalTwoContainerLimit: true, wholeContainerTerminationAndHeartbeatStopped: true, unknownResultPreservedAfterControl: true,
      actualRootAllocatorAndAssignedUid: true, repositoryDirectoryModeChangesAccepted: true, completionObservedWithoutWorkerPolling: true, actualPrivateUnixApiClient: true,
      separateWorkerAccountVerified: true, productionRuntimeEntrypoint: true, productionEgressIntegration: "passed-live-dns-canaries-rebind-redirect-sibling", failedShellIsError: true,
      lostTerminationReplyAndRestartRecovered: true, adoptionReplayAfterTerminationAndQuiescence: true, quiescedUnknownStillRefusesSuccessor: true,
      explicitLinkedRuntimeScope: true, originalUnknownPreservedAfterLinkedAttempt: true, linkedAttemptCannotAuthorizeFurtherRetry: true,
      linkedAuthorizationSurvivedUnstartedGeneration: true,
      actualWorkspaceContentsCaptured: true, unacknowledgedResultPreventsSnapshot: true, workspaceSnapshotReplayAfterManagerRestart: true,
      activeProcessesPreventSnapshot: true, physicallyStoppedUnknownAllowsReadOnlySnapshot: true, snapshotPreservesOriginalUnknownAndAuthority: true,
      linkedOperationScopeBound: true,
      ipv6ProxyAndLiteralBoundaryCases: true, sqlPiToolDeliveryIntegration: "passed", temporalWorkflowIntegration: "passed" }));
  }
} catch (error) {
  failed = true;
  await writeFile(join(config.output, "failure.json"), JSON.stringify(error instanceof Error ? { message: error.message, stack: error.stack } : { message: "unknown" }));
  throw error;
} finally {
  if (manager) { manager.child.kill("SIGKILL"); await manager.exit; }
  if (witnesses) await witnesses.close();
  await writeFile(join(config.output, "runtime-state.json"), await readFile(join(config.directory, "runtime.json")));
  try {
    const ids = docker("ps", "-aq", "--no-trunc", "--filter", `label=crew.installation=${config.installationId}`, "--filter", "label=crew.role=attempt").trim().split(/\s+/).filter(Boolean);
    for (const id of ids) {
      assert.match(id, /^[a-f0-9]{64}$/);
      await writeFile(join(config.output, `container-${id}-inspect.json`), docker("inspect", id));
      await writeFile(join(config.output, `container-${id}-logs.txt`), docker("logs", id));
      docker("rm", "--force", id);
    }
    execFileSync("/opt/crew/runtime/bin/job-runtime-launch", [config.directory, node, join(base, "tests/proof/job-runtime/cleanup.mts"), configPath], { env: {}, encoding: "utf8", timeout: 30000 });
    await writeFile(join(config.output, "cleanup.json"), JSON.stringify({ managerReaped: true, knownAttemptContainersRemoved: true, fixtureNetworksRemoved: true }));
  } catch (error) {
    await writeFile(join(config.output, "cleanup-failure.json"), JSON.stringify(error instanceof Error ? { message: error.message } : { message: "unknown" }));
    if (!failed) throw error;
  }
}
import { maintenanceJourneyEvidence } from "./maintenance-journey-contract.mts";
