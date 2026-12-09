import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { CandidateStorage, readCandidateBlob } from "../../src/service/job-candidate-storage.ts";
import { captureCandidate } from "../../src/service/job-candidates.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { candidateSourceBytes, consumeCandidateStream } from "../../src/service/job-candidate-stream.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { RuntimeQualificationFiles } from "../../src/service/job-runtime-qualification-files.ts";
import { runtimeQualificationRunAttempt } from "../../src/service/job-runtime-qualification-contract.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { qualificationWorkerPermit, qualificationWorkerInput } from "../../src/service/job-qualification-worker-contract.ts";
import { jobOperationDescriptor } from "../../src/service/job-tool-catalog.ts";
import type { JobBrokerClient } from "../../src/service/job-broker-client.ts";
import { encodeQualificationCommand, encodedQualificationCommandResult, qualificationOutputText } from "../../src/service/job-qualification-result-contract.ts";

test("qualification reports preserve null characters and exact UTF-8 bytes in JSON-safe output",()=>{
  const text="\ufeffe\u0301 🪶\u0000\n",command={kind:"command",purpose:"test",exitCode:0,signal:null,timedOut:false,
    stdout:{text,totalBytes:Buffer.byteLength(text),truncated:false},stderr:{text:"\u0000",totalBytes:1,truncated:false}};
  const encoded=encodeQualificationCommand(command),stored=encodedQualificationCommandResult.parse(JSON.parse(JSON.stringify(encoded)));
  assert.equal(qualificationOutputText(stored.stdout),text);assert.equal(qualificationOutputText(stored.stderr),"\u0000");
  assert.equal(qualificationOutputText(command.stdout),text);assert.ok(!JSON.stringify(encoded).includes("\\u0000"));
  for (const bytes of ["A","AA==\n","AB==","/w==",Buffer.alloc(32769,120).toString("base64")])
    assert.equal(encodedQualificationCommandResult.safeParse({...encoded,stdout:{...encoded.stdout,bytes}}).success,false);
  const largest={...command,stdout:{text:"x".repeat(32000),totalBytes:32000,truncated:true}};
  assert.equal(qualificationOutputText(encodeQualificationCommand(largest).stdout),largest.stdout.text);
  assert.throws(()=>encodeQualificationCommand({...command,stdout:{text:"\u0000".repeat(6000),totalBytes:6000,truncated:false}}));
});

async function removeOwned(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) { await chmod(path, 0o700); for (const child of await readdir(path)) await removeOwned(join(path, child)); }
  await rm(path, { recursive: info.isDirectory(), force: true });
}
async function fixture(t: TestContext, command = "cat tracked.txt") {
  const root = await mkdtemp(join(tmpdir(), "crew-qualification-files-")); t.after(() => removeOwned(root));
  const pool = join(root, "pool"), runtime = join(root, "runtime"), jobId = randomUUID(), job = join(pool, jobId), device = String((await lstat(root)).dev);
  await mkdir(pool); await mkdir(runtime, { mode: 0o700 }); await mkdir(job, { mode: 0o700 }); await mkdir(join(job, "workspace"));
  await writeFile(join(job, "workspace/tracked.txt"), "Original frozen source\n");
  const lease = { jobId, root: job, device, poolUuid: randomUUID(), phase: "ready", projectId: 1000000, policyDigest: "a".repeat(64), bytes: 16 * 1024 ** 2, inodes: 2048 };
  const installationId = randomUUID(), storage = await CandidateStorage.open({ installationId, lease,
    policy: { version: 1, maxBytes: 1048576, maxCandidates: 4, reserveBytes: 64 * 1024 ** 2 } });
  const parent = prepareCandidateTree({ format: "sha1", entries: [] }); let candidate;
  try { candidate = await captureCandidate(storage, { jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(),
    bindingRevision: 1, format: "sha1", tracked: ["tracked.txt"], newPaths: [], parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree }); }
  finally { await storage.close(); }
  const manifest = candidateManifest.parse(JSON.parse(await readFile(join(job, "candidates", candidate.candidateId + ".json"), "utf8")));
  const source = { manifest, async *blobs() { for (const entry of manifest.entries) {
    const file = await open(join(job, "candidates/objects", entry.digest), "r");
    try { yield* readCandidateBlob({ file, uid: process.getuid?.() ?? -1, device, bytes: entry.bytes, digest: entry.digest, format: "sha1" }); } finally { await file.close(); }
  } } };
  const request = { kind: "qualify_candidate", candidateId: candidate.candidateId, check: { kind: "run", name: "Owned check", command, cwd: ".", timeoutMs: 1000, outputAdapter: "external_outputs" } };
  const prepared = { version: 1, backend: "runtime", kind: "qualify_candidate", descriptorDigest: jobOperationDescriptor("qualify_candidate").descriptorDigest, reportId: randomUUID(),
    source: { version: 1, producer: { ownerId: "owned-fixture", jobId, generation: 1, backend: "allocator", operationId: candidate.operationId, attemptId: candidate.attemptId,
      inputDigest: "b".repeat(64), preparedDigest: "c".repeat(64) }, completionDigest: "d".repeat(64), retirementDigest: "e".repeat(64), bindingRevision: 1, authorizationDigest: "f".repeat(64),
      read: { version: 1, expectedIdentity: { installationId, instanceId: randomUUID(), policyDigest: "1".repeat(64) }, scope: { jobId, generation: 2, adoptionId: randomUUID() }, candidate } } };
  const attemptId = randomUUID(), attempt = runtimeQualificationRunAttempt.parse({ version: 4, ownerId: "owned-fixture", jobId, generation: 2, backend: "runtime", operationId: randomUUID(), attemptId,
    inputDigest: canonicalDigest(request), preparedDigest: canonicalDigest(prepared), request, prepared, toolKind: "qualify_candidate", nonce: "2".repeat(64),
    containerName: "crew-attempt-" + attemptId, phase: { kind: "intent" } });
  const target = physicalStartTarget.extend({ backend: runtimeQualificationRunAttempt.shape.backend }).strip().parse(attempt);
  const files = new RuntimeQualificationFiles(runtime, pool, process.getgid?.() ?? -1);
  const broker: Pick<JobBrokerClient, "withCandidate"> = { async withCandidate(input, signal, run) {
    assert.deepEqual(input, prepared.source.read); return consumeCandidateStream({ bytes: candidateSourceBytes(source, signal), receipt: candidate, signal, run });
  } };
  return { root, job, runtime, lease, source, candidate, attempt, target, files, broker };
}

test("qualification retains exact frozen source, separate outputs, and one immutable start permit", async t => {
  const f = await fixture(t), signal = AbortSignal.timeout(10000);
  await f.files.prepare(f.target, f.lease);
  await assert.rejects(f.files.prepare(f.target, f.lease), { code: "EEXIST" });
  await writeFile(join(f.job, "workspace/tracked.txt"), "Mutable workspace changed\n");
  const receipt = await f.files.receive(f.attempt, f.broker, signal), before = await f.files.mounts(f.target, false);
  assert.equal(await readFile(join(before.source, "tracked.txt"), "utf8"), "Original frozen source\n");
  assert.deepEqual(await f.files.source(f.target, signal), receipt);
  await writeFile(join(before.outputs, "result.txt"), "Fresh outputs\n");
  await f.files.source(f.target, signal);
  const permit = { version: 1, target: f.target, containerId: "3".repeat(64), start: { ...f.target, ...f.attempt.prepared.source.read.expectedIdentity,
    nonce: f.attempt.nonce, version: 1, catalogDigest: "4".repeat(64), claimedAt: new Date().toISOString() } };
  // The broker policy digest is not a field of a physical start receipt.
  const { policyDigest: _policy, ...start } = permit.start;
  const checked = qualificationWorkerPermit.parse({ ...permit, start });
  await f.files.permit(f.target, checked);
  assert.equal((await lstat((await f.files.mounts(f.target, true)).input)).mode & 0o7777, 0o555);
  await assert.rejects(f.files.permit(f.target, checked));
  assert.equal((await f.files.start(f.target))?.start.nonce, f.attempt.nonce);
  await chmod(join(before.source, "tracked.txt"), 0o644); await writeFile(join(before.source, "tracked.txt"), "Host mutation\n"); await chmod(join(before.source, "tracked.txt"), 0o444);
  await assert.rejects(f.files.source(f.target, signal));
  assert.deepEqual((await f.files.originalSource(f.target)).receipt, receipt);
});

test("a late broker failure leaves no qualification materialization receipt or worker input", async t => {
  const f = await fixture(t), signal = AbortSignal.timeout(10000); await f.files.prepare(f.target, f.lease);
  const broker: Pick<JobBrokerClient, "withCandidate"> = { async withCandidate(input, signal, run) {
    await f.broker.withCandidate(input, signal, run); throw new Error("Missing terminal verification");
  } };
  await assert.rejects(f.files.receive(f.attempt, broker, signal), /Missing terminal verification/);
  const { path } = await f.files.inspect(f.target);
  await assert.rejects(readFile(join(path, "materialized.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(path, "input/input.json")), { code: "ENOENT" });
  await assert.rejects(f.files.originalSource(f.target));
});

test("qualification input retains a maximum command with worst-case JSON escaping", async t => {
  const command = "\u0001".repeat(32768), f = await fixture(t, command);
  await f.files.prepare(f.target, f.lease); await f.files.receive(f.attempt, f.broker, AbortSignal.timeout(10000));
  const { path } = await f.files.inspect(f.target), bytes = await readFile(join(path, "input/input.json"));
  assert.ok(bytes.length > 131072 && bytes.length <= 600000);
  assert.equal(qualificationWorkerInput.parse(JSON.parse(bytes.toString())).request.check.command, command);
});
