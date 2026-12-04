import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { effectCompletion, completionContainerExit, completionFinishedAt } from "../../src/service/job-effect-contract.ts";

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
});
