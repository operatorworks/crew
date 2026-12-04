import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { JobRuntimeClient, runtimeClientConfiguration } from "../../../src/service/job-runtime-client.ts";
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
process.stdout.write(JSON.stringify({ allocatorControlViaRuntime: true, actualRootProvisioning: true, repeatedIdentityStable: true,
  wrongEpochRefusedBeforeMutation: true, synchronizeUnavailable: true, sealedReplayNeverReactivated: true, clientUid: 61001, executionGroupAbsent: true }));
