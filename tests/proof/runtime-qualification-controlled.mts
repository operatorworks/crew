import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, lstat, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { RuntimeState } from "../../src/service/job-runtime-state.ts";
import { runtimeTarget } from "../../src/service/job-runtime-contract.ts";
import { JobRuntime, runtimePolicyDigest } from "../../src/service/job-runtime.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { candidateManifest, candidateReceiptFromManifest } from "../../src/service/job-candidate-contract.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob } from "../../src/service/job-git-objects.ts";
import { candidateSourceBytes, consumeCandidateStream } from "../../src/service/job-candidate-stream.ts";
import { candidateServiceCoverage } from "../../src/service/job-candidate-lifecycle.ts";
import { runtimeQualificationDispatch } from "../../src/service/job-qualification-contract.ts";
import { runtimeQualificationAttempt } from "../../src/service/job-runtime-qualification-contract.ts";
import { qualificationWorkerInput, qualificationWorkerPermit, checkedQualificationWorkerInput, qualificationWorkerResult } from "../../src/service/job-qualification-worker-contract.ts";
import { qualificationStatus } from "../../src/service/job-qualification-report.ts";
import { physicalStartRequest, physicalStartReceipt } from "../../src/service/job-physical-start-contract.ts";
import { jobOperationDescriptor } from "../../src/service/job-tool-catalog.ts";
import { containerObservation } from "../../src/service/job-docker.ts";
import { brokerCoverage } from "../../src/service/job-broker-api-contract.ts";

// Root, SQL and Docker replies are controlled. The native lock, shared queue,
// immutable journals, stream consumption and file verification are real.
const config = z.strictObject({ directory: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const poolPath = join(dirname(config.directory), "pool"); await mkdir(poolPath, { mode: 0o700 });
const uid = process.getuid?.(), gid = process.getgid?.(); assert.ok(uid && gid);
const installationId = randomUUID(), identity = { installationId, instanceId: randomUUID(), policyDigest: "b".repeat(64) }, brokerConfig = { socket: "/controlled/broker.sock", clientGid: 4000, identity };
const workspaceConfig = { socket: "/controlled/allocator.sock", poolPath, poolUuid: randomUUID(), device: String((await lstat(poolPath)).dev),
  policyDigest: "a".repeat(64), executionGid: gid, writableUid: uid, writableGid: gid };
const dockerConfig = { socket: "/controlled/docker.sock", imageId: "sha256:" + "a".repeat(64) };
const policyDigest = runtimePolicyDigest({ version: 3, docker: dockerConfig, workspaces: workspaceConfig, broker: brokerConfig, networkPolicyDigest: "c".repeat(64) });
const state = await RuntimeState.open({ ...config, installationId, policyDigest, protocolVersion: 4 });
const observations = new Map<string, z.infer<typeof containerObservation>>(), outputs = new Map<string, string>();
const sources = new Map<string, { manifest: z.infer<typeof candidateManifest>; bytes: Buffer }>();
const counts = { created: 0, claimed: 0, started: 0, reads: 0 };
let mode: "normal" | "lost_start" | "claim_pending" | "stream_pending" = "normal";
let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), joined = false;
const unused = async () => { throw new Error("Unexpected call outside qualification policy"); };
const options: ConstructorParameters<typeof JobRuntime>[0] = { state,
  docker: { config: dockerConfig, async managed() { return [...observations.keys()]; },
    async inspect(id) { return observations.get(id) ?? [...observations.values()].find(value => value.Name === "/" + id) ?? null; },
    async confirmEmpty(id) { assert.ok(!observations.get(id)?.State.Running); return { path: "/controlled/" + id, observation: "absent" }; },
    async confirmProcessScope(observed) { assert.equal(observations.get(observed.Id)?.State.Running, true); }, commandProgress: unused,
    async create(name, body) {
      counts.created++;
      const request = z.object({ Image: z.string(), Entrypoint: z.array(z.string()), User: z.string(), WorkingDir: z.string(), Env: z.array(z.string()), Labels: z.record(z.string(), z.string()),
        HostConfig: z.object({ Binds: z.array(z.string()) }).passthrough() }).parse(body);
      const id = counts.created.toString(16).padStart(64, "0"), observed = containerObservation.parse({ Id: id, Name: "/" + name, Image: request.Image,
        Config: { ...request, OpenStdin: false, Tty: false, Cmd: [] }, HostConfig: { PidMode: "", IpcMode: "private", ...request.HostConfig },
        State: { Status: "created", Running: false, Restarting: false, Dead: false, Pid: 0, ExitCode: 0, FinishedAt: "", StartedAt: "0001-01-01T00:00:00Z", OOMKilled: false },
        Mounts: request.HostConfig.Binds.map(bind => { const [Source, Destination, mode] = bind.split(":"); return { Type: "bind", Source, Destination, RW: mode === "rw" }; }), NetworkSettings: { Networks: {} } });
      observations.set(id, observed); return id;
    },
    async start(id) {
      counts.started++; const observed = observations.get(id); assert.ok(observed);
      assert.ok(observed.Config.Env?.includes("CREW_JOB_TOOL_RUNNER=1"));
      const inputMount = observed.Mounts.find(mount => mount.Destination === "/run/crew-qualification"); assert.ok(inputMount);
      const input = qualificationWorkerInput.parse(JSON.parse(await readFile(join(inputMount.Source, "input.json"), "utf8"))), permit = qualificationWorkerPermit.parse(JSON.parse(await readFile(join(inputMount.Source, "start.json"), "utf8")));
      const checked = checkedQualificationWorkerInput.parse({ input, permit });
      const capture = { text: "Checked original\n", totalBytes: 17, truncated: false };
      outputs.set(id, JSON.stringify(qualificationWorkerResult(checked, { kind: "command", purpose: "test", exitCode: 0, signal: null, timedOut: false, stdout: capture, stderr: { text: "", totalBytes: 0, truncated: false } })));
      observed.State = { ...observed.State, Status: "running", Running: true, Pid: 100, StartedAt: new Date().toISOString() };
      if (mode === "lost_start") throw new Error("Lost start reply");
    },
    async logs(id) { const result = outputs.get(id); assert.ok(result); return result; },
    async stop(id) { const observed = observations.get(id); assert.ok(observed); observed.State.Running = false; }, async remove(id) { observations.delete(id); },
  },
  workspaces: { config: workspaceConfig, provisionCandidates: unused, prepareCheckoutStage: unused, capture: unused, captureSelected: unused,
    async allocate(jobId) {
      const root = join(poolPath, jobId); try { await mkdir(root, { mode: 0o700 }); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
      return { jobId, root, device: workspaceConfig.device, poolUuid: workspaceConfig.poolUuid, policyDigest: workspaceConfig.policyDigest, projectId: 1000000, phase: "ready", bytes: 16 * 1024 ** 2, inodes: 1024 };
    },
    async controlCandidates(input) {
      const value = z.object({ action: z.literal("status"), scope: z.object({ jobId: z.string(), generation: z.number() }) }).parse(input), authority = state.snapshot().jobs.find(job => job.jobId === value.scope.jobId); assert.ok(authority);
      return candidateServiceCoverage.parse({ version: 1, identity: { installationId, registryId: randomUUID(), poolUuid: workspaceConfig.poolUuid, device: workspaceConfig.device,
        policyDigest: workspaceConfig.policyDigest, candidatePolicyDigest: "d".repeat(64) }, registry: { version: 1, authority: { ...authority, phase: "active" }, attempts: [] } });
    } },
  networks: { policyDigest: "c".repeat(64), acquire: unused, async release() {}, async inventory() { return { proxies: [], networks: [], unverifiedResources: [] }; } },
  checkout: { kind: "enabled", qualification: "enabled", async close() {}, starts: { async claim(input) {
    counts.claimed++; if (mode === "claim_pending") { entered.resolve(); await release.promise; }
    return { kind: "claimed", receipt: physicalStartReceipt.parse({ ...physicalStartRequest.parse(input), version: 1, catalogDigest: "d".repeat(64), claimedAt: new Date().toISOString() }) };
  } }, broker: { config: brokerConfig, readArtifact: unused,
    async inventory() { return brokerCoverage.parse({ registry: { version: 1, ...identity, jobs: state.snapshot().jobs.map(job => ({ ...job })), attempts: [] },
      scopes: [], orphanedScopes: [], changedScopes: [], preparations: [], artifactReads: [], inflight: [] }); },
    async withCandidate(input, signal, run) {
      counts.reads++; const request = z.object({ candidate: z.object({ candidateId: z.string() }) }).parse(input), source = sources.get(request.candidate.candidateId); assert.ok(source);
      const stream = { manifest: source.manifest, async *blobs() {
        try { if (mode === "stream_pending") { entered.resolve(); await release.promise; signal.throwIfAborted(); } yield source.bytes; } finally { joined = true; }
      } };
      return consumeCandidateStream({ bytes: candidateSourceBytes(stream, signal), receipt: candidateReceiptFromManifest(source.manifest), signal, run });
    } } },
};
let runtime = new JobRuntime(options);
async function request(kind: "run" | "not_run" = "run") {
  const jobId = randomUUID(), adoptionId = randomUUID(); await state.adopt({ jobId, previousGeneration: 0, adoptionId });
  const bytes = Buffer.from("original candidate\n"), blob = encodeGitBlob({ format: "sha1", bytes }), tree = prepareCandidateTree({ format: "sha1", entries: [{ kind: "file", path: "tracked.txt", mode: "100644", bytes: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"), gitBlob: blob.id }] });
  const capture = { jobId, generation: 1, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(), bindingRevision: 1, format: "sha1", tracked: ["tracked.txt"], newPaths: [], parentTreeDigest: tree.treeDigest, parentGitTree: tree.gitTree };
  const manifest = candidateManifest.parse({ version: 1, request: capture, requestDigest: canonicalDigest(capture), installationId, policyDigest: "d".repeat(64), leaseDigest: "e".repeat(64), selectionDigest: "f".repeat(64),
    entries: tree.entries, treeDigest: tree.treeDigest, gitTree: tree.gitTree, bytes: bytes.length, capturedAt: new Date().toISOString() });
  const candidate = candidateReceiptFromManifest(manifest); sources.set(candidate.candidateId, { manifest, bytes });
  const request = { kind: "qualify_candidate", candidateId: candidate.candidateId, check: kind === "run" ? { kind: "run", name: "Owned check", command: "cat tracked.txt", cwd: ".", timeoutMs: 1000, outputAdapter: "external_outputs" } :
    { kind: "not_run", name: "Unavailable toolchain", reason: "No suitable toolchain in this fixture." } };
  const prepared = { version: 1, backend: "runtime", kind: "qualify_candidate", descriptorDigest: jobOperationDescriptor("qualify_candidate").descriptorDigest, reportId: randomUUID(),
    source: { version: 1, producer: { ownerId: "owned-fixture", jobId, generation: 1, backend: "allocator", operationId: candidate.operationId, attemptId: candidate.attemptId, inputDigest: "e".repeat(64), preparedDigest: "f".repeat(64) },
      completionDigest: "1".repeat(64), retirementDigest: "2".repeat(64), bindingRevision: 1, authorizationDigest: "3".repeat(64), read: { version: 1, expectedIdentity: identity, scope: { jobId, generation: 1, adoptionId }, candidate } } };
  return runtimeQualificationDispatch.parse({ ownerId: "owned-fixture", jobId, generation: 1, backend: "runtime", operationId: randomUUID(), attemptId: randomUUID(),
    request, prepared, inputDigest: canonicalDigest(request), preparedDigest: canonicalDigest(prepared) });
}
async function complete(input: Awaited<ReturnType<typeof request>>, mutate = false) {
  const running = await runtime.dispatchQualification(input); assert.equal(running.phase.kind, "running");
  if (running.phase.kind !== "running") throw new Error("No controlled container");
  const observed = observations.get(running.phase.containerId); assert.ok(observed);
  assert.deepEqual(observed.Mounts.map(mount => [mount.Destination, mount.RW]), [["/outputs", true], ["/outputs/source", false], ["/run/crew-qualification", false]]);
  if (mutate) { const source = observed.Mounts.find(mount => mount.Destination === "/outputs/source"); assert.ok(source);
    const file = join(source.Source, "tracked.txt"); await chmod(file, 0o644); await writeFile(file, "host mutation\n"); await chmod(file, 0o444); }
  observed.State = { ...observed.State, Status: "exited", Running: false, Pid: 0, FinishedAt: new Date().toISOString() };
  const result = runtimeQualificationAttempt.parse(await runtime.status(runtimeTarget.strip().parse(input))); assert.ok(result.phase.kind === "completed");
  assert.equal(qualificationStatus(result.phase.report), mutate ? "invalid_candidate" : "passed");
  const before = { ...counts }; await runtime.close(); runtime = new JobRuntime(options);
  assert.deepEqual(await runtime.status(runtimeTarget.strip().parse(input)), result); assert.deepEqual(counts, before);
  const ack = { jobId: input.jobId, generation: input.generation, operationId: input.operationId, attemptId: input.attemptId, resultDigest: canonicalDigest(result.phase.result) };
  assert.deepEqual(await runtime.acknowledge(ack), await runtime.acknowledge(ack)); return result;
}
await complete(await request()); await complete(await request(), true);
const unsupported = await request("not_run"), beforeStorage = { ...counts }, stored = await runtime.dispatchQualification(unsupported);
assert.ok(stored.toolKind === "qualify_candidate" && stored.version === 5 && stored.phase.kind === "completed");
assert.equal(qualificationStatus(stored.phase.report), "not_run"); assert.equal("exit" in stored.phase, false); assert.equal(counts.created, beforeStorage.created); assert.equal(counts.started, beforeStorage.started);
const storageAck = { jobId: unsupported.jobId, generation: 1, operationId: unsupported.operationId, attemptId: unsupported.attemptId, resultDigest: canonicalDigest(stored.phase.result) };
assert.deepEqual(await runtime.acknowledge(storageAck), await runtime.acknowledge(storageAck));
mode = "lost_start"; const lost = await request(), lostResult = await runtime.dispatchQualification(lost); assert.equal(lostResult.phase.kind, "uncertain");
const startsBefore = counts.started; await runtime.close(); runtime = new JobRuntime(options);
const reconciled = await runtime.status(runtimeTarget.strip().parse(lost)); assert.equal(reconciled.phase.kind, "uncertain"); assert.equal(counts.started, startsBefore);
await runtime.terminate({ jobId: lost.jobId, generation: 1 }); await runtime.quiesce({ jobId: lost.jobId, generation: 1 });
for (const pending of ["claim_pending", "stream_pending"] as const) {
  mode = pending; entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>(); joined = false;
  const input = await request(), before = counts.started, dispatch = runtime.dispatchQualification(input); await entered.promise;
  const stopping = runtime.terminate({ jobId: input.jobId, generation: 1 }); release.resolve(); await dispatch; await stopping;
  assert.equal(counts.started, before); if (pending === "stream_pending") assert.equal(joined, true);
  await runtime.quiesce({ jobId: input.jobId, generation: 1 });
}
await runtime.close();
process.stdout.write(JSON.stringify({ physicalQualificationClaimed: false, actualNativeLockAndFiles: true, sourceMutationNeverPassed: true, retainedReportRecovered: true,
  notRunHasNoContainer: true, repeatedAck: true, lostStartNeverRepeated: true, lateClaimCannotStart: true, streamAbortJoined: true, counts }) + "\n");
