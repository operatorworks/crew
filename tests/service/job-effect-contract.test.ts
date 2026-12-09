import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerIntent, brokerPrepared, brokerAttempt } from "../../src/service/job-broker-contract.ts";
import { brokerArtifactRead, brokerArtifactSelection, brokerArtifactMatchesAttempt } from "../../src/service/job-broker-artifact-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion, completionContainerExit, completionFinishedAt } from "../../src/service/job-effect-contract.ts";
import { syntheticPushReadback } from "./job-push-readback-fixture.ts";

test("a separate verified reader completes the semantic result without changing the original exit", () => {
  for (const exit of [{ kind: "signal", signal: 9 } as const, { kind: "unobserved" } as const]) {
    const fixture = syntheticPushReadback({ exit }), completion = effectCompletion.parse(fixture.completion);
    const retirement = effectRetirement.parse({ version: 3, target: completion.target, resultDigest: canonicalDigest(completion.result),
      completionDigest: canonicalDigest(completion), retired: { backend: "broker", receipt: { kind: "push_readback", completion } } });
    assert.equal(completion.version, 3); if (completion.version !== 3) assert.fail();
    assert.deepEqual(completion.evidence.original.exit, exit);
    assert.deepEqual(completion.evidence.read.exit, { kind: "exit", code: 0 });
    assert.equal(completionFinishedAt(completion), fixture.read.death.observedAt);
    assert.equal(completionContainerExit(completion), null);
    assert.equal(retirementMatchesCompletion(completion, retirement), true);
    assert.equal(effectCompletion.safeParse({ ...completion, version: 2 }).success, false);
    assert.equal(effectRetirement.safeParse({ ...retirement, version: 2 }).success, false);
    assert.equal(retirementMatchesCompletion(completion, { ...retirement, completionDigest: "0".repeat(64) }), false);
  }
});

// Synthetic physical receipts exercise decoding and binding. They do not
// qualify actual processes, SQL first starts, candidate bytes or publication.
function target() { return { ownerId: "owner", jobId: randomUUID(), generation: 1, operationId: randomUUID(), attemptId: randomUUID(),
  backend: "broker", inputDigest: "a".repeat(64), preparedDigest: "b".repeat(64) }; }
function broker() {
  const key = target(), bootId = randomUUID(), nonce = "c".repeat(64), at = new Date().toISOString();
  const handle = { version: 1, deadlineNs: "123456789012345", workspaceLeaseDigest: "0".repeat(64), views: { layout: "private_quota_v1", mode: "mutation", device: "1", projectId: 1000000, hardBytes: 8388608, hardInodes: 512, rootInode: "2", workInode: "3", homeInode: "4", tmpInode: "5", outputInode: "6" }, resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), attemptId: key.attemptId, nonce, cgroupInode: "9999999999999999999", credentialUid: 1000,
    supervisor: { bootId, pid: 101, birth: "1" }, worker: { bootId, pid: 102, birth: "2" } };
  const death = { version: 1, attemptId: key.attemptId, bootId, cgroupInode: handle.cgroupInode, observedBy: { bootId, pid: 103, birth: "3" },
    observedAt: at, procsEmpty: true, populated: false, observedProcesses: [handle.supervisor, handle.worker], observedProcessesGone: true };
  return { kind: "completed", version: 2, result: { text: "retained", isError: false }, target: key, evidence: { backend: "broker", handle,
    start: { ...key, version: 1, installationId: randomUUID(), instanceId: randomUUID(), nonce, catalogDigest: "d".repeat(64), claimedAt: at },
    exit: { kind: "exit", code: 0 }, outputDigest: "e".repeat(64), death: { ...death, evidenceDigest: canonicalDigest(death) } } };
}

test("artifact reads require the exact retained fetch completion before and after ACK", () => {
  const input = broker(), key = input.target, commit = { format: "sha1", hex: "a".repeat(40) }, gitTree = { format: "sha1", hex: "b".repeat(40) };
  const prepared = brokerPrepared.parse({ version: 1, backend: "broker", kind: "fetch_repository", descriptorDigest: "c".repeat(64), bindingRevision: 1,
    authorizationDigest: "d".repeat(64), workspaceLeaseDigest: input.evidence.handle.workspaceLeaseDigest,
    recipe: { kind: "fetch", plan: { jobId: key.jobId, operationId: key.operationId, repository: { host: "github.com", owner: "owned", name: "fixture" }, branch: "main", transport: "ssh" } } });
  const target = { ...key, preparedDigest: canonicalDigest(prepared) }, facts = brokerWorkerFacts.parse({ kind: "fetch", commit, ref: "refs/heads/main",
    bundle: { version: 1, bundleId: target.operationId, commit, bytes: 500, digest: "1".repeat(64) },
    sourceTree: { version: 1, sourceId: target.operationId, commit, gitTree, treeDigest: "2".repeat(64), manifestDigest: "3".repeat(64), entries: 0, bytes: 0, metadataBytes: 100 },
    configuration: {version:1,sourceId:target.operationId,commit,gitTree,sourceDigest:"3".repeat(64),kind:"complete",digest:"4".repeat(64),metadataBytes:200} });
  const completion = effectCompletion.parse({ ...input, target, result: brokerWorkerResult(facts), evidence: { ...input.evidence, start: { ...input.evidence.start, ...target },
    worker: { version: 1, recipeDigest: canonicalDigest(prepared.recipe), factsDigest: canonicalDigest(facts), facts } } });
  if (completion.version !== 2 || completion.evidence.backend !== "broker") assert.fail();
  const { backend: _, ...evidence } = completion.evidence;
  const attempt = brokerAttempt.parse({ ...target, prepared, phase: { ...evidence, kind: "completed", result: completion.result } });
  const read = brokerArtifactRead.parse({ version: 1, expectedIdentity: { installationId: evidence.start.installationId, instanceId: evidence.start.instanceId, policyDigest: "f".repeat(64) },
    scope: { jobId: key.jobId, generation: 1, adoptionId: randomUUID() }, completion, artifact: "bundle" });
  assert.equal(brokerArtifactMatchesAttempt(read, attempt), true);
  const retired = brokerAttempt.parse({ ...attempt, phase: { kind: "retired", handle: evidence.handle, start: evidence.start, death: evidence.death,
    resultDigest: canonicalDigest(completion.result), evidenceDigest: canonicalDigest(attempt.phase) } });
  assert.equal(brokerArtifactMatchesAttempt(read, retired), true);
  assert.equal(brokerArtifactSelection(read).bytes, 500);
  assert.equal(brokerArtifactSelection({ ...read, artifact: "source" }).digest, "3".repeat(64));
  assert.equal(brokerArtifactSelection({ ...read, artifact: "source" }).bytes, 100);
  const configurationRead = brokerArtifactRead.parse({...read,artifact:"configuration"});
  assert.equal(brokerArtifactSelection(configurationRead).digest,"4".repeat(64));
  assert.equal(brokerArtifactSelection(configurationRead).bytes,200);
  assert.equal(brokerArtifactMatchesAttempt(configurationRead,retired),true);
  if (facts.kind !== "fetch" || !facts.configuration) assert.fail();
  for (const configuration of [{...facts.configuration,sourceId:randomUUID()}, {...facts.configuration,sourceDigest:"0".repeat(64)},
    {...facts.configuration,commit:{...commit,hex:"e".repeat(40)}}, {...facts.configuration,gitTree:{...gitTree,hex:"e".repeat(40)}}])
    {
      assert.equal(brokerWorkerFacts.safeParse({...facts,configuration}).success,false);
      assert.equal(brokerWorkerFacts.options[0].safeParse({...facts,configuration}).success,false);
    }
  assert.equal(brokerArtifactMatchesAttempt(read, { ...retired, phase: { ...retired.phase, kind: "intent" } }), false);
  const changed = brokerArtifactRead.parse({ ...read, completion: { ...completion, evidence: { ...completion.evidence, outputDigest: "0".repeat(64) } } });
  assert.equal(brokerArtifactMatchesAttempt(changed, retired), false);
  for (const scope of [{ ...read.scope, jobId: randomUUID() }, { ...read.scope, generation: 0 }]) assert.equal(brokerArtifactRead.safeParse({ ...read, scope }).success, false);
  assert.equal(brokerArtifactRead.safeParse({ ...read, path: "/etc/passwd" }).success, false);
  assert.equal(brokerArtifactRead.safeParse({ ...read, expectedIdentity: { ...read.expectedIdentity, instanceId: randomUUID() } }).success, false);
  // A completed producer may be read by a later active generation; it grants no new start.
  assert.equal(brokerArtifactRead.safeParse({ ...read, scope: { ...read.scope, generation: 2, adoptionId: randomUUID() } }).success, true);
});

test("broker completion retains its own real evidence shape and never projects a container exit", () => {
  const input = broker(), completion = effectCompletion.parse(input);
  assert.deepEqual(completion, input); assert.equal(completionContainerExit(completion), null);
  assert.equal(effectCompletion.safeParse({ ...input, evidence: { ...input.evidence, handle: { ...input.evidence.handle, resourcePolicyDigest: "0".repeat(64) } } }).success, false);
  assert.equal(completionFinishedAt(completion), input.evidence.death.observedAt);
  for (const changed of [{ backend: "runtime" }, { preparedDigest: "0".repeat(64) }, { inputDigest: "1".repeat(64) }, { attemptId: randomUUID() }])
    assert.equal(effectCompletion.safeParse({ ...input, target: { ...input.target, ...changed } }).success, false);
  assert.equal(effectCompletion.safeParse({ ...input, evidence: { ...input.evidence, start: { ...input.evidence.start, nonce: "f".repeat(64) } } }).success, false);
});

test("broker completion cannot substitute another empty scope or omit an original actor", () => {
  const input = broker();
  for (const changed of [{ cgroupInode: "1" }, { observedProcesses: [input.evidence.handle.supervisor] }, { attemptId: randomUUID() }]) {
    const { evidenceDigest: _, ...prior } = input.evidence.death, body = { ...prior, ...changed };
    assert.equal(effectCompletion.safeParse({ ...input, evidence: { ...input.evidence, death: { ...body, evidenceDigest: canonicalDigest(body) } } }).success, false);
  }
});

test("allocator completion uses capture and settled I/O evidence without claiming allocator daemon death", () => {
  const key = { ...target(), backend: "allocator" }, at = new Date().toISOString(), bootId = randomUUID();
  const settled = { actor: { bootId, pid: 101, birth: "1" }, observedBy: { bootId, pid: 101, birth: "1" }, settledAt: at, noActiveCopy: true };
  const input = { kind: "completed", version: 2, result: { text: "captured", isError: false }, target: key, evidence: { backend: "allocator",
    settlement: { ...settled, evidenceDigest: canonicalDigest(settled) }, receipt: { version: 1, jobId: key.jobId, generation: key.generation,
      operationId: key.operationId, attemptId: key.attemptId, candidateId: randomUUID(), bindingRevision: 1, installationId: randomUUID(), policyDigest: "a".repeat(64),
      leaseDigest: "b".repeat(64), requestDigest: "c".repeat(64), selectionDigest: "d".repeat(64), manifestDigest: "e".repeat(64), treeDigest: "f".repeat(64),
      gitTree: { format: "sha1", hex: "4b825dc642cb6eb9a060e54bf8d69288fbee4904" }, entries: 0, bytes: 0, capturedAt: at } } };
  const completion = effectCompletion.parse(input); assert.deepEqual(completion, input);
  assert.equal(completionContainerExit(completion), null); assert.equal(completionFinishedAt(completion), at);
  assert.equal(effectCompletion.safeParse({ ...input, evidence: { ...input.evidence, receipt: { ...input.evidence.receipt, generation: 2 } } }).success, false);
  if (completion.evidence.backend !== "allocator") assert.fail();
  const { receipt, settlement } = completion.evidence;
  const acknowledgment = effectRetirement.parse({ version: 2, target: completion.target, resultDigest: canonicalDigest(completion.result), completionDigest: canonicalDigest(completion),
    retired: { backend: "allocator", receipt: { jobId: receipt.jobId, generation: receipt.generation, operationId: receipt.operationId, attemptId: receipt.attemptId,
      candidateId: receipt.candidateId, requestDigest: receipt.requestDigest, actor: settlement.actor,
      phase: { kind: "retired", receiptDigest: canonicalDigest(receipt), settlement } } } });
  assert.equal(retirementMatchesCompletion(completion, acknowledgment), true);
  if (acknowledgment.retired.backend !== "allocator") assert.fail();
  const changed = effectRetirement.parse({ ...acknowledgment, retired: { ...acknowledgment.retired, receipt: {
    ...acknowledgment.retired.receipt, phase: { ...acknowledgment.retired.receipt.phase, receiptDigest: "0".repeat(64) } } } });
  assert.equal(retirementMatchesCompletion(completion, changed), false);
});

test("broker retirement binds its exact prepared attempt, original result and full physical evidence", () => {
  const input = broker();
  const prepared = brokerPrepared.parse({ version: 1, backend: "broker", kind: "fetch_repository", descriptorDigest: "d".repeat(64), bindingRevision: 1, authorizationDigest: "a".repeat(64), workspaceLeaseDigest: input.evidence.handle.workspaceLeaseDigest,
    recipe: { kind: "fetch", plan: { jobId: input.target.jobId, operationId: input.target.operationId, repository: { host: "github.com", owner: "owner", name: "repo" },
      transport: "https", branch: "main", expected: { format: "sha1", hex: "f".repeat(40) } } } });
  input.target.preparedDigest = canonicalDigest(prepared); input.evidence.start.preparedDigest = canonicalDigest(prepared);
  const completion = effectCompletion.parse(input);
  if (completion.version !== 2 || completion.evidence.backend !== "broker") assert.fail();
  const { backend: _, ...facts } = completion.evidence;
  const acknowledgment = effectRetirement.parse({ version: 2, target: completion.target, resultDigest: canonicalDigest(completion.result), completionDigest: canonicalDigest(completion),
    retired: { backend: "broker", receipt: { ...completion.target, prepared, phase: { kind: "retired", handle: facts.handle, start: facts.start, death: facts.death,
      resultDigest: canonicalDigest(completion.result), evidenceDigest: canonicalDigest({ ...facts, kind: "completed", result: completion.result }) } } } });
  assert.equal(retirementMatchesCompletion(completion, acknowledgment), true);
  const changed = effectCompletion.parse({ ...completion, evidence: { ...completion.evidence, outputDigest: "0".repeat(64) } });
  assert.equal(retirementMatchesCompletion(changed, { ...acknowledgment, completionDigest: canonicalDigest(changed) }), false);
  assert.equal(retirementMatchesCompletion(completion, { ...acknowledgment, resultDigest: "0".repeat(64) }), false);
  assert.equal(effectRetirement.safeParse({ ...acknowledgment, target: { ...acknowledgment.target, preparedDigest: "0".repeat(64) } }).success, false);
  if (acknowledgment.version !== 2 || acknowledgment.retired.backend !== "broker") assert.fail();
  const author = { name: "Fixture", email: "fixture@example.com", unixSeconds: 1 };
  const largePrepared = brokerPrepared.parse({ ...prepared, kind: "commit_candidate", recipe: { kind: "commit", candidate: {
    version: 1, jobId: input.target.jobId, generation: 1, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(),
    bindingRevision: 1, installationId: facts.start.installationId, policyDigest: "0".repeat(64), leaseDigest: "1".repeat(64), requestDigest: "2".repeat(64),
    selectionDigest: "3".repeat(64), manifestDigest: "4".repeat(64), treeDigest: "5".repeat(64), gitTree: { format: "sha1", hex: "f".repeat(40) }, entries: 0, bytes: 0, capturedAt: facts.death.observedAt,
  }, plan: { format: "sha1", tree: { format: "sha1", hex: "f".repeat(40) },
    parent: null, author, committer: author, message: "\x01".repeat(65536) } } });
  const largeTarget = { ...completion.target, preparedDigest: canonicalDigest(largePrepared) }, largeStart = { ...facts.start, preparedDigest: largeTarget.preparedDigest };
  brokerIntent.parse({ ...largeTarget, prepared: largePrepared });
  if (largePrepared.recipe.kind !== "commit") assert.fail();
  for (const candidate of [
    { ...largePrepared.recipe.candidate, jobId: randomUUID() },
    { ...largePrepared.recipe.candidate, generation: 2 },
    { ...largePrepared.recipe.candidate, bindingRevision: 2 },
    { ...largePrepared.recipe.candidate, gitTree: { format: "sha1", hex: "0".repeat(40) } },
  ]) {
    const invalid = brokerPrepared.parse({ ...largePrepared, recipe: { ...largePrepared.recipe, candidate } });
    assert.equal(brokerIntent.safeParse({ ...largeTarget, prepared: invalid, preparedDigest: canonicalDigest(invalid) }).success, false);
  }
  const large = effectCompletion.parse({ ...completion, target: largeTarget, evidence: { ...completion.evidence, start: largeStart } });
  const largeAcknowledgment = effectRetirement.parse({ ...acknowledgment, target: largeTarget, completionDigest: canonicalDigest(large), retired: { backend: "broker", receipt: {
    ...largeTarget, prepared: largePrepared, phase: { ...acknowledgment.retired.receipt.phase, start: largeStart,
      evidenceDigest: canonicalDigest({ ...facts, start: largeStart, kind: "completed", result: completion.result }) } } } });
  assert.ok(Buffer.byteLength(JSON.stringify(largeAcknowledgment)) > 262144, "A valid escaped commit plan exceeds the historical runtime receipt bound");
  assert.equal(retirementMatchesCompletion(large, largeAcknowledgment), true);
});

test("versioned runtime retirement retains its actual container exit and refuses substituted death evidence", () => {
  const key = { ...target(), backend: "runtime" }, exit = { containerId: "c".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "d".repeat(64) };
  const completion = effectCompletion.parse({ kind: "completed", version: 2, target: key, result: { text: "exact\0output", isError: false }, evidence: { backend: "runtime", exit } });
  const acknowledgment = effectRetirement.parse({ version: 2, target: key, completionDigest: canonicalDigest(completion), resultDigest: canonicalDigest(completion.result),
    retired: { backend: "runtime", receipt: { jobId: key.jobId, generation: key.generation, operationId: key.operationId, attemptId: key.attemptId,
      inputDigest: key.inputDigest, toolKind: "read", containerName: `crew-attempt-${key.attemptId}`, phase: { kind: "retired", resultDigest: canonicalDigest(completion.result), exit } } } });
  assert.equal(retirementMatchesCompletion(completion, acknowledgment), true);
  if (acknowledgment.retired.backend !== "runtime") assert.fail();
  const changed = effectRetirement.parse({ ...acknowledgment, retired: { ...acknowledgment.retired, receipt: { ...acknowledgment.retired.receipt,
    phase: { ...acknowledgment.retired.receipt.phase, exit: { ...exit, evidenceDigest: "0".repeat(64) } } } } });
  assert.equal(retirementMatchesCompletion(completion, changed), false);
});
