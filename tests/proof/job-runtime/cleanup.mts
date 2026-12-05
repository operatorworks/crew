import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RuntimeState } from "../../../src/service/job-runtime-state.ts";
import { RootlessNetworkNamespace, networkNamespaceConfiguration } from "../../../src/service/job-network-namespace.ts";
import { JobFirewall, jobFirewallIdentity } from "../../../src/service/job-egress-firewall.ts";
import { JobDocker, dockerConfiguration } from "../../../src/service/job-docker.ts";
import { JobEgress, egressConfiguration } from "../../../src/service/job-egress.ts";

const config = z.object({ directory: z.string(), protocolVersion: z.union([z.literal(2), z.literal(3), z.literal(4)]), installationId: z.uuid(), policyDigest: z.string(), namespace: networkNamespaceConfiguration,
  docker: dockerConfiguration, egress: egressConfiguration,
  jobs: z.array(z.uuid()), output: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const state = await RuntimeState.open({ directory: config.directory, installationId: config.installationId, policyDigest: config.policyDigest, protocolVersion: config.protocolVersion });
const firewall = new JobFirewall(await RootlessNetworkNamespace.open(state, config.namespace));
const docker = await JobDocker.open(config.docker, config.installationId);
const networks = await JobEgress.open({ state, docker }, config.egress);
for (const lease of state.networkState()?.leases ?? []) await networks.release(lease.jobId);
for (const jobId of config.jobs) {
  const identity = jobFirewallIdentity({ installationId: config.installationId, jobId });
  await firewall.remove(identity); await firewall.remove(identity);
}
await networks.decommission();
await writeFile(join(config.output, "firewall-cleanup.json"), JSON.stringify({ ownedInputRulesRemoved: true, idempotentRemovalVerified: true }));
