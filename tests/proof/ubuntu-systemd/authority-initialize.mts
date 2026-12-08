/** Actual state-owner initialization/adoption only; no repository execution. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { BrokerState } from "../../../src/service/job-broker-state.ts";
import { RuntimeState } from "../../../src/service/job-runtime-state.ts";
import { jobBrokerConfiguration, jobBrokerPolicyDigest } from "../../../src/service/job-broker-configuration.ts";
import { jobRuntimeConfiguration, jobRuntimePolicyDigest } from "../../../src/service/job-runtime-service.ts";
import { restoredAuthorityFloor } from "../../../src/service/job-authority-import-contract.ts";

const input = z.strictObject({ backend: z.enum(["broker", "runtime"]), floor: restoredAuthorityFloor })
  .parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const next = { jobId: input.floor.jobId, previousGeneration: 0, adoptionId: input.floor.adoptionId };
if (input.backend === "broker") {
  const config = jobBrokerConfiguration.parse(JSON.parse(await readFile("/etc/crew/broker.json", "utf8")));
  const state = await BrokerState.openRoot({ mode: "initialize", configuration: { directory: config.directory,
    installationId: config.installationId, instanceId: config.instanceId, policyDigest: jobBrokerPolicyDigest(config),
    lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD) } });
  assert.equal(await state.adopt(next), input.floor.generation);
} else {
  const config = jobRuntimeConfiguration.parse(JSON.parse(await readFile("/etc/crew/runtime.json", "utf8")));
  assert.equal(config.version, 3);
  const state = await RuntimeState.open({ directory: config.directory, installationId: config.installationId,
    policyDigest: jobRuntimePolicyDigest(config), protocolVersion: 4 });
  assert.equal(await state.serial(() => state.adopt(next)), input.floor.generation);
}
console.log(JSON.stringify({ initialized: true, backend: input.backend, generation: input.floor.generation }));
