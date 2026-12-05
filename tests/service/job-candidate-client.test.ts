import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JobRuntimeClient } from "../../src/service/job-runtime-client.ts";
import { JobCandidateClient } from "../../src/service/job-candidate-client.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { candidateProxyCapture, candidateProxyControl, candidateServiceIdentity } from "../../src/service/job-candidate-lifecycle.ts";

test("capture protocol capability mismatches are refused before contacting a physical service", async () => {
  const legacy = candidateServiceIdentity.parse({ installationId: randomUUID(), registryId: randomUUID(), poolUuid: randomUUID(),
    device: "7", policyDigest: "a".repeat(64), candidatePolicyDigest: "b".repeat(64) });
  const qualified = candidateServiceIdentity.parse({ ...legacy, version: 2, capture: "sql_nonce_v1" });
  const request = { jobId: randomUUID(), generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(), bindingRevision: 1,
    parentTreeDigest: "c".repeat(64), parentGitTree: { format: "sha1", hex: "d".repeat(40) }, format: "sha1", tracked: [], newPaths: [] };
  const authorized = { version: 2, request, authority: { jobId: request.jobId, generation: 1, operationId: request.operationId, attemptId: request.attemptId,
    ownerId: "fixture", backend: "allocator", inputDigest: "e".repeat(64), preparedDigest: "f".repeat(64), instanceId: randomUUID(), workspace: { inode: "1", birthtimeNs: "2" } } };
  let calls = 0;
  const transport = { async candidateCapture() { calls++; throw new Error("Unexpected physical capture"); }, async candidateControl() { throw new Error("Unexpected control"); } };
  await assert.rejects(new JobCandidateClient(qualified,transport).captureSelected(request));
  await assert.rejects(new JobCandidateClient(legacy,transport).captureSelected(authorized));
  assert.equal(calls,0);
});

test("candidate control binds the retained epoch and scope, refuses synchronization, and sends a lost mutation only once", async () => {
  const uid = process.getuid?.(), gid = process.getgid?.(); assert.ok(uid !== undefined && gid !== undefined && uid >= 1000);
  const identity = candidateServiceIdentity.parse({ installationId: randomUUID(), registryId: randomUUID(), poolUuid: randomUUID(),
    device: "7", policyDigest: "a".repeat(64), candidatePolicyDigest: "b".repeat(64) });
  const scope = { jobId: randomUUID(), generation: 1 }, adoptionId = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "crew-candidate-wire-")), socket = join(directory, "socket"); await chmod(directory, 0o750);
  let mode = "valid"; const received: string[] = [];
  // This owned peer proves wire binding and loss behavior. Root and Docker
  // metadata here are controlled, with separate current-host/CI qualification.
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const call = candidateProxyControl.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); received.push(call.input.action);
    assert.deepEqual(call.expectedIdentity, identity);
    if (mode === "lost") { response.destroy(); return; }
    response.end(JSON.stringify({ version: 1, identity: mode === "wrong_epoch" ? { ...identity, registryId: randomUUID() } : identity,
      registry: { version: 1, authority: { ...scope, generation: mode === "wrong_scope" ? 2 : 1, adoptionId, phase: "active" }, attempts: [] } }));
  });
  await new Promise<void>(resolve => server.listen(socket, resolve)); await chmod(socket, 0o660);
  const runtime = new JobRuntimeClient({ socket, executionUid: uid, executionGid: gid + 1, clientGid: gid }), client = new JobCandidateClient(identity, runtime);
  try {
    await assert.rejects(client.controlCandidates({ action: "synchronize", authority: { ...scope, adoptionId, phase: "active" } }));
    assert.deepEqual(received, []);
    assert.equal((await client.controlCandidates({ action: "status", scope })).registry.authority?.generation, 1);
    mode = "wrong_epoch"; await assert.rejects(client.controlCandidates({ action: "status", scope }), /runtime_recovery_required/);
    mode = "wrong_scope"; await assert.rejects(client.controlCandidates({ action: "status", scope }), /runtime_recovery_required/);
    mode = "lost"; await assert.rejects(client.controlCandidates({ action: "adopt", adoption: { jobId: scope.jobId, previousGeneration: 0, adoptionId } }), /runtime_recovery_required/);
    assert.deepEqual(received, ["status", "status", "status", "adopt"]);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});

test("candidate capture validates the exact request and settlement, and does not resend a lost reply", async () => {
  const uid = process.getuid?.(), gid = process.getgid?.(); assert.ok(uid !== undefined && gid !== undefined && uid >= 1000);
  const identity = candidateServiceIdentity.parse({ installationId: randomUUID(), registryId: randomUUID(), poolUuid: randomUUID(),
    device: "7", policyDigest: "a".repeat(64), candidatePolicyDigest: "b".repeat(64) });
  const directory = await mkdtemp(join(tmpdir(), "crew-candidate-capture-wire-")), socket = join(directory, "socket"); await chmod(directory, 0o750);
  const input = { jobId: randomUUID(), generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(), bindingRevision: 1,
    parentTreeDigest: "c".repeat(64), parentGitTree: { format: "sha1", hex: "d".repeat(40) }, format: "sha1", tracked: [], newPaths: [] };
  const actor = { bootId: randomUUID(), pid: 1234, birth: "42" };
  const settled = { actor, observedBy: actor, settledAt: new Date().toISOString(), noActiveCopy: true };
  let mode = "valid", calls = 0;
  // Controlled Root metadata exercises the real owned Unix transport only.
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const call = candidateProxyCapture.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); calls++;
    assert.equal(request.url, "/v1/candidate-capture"); assert.deepEqual(call.expectedIdentity, identity);
    if (mode === "lost") { response.destroy(); return; }
    response.end(JSON.stringify({ jobId: input.jobId, generation: 1, operationId: input.operationId, attemptId: input.attemptId,
      candidateId: mode === "wrong_target" ? randomUUID() : input.candidateId, requestDigest: mode === "wrong_input" ? "f".repeat(64) : canonicalDigest(call.input),
      actor, phase: { kind: "uncertain", reason: "capture_refused", settlement: { ...settled,
        actor: mode === "wrong_actor" ? { ...actor, pid: 9999 } : actor,
        evidenceDigest: canonicalDigest({ ...settled, actor: mode === "wrong_actor" ? { ...actor, pid: 9999 } : actor }) } } }));
  });
  await new Promise<void>(resolve => server.listen(socket, resolve)); await chmod(socket, 0o660);
  const runtime = new JobRuntimeClient({ socket, executionUid: uid, executionGid: gid + 1, clientGid: gid }), client = new JobCandidateClient(identity, runtime);
  try {
    assert.equal((await client.captureSelected(input)).phase.kind, "uncertain");
    for (const invalid of ["wrong_target", "wrong_input", "wrong_actor", "lost"]) {
      mode = invalid; await assert.rejects(client.captureSelected(input), /runtime_recovery_required/);
    }
    assert.equal(calls, 5);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
