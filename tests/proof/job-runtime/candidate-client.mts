import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import { prepareCandidateTree } from "../../../src/service/job-candidate-tree.ts";
import { z } from "zod";
import { JobRuntimeClient, runtimeClientConfiguration } from "../../../src/service/job-runtime-client.ts";
import { JobBrokerClient } from "../../../src/service/job-broker-client.ts";
import { JobEffects } from "../../../src/service/job-effects.ts";
import { effectsCoverageActive } from "../../../src/service/job-effects-contract.ts";
import { JobCandidateClient } from "../../../src/service/job-candidate-client.ts";

assert.equal(process.getuid?.(), 61001); assert.equal(process.getgid?.(), 61002);
const config = runtimeClientConfiguration.parse(JSON.parse(process.argv[2])), installationId = z.uuid().parse(process.argv[3]);
assert.equal(process.getgroups?.().includes(config.executionGid), false, "Proxy access cannot depend on joining the execution group");
const runtime = new JobRuntimeClient(config), identity = await runtime.provisionCandidates({});
assert.equal(identity.installationId, installationId);
assert.deepEqual(await runtime.provisionCandidates({}), identity);
const client = new JobCandidateClient(identity, runtime), jobId = randomUUID(), adoption = { jobId, previousGeneration: 0, adoptionId: randomUUID() };
const scope = { jobId, generation: 1 };
const adopted = await client.controlCandidates({ action: "adopt", adoption });
assert.equal(adopted.registry.authority?.phase, "active");
const wrong = new JobCandidateClient({ ...identity, registryId: randomUUID() }, runtime);
await assert.rejects(wrong.controlCandidates({ action: "seal", scope }), /runtime_recovery_required/);
assert.deepEqual(await client.controlCandidates({ action: "status", scope }), adopted, "A wrong registry epoch cannot seal or mutate authority");
await assert.rejects(client.controlCandidates({ action: "synchronize", authority: { ...scope, adoptionId: adoption.adoptionId, phase: "active" } }));
assert.equal((await client.controlCandidates({ action: "seal", scope })).registry.authority?.phase, "quiesced");
assert.equal((await client.controlCandidates({ action: "adopt", adoption })).registry.authority?.phase, "quiesced");
const broker = new JobBrokerClient(JSON.parse(process.argv[5]));
assert.equal(process.getgroups?.().includes(broker.config.clientGid), true);
assert.notEqual(broker.config.clientGid, config.executionGid);
assert.equal(process.getgroups?.().includes(2000), false, "Broker control access cannot join the credential worker group");
const runtimeIdentity = await runtime.inventory();
const effects = new JobEffects({ installationId, runtimePolicyDigest: runtimeIdentity.registry.policyDigest, broker: broker.config.identity, allocator: identity },
  { runtime, broker, allocator: client });
const lifecycleJob = randomUUID(), lifecycleAdoption = { jobId: lifecycleJob, previousGeneration: 0, adoptionId: randomUUID() };
const lifecycle = await effects.adopt(lifecycleAdoption); assert.equal(lifecycle.generation, 1);
assert.equal(effectsCoverageActive(lifecycle.coverage), true);
assert.equal(lifecycle.coverage.runtime.registry.jobs.find(job => job.jobId === lifecycleJob)?.adoptionId, lifecycleAdoption.adoptionId);
assert.equal(lifecycle.coverage.broker.registry.jobs.find(job => job.jobId === lifecycleJob)?.adoptionId, lifecycleAdoption.adoptionId);
assert.equal(lifecycle.coverage.allocator.registry.authority?.adoptionId, lifecycleAdoption.adoptionId);
const cleanup = await effects.quiesce({ jobId: lifecycleJob, generation: 1 });
assert.equal(cleanup.kind, "quiesced"); assert.equal(cleanup.coverage.broker.scopes.length, 0);
assert.equal(cleanup.coverage.allocator.registry.authority?.phase, "quiesced");
const replay = await effects.adopt(lifecycleAdoption); assert.equal(effectsCoverageActive(replay.coverage), false);
let captureEvidence: { candidateCaptureViaRuntime: true; existingWorkspaceLeaseUnchanged: true; adoption: { jobId: string; previousGeneration: number; adoptionId: string } } | null = null;
if (process.argv[4] !== "none") {
  const existingJobId = z.uuid().parse(process.argv[4]), captureAdoption = { jobId: existingJobId, previousGeneration: 0, adoptionId: randomUUID() };
  assert.equal((await effects.adopt(captureAdoption)).generation, 1);
  const parent = prepareCandidateTree({ format: "sha1", entries: [] });
  const request = { jobId: existingJobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(),
    bindingRevision: 1, parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree, format: "sha1", tracked: [], newPaths: [] };
  const captured = await client.captureSelected(request); assert.equal(captured.phase.kind, "completed");
  if (captured.phase.kind !== "completed") throw new Error("Actual Root capture did not complete");
  assert.equal(captured.phase.receipt.entries, 0); assert.equal(captured.phase.receipt.treeDigest, parent.treeDigest);
  const target = { jobId: request.jobId, generation: 1, operationId: request.operationId, attemptId: request.attemptId, candidateId: request.candidateId };
  assert.equal((await client.controlCandidates({ action: "inspect", target })).registry.attempts[0].phase.kind, "completed");
  assert.equal((await client.controlCandidates({ action: "acknowledge", acknowledgment: { ...target, receiptDigest: canonicalDigest(captured.phase.receipt) } })).registry.attempts[0].phase.kind, "retired");
  captureEvidence = { candidateCaptureViaRuntime: true, existingWorkspaceLeaseUnchanged: true, adoption: captureAdoption };
}
process.stdout.write(JSON.stringify({ allocatorControlViaRuntime: true, actualRootProvisioning: true, repeatedIdentityStable: true,
  wrongEpochRefusedBeforeMutation: true, synchronizeUnavailable: true, sealedReplayNeverReactivated: true, clientUid: 61001, executionGroupAbsent: true, actualThreeBackendLifecycle: true, lifecycleCleanupDigest: cleanup.evidenceDigest, captureEvidence }));
