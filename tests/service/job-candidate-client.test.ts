import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JobRuntimeClient } from "../../src/service/job-runtime-client.ts";
import { JobCandidateClient } from "../../src/service/job-candidate-client.ts";
import { candidateProxyControl, candidateServiceIdentity } from "../../src/service/job-candidate-lifecycle.ts";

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
