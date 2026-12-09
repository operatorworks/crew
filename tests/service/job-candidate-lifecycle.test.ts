import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { candidateCaptureRequest } from "../../src/service/job-candidate-contract.ts";
import { CandidateStorage } from "../../src/service/job-candidate-storage.ts";
import { captureCandidate, captureInstalledCandidate } from "../../src/service/job-candidates.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { candidateReceiptFromManifest } from "../../src/service/job-candidate-contract.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { candidateRegistry, reserveCandidateCapture, reserveAuthorizedCandidateCapture, adoptCandidateAuthority, sealCandidateAuthority,
  replaceCandidateAttempt, acknowledgeCandidate, observeCandidateActor, observeCandidateSettlement, CandidateLifecycleRefused } from "../../src/service/job-candidate-lifecycle.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),"crew-candidate-lifecycle-")); t.after(() => rm(root,{ recursive: true, force: true }));
  await mkdir(join(root,"workspace")); await writeFile(join(root,"workspace/source.txt"),"Original selected bytes");
  const jobId = randomUUID(), adoptionId = randomUUID(), parent = prepareCandidateTree({ format: "sha1", entries: [] });
  const request = candidateCaptureRequest.parse({ jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(),
    bindingRevision: 1, parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree, format: "sha1", tracked: [], newPaths: ["source.txt"] });
  const config = { lease: { jobId, projectId: 1000000, phase: "ready", policyDigest: "a".repeat(64), bytes: 2 * 1024 ** 2, inodes: 1024,
    poolUuid: randomUUID(), device: String((await lstat(root)).dev), root }, installationId: randomUUID(),
    policy: { version: 1, maxBytes: 1048576, maxCandidates: 8, reserveBytes: 64 * 1024 ** 2 } };
  const initial = adoptCandidateAuthority(candidateRegistry.parse({ version: 1, authority: null, attempts: [] }),{ jobId, adoptionId, previousGeneration: 0 });
  const scope = { jobId, generation: 1 };
  const target = { ...scope, operationId: request.operationId, attemptId: request.attemptId, candidateId: request.candidateId };
  return { root, config, request, scope, target, initial, adoptionId, actor: await observeCandidateActor() };
}

test("authorized capture retains its original nonce and physical start through retirement without allowing a legacy downgrade", async t => {
  const f = await fixture(t), workspace = await lstat(join(f.root,"workspace"),{ bigint: true });
  const call = { version: 2, request: f.request, authority: { ...f.scope, ownerId: "fixture-owner", backend: "allocator", operationId: f.target.operationId,
    attemptId: f.target.attemptId, inputDigest: "b".repeat(64), preparedDigest: "c".repeat(64), instanceId: randomUUID(), workspace: { inode: String(workspace.ino), birthtimeNs: String(workspace.birthtimeNs) } } };
  const reserved = reserveAuthorizedCandidateCapture(f.initial,call,f.actor); assert.ok("version" in reserved.attempt);
  assert.match(reserved.attempt.nonce,/^[a-f0-9]{64}$/);
  assert.deepEqual(reserveAuthorizedCandidateCapture(reserved.state,call,f.actor).attempt,reserved.attempt);
  assert.throws(() => reserveCandidateCapture(reserved.state,f.request,f.actor),CandidateLifecycleRefused);
  assert.throws(() => reserveAuthorizedCandidateCapture(reserved.state,{ ...call, authority: { ...call.authority, preparedDigest: "d".repeat(64) } },f.actor),CandidateLifecycleRefused);
  // Controlled receipt only. Actual SQL first-start authority is exercised by
  // the physical allocator proof, not by constructing this protocol fixture.
  const start = { ...physicalStartTarget.strip().parse(call.authority), version: 1, nonce: reserved.attempt.nonce,
    installationId: f.config.installationId, instanceId: call.authority.instanceId, catalogDigest: "e".repeat(64), claimedAt: new Date().toISOString() };
  const permitted = replaceCandidateAttempt(reserved.state,{ ...reserved.attempt, phase: { kind: "intent", start } });
  assert.throws(() => replaceCandidateAttempt(permitted,{ ...reserved.attempt, phase: { kind: "uncertain", start: null, reason: "capture_refused", settlement: null } }));
  const storage = await CandidateStorage.open(f.config);
  let receipt;
  try { receipt = await captureInstalledCandidate(storage,f.request,call.authority.workspace); } finally { await storage.close(); }
  const settlement = await observeCandidateSettlement(f.actor); assert.ok(settlement);
  assert.throws(() => replaceCandidateAttempt(reserved.state,{ ...reserved.attempt, phase: { kind: "completed", receipt, settlement } }));
  assert.throws(() => replaceCandidateAttempt(permitted,{ ...reserved.attempt, phase: { kind: "completed", receipt, settlement, start: { ...start, nonce: "f".repeat(64) } } }));
  assert.throws(() => replaceCandidateAttempt(permitted,{ ...reserved.attempt, phase: { kind: "completed", receipt, settlement, start: { ...start, instanceId: randomUUID() } } }));
  const completed = replaceCandidateAttempt(permitted,{ ...reserved.attempt, phase: { kind: "completed", receipt, settlement, start } });
  const retired = acknowledgeCandidate(completed,{ ...f.target, receiptDigest: canonicalDigest(receipt) });
  const attempt = retired.attempts[0]; assert.ok("version" in attempt); assert.deepEqual(attempt.phase.start,start);
  assert.deepEqual(acknowledgeCandidate(retired,{ ...f.target, receiptDigest: canonicalDigest(receipt) }),retired);
});

test("capture refuses a replaced installed workspace before retaining any selected bytes", async t => {
  const f = await fixture(t), path = join(f.root,"workspace"), metadata = await lstat(path,{ bigint: true });
  await rename(path,path+"-original"); await mkdir(path); await writeFile(join(path,"source.txt"),"Replacement must not be captured");
  const storage = await CandidateStorage.open(f.config);
  try {
    await assert.rejects(captureInstalledCandidate(storage,f.request,{ inode: String(metadata.ino), birthtimeNs: String(metadata.birthtimeNs) }));
    assert.equal(await storage.load(f.request),null);
  } finally { await storage.close(); }
  assert.equal(await readFile(join(path+"-original","source.txt"),"utf8"),"Original selected bytes");
});

test("an acknowledged candidate survives sealing and stale adoption replays cannot reopen its generation", async t => {
  const f = await fixture(t), reserved = reserveCandidateCapture(f.initial,f.request,f.actor);
  const storage = await CandidateStorage.open(f.config);
  let receipt;
  try { receipt = await captureCandidate(storage,f.request); } finally { await storage.close(); }
  const settlement = await observeCandidateSettlement(f.actor); assert.ok(settlement);
  const completed = replaceCandidateAttempt(reserved.state,{ ...reserved.attempt, phase: { kind: "completed", receipt, settlement } });
  const sealed = sealCandidateAuthority(completed,f.scope);
  assert.equal(reserveCandidateCapture(sealed,f.request,f.actor).fresh,false);
  const replay = adoptCandidateAuthority(sealed,{ jobId: f.scope.jobId, previousGeneration: 0, adoptionId: f.adoptionId });
  assert.deepEqual(replay,sealed);
  const late = { ...f.request, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID() };
  assert.throws(() => reserveCandidateCapture(replay,late,f.actor),CandidateLifecycleRefused);
  const acknowledged = acknowledgeCandidate(sealed,{ ...f.target, receiptDigest: canonicalDigest(receipt) });
  assert.equal(acknowledged.attempts[0].phase.kind,"retired");
  assert.deepEqual(acknowledgeCandidate(acknowledged,{ ...f.target, receiptDigest: canonicalDigest(receipt) }),acknowledged);
  assert.throws(() => acknowledgeCandidate(sealed,{ ...f.target, receiptDigest: "f".repeat(64) }),CandidateLifecycleRefused);
  const newer = adoptCandidateAuthority(acknowledged,{ jobId: f.scope.jobId, previousGeneration: 1, adoptionId: randomUUID() });
  assert.equal(newer.authority?.generation,2);
  assert.throws(() => reserveCandidateCapture(newer,f.request,f.actor),CandidateLifecycleRefused);
});

test("a durable intent and immutable bytes reconcile after a lost reply without reading later workspace edits", async t => {
  const f = await fixture(t), reserved = reserveCandidateCapture(f.initial,f.request,f.actor), registryPath = join(f.root,"registry.json");
  await writeFile(registryPath,JSON.stringify(reserved.state));
  const storage = await CandidateStorage.open(f.config);
  let original;
  try { original = await captureCandidate(storage,f.request); } finally { await storage.close(); }
  await writeFile(join(f.root,"workspace/source.txt"),"Later source that must never replace the original capture");
  const recovered = candidateRegistry.parse(JSON.parse(await readFile(registryPath,"utf8")));
  assert.equal(reserveCandidateCapture(recovered,f.request,f.actor).fresh,false);
  const reader = await CandidateStorage.open(f.config);
  let manifest;
  try { manifest = await reader.inspect({ ...f.target, requestDigest: canonicalDigest(f.request) }); } finally { await reader.close(); }
  assert.ok(manifest);
  assert.deepEqual(candidateReceiptFromManifest(manifest),original);
  const settlement = await observeCandidateSettlement(f.actor); assert.ok(settlement);
  const settled = replaceCandidateAttempt(recovered,{ ...reserved.attempt, phase: { kind: "completed", receipt: original, settlement } });
  assert.equal(sealCandidateAuthority(settled,f.scope).authority?.phase,"quiesced");
  const corrupt = structuredClone(settled); corrupt.attempts[0].requestDigest = "0".repeat(64);
  assert.equal(candidateRegistry.safeParse(corrupt).success,false);
  await assert.rejects((async () => {
    const reader = await CandidateStorage.open(f.config);
    try { await reader.inspect({ ...f.target, requestDigest: "f".repeat(64) }); } finally { await reader.close(); }
  })());
});

test("operation, attempt, candidate and prepared-input identities cannot be exchanged on a capture retry", async t => {
  const f = await fixture(t), { state } = reserveCandidateCapture(f.initial,f.request,f.actor);
  for (const changed of [{ operationId: randomUUID() },{ attemptId: randomUUID() },{ candidateId: randomUUID() },
    { bindingRevision: 2 },{ newPaths: ["different.txt"] }]) {
    assert.throws(() => reserveCandidateCapture(state,{ ...f.request, ...changed },f.actor),CandidateLifecycleRefused);
  }
  assert.throws(() => sealCandidateAuthority(state,f.scope),CandidateLifecycleRefused);
});

test("a live process prevents settlement; actual exit and reaping permit a same-boot death receipt", async t => {
  const child = spawn(process.execPath,["-e","process.stdout.write('ready');setInterval(()=>{},1000)"],{ stdio: ["ignore","pipe","pipe"] });
  const closed = once(child,"close"); t.after(async () => { child.kill("SIGKILL"); await closed; });
  await once(child.stdout,"data"); assert.ok(child.pid);
  const actor = await observeCandidateActor(child.pid);
  assert.equal(await observeCandidateSettlement(actor),null);
  child.kill("SIGKILL"); await closed;
  const proof = await observeCandidateSettlement(actor); assert.ok(proof); assert.equal(proof.noActiveCopy,true);
  const { evidenceDigest, ...evidence } = proof; assert.equal(evidenceDigest,canonicalDigest(evidence));
  assert.equal(await observeCandidateSettlement({ ...actor, bootId: randomUUID() }),null);
});

test("an unproved interrupted capture holds its generation; physical settlement preserves unknown outcome", async t => {
  const f = await fixture(t), reserved = reserveCandidateCapture(f.initial,f.request,f.actor);
  const unknown = replaceCandidateAttempt(reserved.state,{ ...reserved.attempt, phase: { kind: "uncertain", reason: "capture_interrupted", settlement: null } });
  assert.throws(() => sealCandidateAuthority(unknown,f.scope),CandidateLifecycleRefused);
  const settlement = await observeCandidateSettlement(f.actor); assert.ok(settlement);
  const settled = replaceCandidateAttempt(unknown,{ ...unknown.attempts[0], phase: { kind: "uncertain", reason: "capture_interrupted", settlement } });
  const sealed = sealCandidateAuthority(settled,f.scope);
  assert.equal(sealed.attempts[0].phase.kind,"uncertain");
  assert.equal(reserveCandidateCapture(sealed,f.request,f.actor).fresh,false);
  assert.equal(adoptCandidateAuthority(sealed,{ jobId: f.scope.jobId, previousGeneration: 1, adoptionId: randomUUID() }).authority?.generation,2);
});

test("only explicit adoption advances a sealed generation and a replay cannot reopen it", async t => {
  const f = await fixture(t), sealed = sealCandidateAuthority(f.initial,f.scope), adoptionId = randomUUID();
  const adopted = adoptCandidateAuthority(sealed,{ jobId: f.scope.jobId, previousGeneration: 1, adoptionId });
  assert.equal(adopted.authority?.generation,2); assert.equal(adopted.authority?.phase,"active");
  const closed = sealCandidateAuthority(adopted,{ ...f.scope, generation: 2 });
  assert.deepEqual(adoptCandidateAuthority(closed,{ jobId: f.scope.jobId, previousGeneration: 1, adoptionId }),closed);
  assert.throws(() => adoptCandidateAuthority(sealed,{ jobId: f.scope.jobId, previousGeneration: 2, adoptionId }),CandidateLifecycleRefused);
  assert.throws(() => adoptCandidateAuthority(f.initial,{ jobId: f.scope.jobId, previousGeneration: 1, adoptionId }),CandidateLifecycleRefused);
});
