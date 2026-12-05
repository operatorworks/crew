import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, lstat, readdir, unlink } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { RuntimeState } from "../../src/service/job-runtime-state.ts";
import { JobRuntime, runtimePolicyDigest } from "../../src/service/job-runtime.ts";
import { canonicalDigest, canonical } from "../../src/service/canonical-json.ts";
import { runtimeCheckoutDispatch, runtimeCheckoutImport } from "../../src/service/job-runtime-checkout-contract.ts";
import { runtimeCheckoutAttempt, runtimeRegistry, runtimeTarget } from "../../src/service/job-runtime-contract.ts";
import { checkoutStageName } from "../../src/service/job-checkout-contract.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { brokerArtifactRead, brokerArtifactSelection } from "../../src/service/job-broker-artifact-contract.ts";
import { physicalStartReceipt, physicalStartRequest } from "../../src/service/job-physical-start-contract.ts";
import { containerObservation } from "../../src/service/job-docker.ts";
import { candidateServiceCoverage } from "../../src/service/job-candidate-lifecycle.ts";

// Fault injection supplies Root, SQL and Docker replies. Native locking,
// durable journals, streamed files and atomic directory replacement are real.
// This fixture does not qualify a helper process, SQL authority or containers.
const config = z.strictObject({ directory: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const uid = process.getuid?.(), gid = process.getgid?.(); assert.ok(uid && uid >= 1000); assert.ok(gid);
const installationId = randomUUID(), identity = { installationId, instanceId: randomUUID(), policyDigest: "b".repeat(64) };
const poolPath = join(dirname(config.directory), "pool"); await mkdir(poolPath, { mode: 0o700 });
const workspaceConfig = { socket: "/controlled/allocator.sock", poolPath, poolUuid: randomUUID(), device: (await lstat(poolPath, { bigint: true })).dev.toString(),
  policyDigest: "a".repeat(64), executionGid: gid, writableUid: uid, writableGid: gid };
const dockerConfig = { socket: "/controlled/docker.sock", imageId: "sha256:" + "a".repeat(64) };
const brokerConfig = { socket: "/controlled/broker.sock", clientGid: 4000, identity };
const policyDigest = runtimePolicyDigest({ version: 2, docker: dockerConfig, workspaces: workspaceConfig, networkPolicyDigest: "c".repeat(64), broker: brokerConfig });
const state = await RuntimeState.open({ directory: config.directory, installationId, policyDigest, protocolVersion: 3 });
const observations = new Map<string, z.infer<typeof containerObservation>>();
const requests = new Map<string, ReturnType<typeof runtimeCheckoutDispatch.parse>>();
const adopted = new Map<string, string>();
const bundle = Buffer.from("controlled bundle bytes\0\xff"), source = Buffer.from("controlled source bytes 🪶");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const counts = { created: 0, started: 0, claimed: 0, reads: 0, installed: 0 };
let mode: "normal" | "claim_pending" | "stream_pending" | "stage_pending" | "lost_start" | "lost_create" | "retained_install_intent" | "bad_receipt" | "helper_refused" | "stop_after_helper" = "normal";
let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
let streamJoined = false;
let closeCalls = 0;
let stoppingAfterHelper: Promise<unknown> | null = null;
const unused = async () => { throw new Error("Unexpected controlled call"); };
const options: ConstructorParameters<typeof JobRuntime>[0] = { state,
  docker: { config: dockerConfig,
    async managed() { return [...observations.keys()]; },
    async inspect(id) { return observations.get(id) ?? [...observations.values()].find(value => value.Name === "/" + id) ?? null; },
    async confirmEmpty(id) { assert.ok(!observations.get(id)?.State.Running); return { path: "/controlled/" + id, observation: "absent" }; },
    confirmProcessScope: unused, commandProgress: unused,
    async create(name, input) {
      const body = z.object({ Labels: z.record(z.string(), z.string()), Env: z.array(z.string()), HostConfig: z.object({ Mounts: z.array(z.object({ Source: z.string(), Target: z.string(), ReadOnly: z.boolean() })) }).passthrough() }).passthrough().parse(input);
      counts.created++; const id = createHash("sha256").update(name).digest("hex");
      observations.set(id, containerObservation.parse({ ...body, Id: id, Name: "/" + name, Image: dockerConfig.imageId, Config: body,
        HostConfig: { ...body.HostConfig, PidMode: "" }, Mounts: body.HostConfig.Mounts.map(mount => ({ Type: "bind", Source: mount.Source, Destination: mount.Target, RW: !mount.ReadOnly })),
        State: { Status: "created", Pid: 0, Running: false, Restarting: false, Dead: false, ExitCode: 0, FinishedAt: "", StartedAt: "0001-01-01T00:00:00Z", OOMKilled: false }, NetworkSettings: { Networks: {} } }));
      if (mode === "lost_create") throw new Error("Controlled lost create reply"); return id;
    },
    async start(id) {
      counts.started++; const observed = observations.get(id); assert.ok(observed);
      const mount = observed.Mounts.find(mount => mount.Destination === "/workspace"); assert.ok(mount);
      await writeFile(join(mount.Source, "exact.bin"), Buffer.from([0, 255, 0, 10]));
      observed.State = { ...observed.State, ExitCode: mode === "helper_refused" ? 1 : 0, Status: "exited", StartedAt: new Date().toISOString(), FinishedAt: new Date().toISOString() };
      if (mode === "lost_start") throw new Error("Controlled lost start reply");
    },
    async stop(id) { const observed = observations.get(id); if (observed) observed.State.Running = false; },
    async remove(id) {
      const observed = observations.get(id);
      if (mode === "retained_install_intent" && observed?.State.Status === "exited") {
        const value = requests.get(observed.Config.Labels["crew.job"]); assert.ok(value);
        const stage = JSON.parse(await readFile(join(config.directory, `checkout-${value.attemptId}.stage.json`), "utf8"));
        const imported = JSON.parse(await readFile(join(config.directory, `checkout-${value.attemptId}.import.json`), "utf8"));
        const plan = { version: 1, target: stage.target, adoptionId: value.prepared.source.read.scope.adoptionId,
          bindingRevision: value.prepared.source.bindingRevision, imported: imported.imported, stage: stage.stage };
        await writeFile(join(config.directory, `checkout-${value.attemptId}.json`), canonical({ version: 1, installationId, runtimePolicyDigest: policyDigest, plan }), { mode: 0o400, flag: "wx" });
      }
      observations.delete(id);
    },
    async logs(id) {
      const observed = observations.get(id); assert.ok(observed); const request = requests.get(observed.Config.Labels["crew.job"]); assert.ok(request);
      if (mode === "helper_refused") return JSON.stringify({ kind: "refused", code: "checkout_import_unproven" });
      if (mode === "stop_after_helper") stoppingAfterHelper = runtime.terminate(scope(request));
      const tree = request.prepared.source.read.completion.evidence.worker.facts.sourceTree;
      return JSON.stringify({ kind: "imported", receipt: { ...runtimeCheckoutImport(request), treeDigest: mode === "bad_receipt" ? "0".repeat(64) : tree.treeDigest, entries: tree.entries, bytes: tree.bytes } });
    } },
  workspaces: { config: workspaceConfig, provisionCandidates: unused, capture: unused, captureSelected: unused,
    async allocate(jobId) { return { jobId, projectId: 1000000, phase: "ready", policyDigest: workspaceConfig.policyDigest, poolUuid: workspaceConfig.poolUuid,
      device: workspaceConfig.device, root: join(poolPath, jobId), bytes: 1048576, inodes: 512 }; },
    async controlCandidates(input) {
      const { scope } = z.object({ scope: z.object({ jobId: z.string(), generation: z.number() }) }).parse(input);
      return candidateServiceCoverage.parse({ version: 1, identity: { installationId, registryId: identity.instanceId, poolUuid: workspaceConfig.poolUuid,
        device: workspaceConfig.device, policyDigest: workspaceConfig.policyDigest, candidatePolicyDigest: "a".repeat(64) },
        registry: { version: 1, authority: { ...scope, adoptionId: adopted.get(scope.jobId), phase: "active" }, attempts: [] } });
    },
    async prepareCheckoutStage(input) {
      const request = z.object({ jobId: z.uuid(), operationId: z.uuid(), attemptId: z.uuid(), generation: z.number(), adoptionId: z.uuid(), leaseDigest: z.string() }).parse(input);
      const root = join(poolPath, request.jobId); await mkdir(join(root, checkoutStageName(request.attemptId)), { mode: 0o700 });
      const inode = async (path: string) => { const info = await lstat(path, { bigint: true }); return { inode: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() }; };
      const receipt = { version: 1 as const, jobId: request.jobId, operationId: request.operationId, attemptId: request.attemptId, leaseDigest: request.leaseDigest,
        device: workspaceConfig.device, root: await inode(root), workspace: await inode(join(root, "workspace")), staged: await inode(join(root, checkoutStageName(request.attemptId))) };
      if (mode === "stage_pending") { entered.resolve(); await release.promise; }
      return { kind: "created" as const, request, receipt };
    } },
  networks: { policyDigest: "c".repeat(64), acquire: unused, async release() {}, async inventory() { return { networks: [], proxies: [], unverifiedResources: [] }; } },
  checkout: { kind: "enabled", qualification: "disabled", async close() { closeCalls++; },
    starts: { async claim(input) {
      counts.claimed++; const request = physicalStartRequest.parse(input);
      if (mode === "claim_pending") { entered.resolve(); await release.promise; }
      return { kind: "claimed", receipt: physicalStartReceipt.parse({ ...request, version: 1, catalogDigest: "d".repeat(64), claimedAt: new Date().toISOString() }) };
    } },
    broker: { config: brokerConfig, withCandidate: unused, inventory: unused, async readArtifact(input, destination, signal) {
      counts.reads++; const request = brokerArtifactRead.parse(input), bytes = request.artifact === "bundle" ? bundle : source;
      if (mode === "stream_pending") {
        try {
          await pipeline(Readable.from((async function* () { yield bytes; entered.resolve(); await new Promise((_, reject) => {
            if (signal.aborted) reject(signal.reason); else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }); })(), { objectMode: false }), destination, { signal });
        } finally { streamJoined = true; }
      } else await pipeline(Readable.from([bytes]), destination, { signal });
      return brokerArtifactSelection(request);
    } } } };
let runtime = new JobRuntime(options);
const target = (value: unknown) => runtimeTarget.strip().parse(value);
const scope = (value: ReturnType<typeof runtimeCheckoutDispatch.parse>) => ({ jobId: value.jobId, generation: value.generation });
async function request() {
  const jobId = randomUUID(), adoptionId = randomUUID(), operationId = randomUUID(), attemptId = randomUUID(), producerOperation = randomUUID(), producerAttempt = randomUUID();
  adopted.set(jobId, adoptionId); await state.adopt({ jobId, previousGeneration: 0, adoptionId });
  const root = join(poolPath, jobId); await mkdir(root, { mode: 0o700 }); await mkdir(join(root, "workspace"), { mode: 0o700 });
  const producer = { ownerId: "controlled", jobId, generation: 1, operationId: producerOperation, attemptId: producerAttempt, backend: "broker", inputDigest: "a".repeat(64), preparedDigest: "b".repeat(64) };
  const bootId = randomUUID(), supervisor = { bootId, pid: 100, birth: "1" }, worker = { bootId, pid: 101, birth: "2" }, nonce = "c".repeat(64);
  const handle = { version: 1, attemptId: producerAttempt, nonce, resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), workspaceLeaseDigest: "d".repeat(64),
    views: { layout: "private_quota_v1", mode: "mutation", device: "1", projectId: 1000000, rootInode: "2", hardBytes: 1048576, hardInodes: 512, workInode: "3", homeInode: "4", tmpInode: "5", outputInode: "6" },
    deadlineNs: "1234567890", supervisor, worker, credentialUid: 1000, cgroupInode: "123" };
  const death = { version: 1, attemptId: producerAttempt, bootId, cgroupInode: "123", observedBy: { bootId, pid: 102, birth: "3" }, observedAt: new Date().toISOString(),
    procsEmpty: true, populated: false, observedProcesses: [supervisor, worker], observedProcessesGone: true };
  const commit = { format: "sha1", hex: "a".repeat(40) }, facts = { kind: "fetch", commit, ref: `refs/crew/fetch/${producerOperation}`,
    bundle: { version: 1, bundleId: producerOperation, commit, bytes: bundle.length, digest: digest(bundle) },
    sourceTree: { version: 1, sourceId: producerOperation, commit, gitTree: commit, treeDigest: "a".repeat(64), manifestDigest: digest(source), metadataBytes: source.length, bytes: 4, entries: 1 },
    jobBranch: { ref: `refs/heads/codex/crew-${jobId}`, tip: null } };
  const prepared = { version: 1, backend: "runtime", kind: "checkout_repository", descriptorDigest: "d".repeat(64), source: { version: 1, bindingRevision: 1, authorizationDigest: "e".repeat(64), retirementDigest: "f".repeat(64),
    read: { version: 1, expectedIdentity: identity, scope: { jobId, generation: 1, adoptionId }, artifact: "bundle", completion: { kind: "completed", version: 2, target: producer,
      result: { text: JSON.stringify(facts), isError: false }, evidence: { backend: "broker", handle,
        start: { ...producer, ...identity, policyDigest: undefined, nonce, version: 1, catalogDigest: "f".repeat(64), claimedAt: new Date().toISOString() },
        exit: { kind: "exit", code: 0 }, death: { ...death, evidenceDigest: canonicalDigest(death) }, outputDigest: "e".repeat(64),
        worker: { version: 1, recipeDigest: "d".repeat(64), factsDigest: canonicalDigest(facts), facts } } } } } };
  // Do not put the registry policy digest in the strict physical-start receipt.
  delete prepared.source.read.completion.evidence.start.policyDigest;
  const input = { kind: "checkout_repository", fetchOperationId: producerOperation };
  const value = runtimeCheckoutDispatch.parse({ ownerId: "controlled", jobId, generation: 1, operationId, attemptId, backend: "runtime", inputDigest: canonicalDigest(input), preparedDigest: canonicalDigest(prepared), request: input, prepared });
  requests.set(jobId, value); return value;
}
async function dispatched(value: Awaited<ReturnType<typeof request>>) {
  const first = await runtime.dispatchCheckout(value); if (first.phase.kind === "completed") return runtimeCheckoutAttempt.parse(first);
  return runtimeCheckoutAttempt.parse(await runtime.status(target(value)));
}
const normal = await request(), original = await dispatched(normal); assert.equal(original.phase.kind, "completed", JSON.stringify({ phase: original.phase, counts }));
if (original.phase.kind !== "completed") throw new Error(JSON.stringify(original.phase));
assert.equal(original.phase.outcome.kind, "installed"); counts.installed++;
assert.deepEqual(await readFile(join(poolPath, normal.jobId, "workspace/exact.bin")), Buffer.from([0, 255, 0, 10]));
assert.equal(observations.size, 0, "All helper mount references are removed before installation");
assert.equal(runtimeRegistry.safeParse({ ...state.snapshot(), version: 2 }).success, false, "Legacy registry cannot absorb checkout receipts");
const uncertain = { ...original, phase: { kind: "uncertain" as const, containerId: original.phase.exit.containerId, reason: "result_unproven" as const,
  termination: { containerId: original.phase.exit.containerId, terminatedAt: original.phase.exit.finishedAt, noDescendants: true as const, evidenceDigest: original.phase.exit.evidenceDigest } } };
await unlink(join(config.directory, `checkout-${normal.attemptId}.outcome.json`));
await state.replace({ ...original, phase: { kind: "finishing", start: original.phase.start, exit: original.phase.exit } });
runtime = new JobRuntime(options);
assert.deepEqual(await runtime.status(target(normal)), original, "The original rename identity recovers the result before an outcome record exists");
await state.replace(uncertain); runtime = new JobRuntime(options);
assert.deepEqual(await runtime.status(target(normal)), original, "A replacement adopts the original durable outcome without relaunch or rename");
const retired = await runtime.acknowledge({ ...target(normal), resultDigest: canonicalDigest(original.phase.result) }); assert.equal(retired.phase.kind, "retired");
assert.deepEqual(await readdir(join(poolPath, normal.jobId)), ["workspace"]);
assert.equal((await runtime.dispatchCheckout(normal)).phase.kind, "retired"); assert.equal(counts.started, 1);
const dirty = await request(); await writeFile(join(poolPath, dirty.jobId, "workspace/keep.bin"), bundle);
const refused = await dispatched(dirty); assert.equal(refused.phase.kind, "completed");
if (refused.phase.kind !== "completed") throw new Error("No dirty outcome"); assert.equal(refused.phase.outcome.kind, "workspace_not_empty");
assert.equal(refused.phase.result.isError, true); assert.deepEqual(await readFile(join(poolPath, dirty.jobId, "workspace/keep.bin")), bundle);
await runtime.acknowledge({ ...target(dirty), resultDigest: canonicalDigest(refused.phase.result) });
for (const failure of ["claim_pending", "stream_pending", "stage_pending"] as const) {
  mode = failure; entered = Promise.withResolvers(); release = Promise.withResolvers(); const value = await request(); const startsBefore: number = counts.started;
  const pending = runtime.dispatchCheckout(value); await entered.promise;
  if (failure === "claim_pending") assert.equal((await runtime.status(target(value))).phase.kind, "prepared", "Observation cannot consume a live SQL grant wait");
  let stopped = false; const stopping = runtime.terminate(scope(value)).then(() => { stopped = true; });
  await delay(20); assert.equal(counts.started, startsBefore);
  if (failure !== "stream_pending") { assert.equal(stopped, false, "Stop joins original preparation before acknowledging"); release.resolve(); }
  await stopping; await pending; assert.equal(counts.started, startsBefore); assert.equal(observations.size, 0);
  if (failure === "stream_pending") assert.equal(streamJoined, true);
  assert.ok(["cancelled", "uncertain"].includes((await runtime.status(target(value))).phase.kind));
}
mode = "lost_start"; const lost = await request(), started = counts.started;
const recovered = await dispatched(lost); assert.equal(recovered.phase.kind, "completed"); assert.equal(counts.started, started + 1);
assert.equal((await runtime.dispatchCheckout(lost)).phase.kind, "completed"); assert.equal(counts.started, started + 1);
mode = "lost_create"; const lostCreate = await request(), claims = counts.claimed;
assert.equal((await runtime.dispatchCheckout(lostCreate)).phase.kind, "uncertain"); assert.equal(counts.claimed, claims);
await runtime.terminate(scope(lostCreate)); assert.equal(observations.size, 0);
mode = "retained_install_intent"; const retained = await request(), retainedStarts = counts.started;
const held = await dispatched(retained); assert.equal(held.phase.kind, "uncertain"); assert.equal(counts.started, retainedStarts + 1);
assert.deepEqual(await readdir(join(poolPath, retained.jobId, "workspace")), []);
assert.equal((await runtime.status(target(retained))).phase.kind, "uncertain"); assert.equal(counts.started, retainedStarts + 1);
await runtime.terminate(scope(retained)); await runtime.quiesce(scope(retained));
await assert.rejects(runtime.adopt({ jobId: retained.jobId, previousGeneration: 1, adoptionId: randomUUID() }), /runtime_recovery_required/);
assert.equal((await runtime.status(target(retained))).phase.kind, "uncertain");
assert.deepEqual(await readdir(join(poolPath, retained.jobId, "workspace")), []);
mode = "stop_after_helper"; const sealedImport = await request();
assert.equal((await dispatched(sealedImport)).phase.kind, "uncertain"); assert.ok(stoppingAfterHelper); await stoppingAfterHelper;
assert.deepEqual(await readdir(join(poolPath, sealedImport.jobId, "workspace")), []);
assert.equal((await runtime.status(target(sealedImport))).phase.kind, "uncertain");
mode = "bad_receipt"; const bad = await request(); const badResult = await dispatched(bad); assert.equal(badResult.phase.kind, "uncertain");
assert.deepEqual(await readdir(join(poolPath, bad.jobId, "workspace")), []);
mode = "helper_refused"; const workerRefused = await request(); const workerResult = await dispatched(workerRefused);
assert.equal(workerResult.phase.kind, "completed"); if (workerResult.phase.kind !== "completed") throw new Error("Missing refusal");
assert.equal(workerResult.phase.outcome.kind, "import_refused"); assert.equal(workerResult.phase.result.isError, true);
await runtime.acknowledge({ ...target(workerRefused), resultDigest: canonicalDigest(workerResult.phase.result) });
mode = "claim_pending"; entered = Promise.withResolvers(); release = Promise.withResolvers(); const shuttingDown = await request(), shutdownStarts = counts.started;
const pendingShutdownDispatch = runtime.dispatchCheckout(shuttingDown); await entered.promise;
let closed = false; const closing = runtime.close().then(() => { closed = true; });
assert.equal(runtime.close(), runtime.close()); await delay(20); assert.equal(closed, false); assert.equal(closeCalls, 0);
release.resolve(); await closing; await pendingShutdownDispatch;
assert.equal(closeCalls, 1); assert.equal(counts.started, shutdownStarts);
runtime = new JobRuntime(options); await runtime.terminate(scope(shuttingDown)); assert.equal(observations.size, 0);
assert.equal(counts.installed, 1);
process.stdout.write(JSON.stringify({ controlledBoundaries: true, actualNativeLockAndJournal: true, actualStreamsAndAtomicRename: true,
  physicalQualificationClaimed: false, exactInstalledBytes: true, dirtyWorkspacePreserved: true, lateClaimCannotStart: true,
  streamAbortJoined: true, lateStageCannotStart: true, retainedResultRecovered: true, lostStartNotRepeated: true, lostCreateNotClaimed: true,
  legacyReceiptVersionPreserved: true, renameBeforeOutcomeRecovered: true, retainedIntentNeverReauthorized: true, sealedGenerationNeverInstalls: true, retainedIntentBlocksAdoption: true, badReceiptNeverInstalls: true, helperRefusalHonest: true, closeJoinsClaimBeforePoolClosure: true, counts }) + "\n");
