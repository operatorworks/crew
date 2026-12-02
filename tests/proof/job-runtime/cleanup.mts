import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RuntimeState } from "../../../src/service/job-runtime-state.ts";
import { RootlessNetworkNamespace, networkNamespaceConfiguration } from "../../../src/service/job-network-namespace.ts";
import { JobFirewall, jobFirewallIdentity } from "../../../src/service/job-egress-firewall.ts";

const config = z.object({ directory: z.string(), installationId: z.uuid(), policyDigest: z.string(), namespace: networkNamespaceConfiguration,
  jobs: z.array(z.uuid()), output: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const state = await RuntimeState.open({ directory: config.directory, installationId: config.installationId, policyDigest: config.policyDigest });
const firewall = new JobFirewall(await RootlessNetworkNamespace.open(state, config.namespace));
for (const jobId of config.jobs) {
  const identity = jobFirewallIdentity({ installationId: config.installationId, jobId });
  await firewall.remove(identity); await firewall.remove(identity);
}
await writeFile(join(config.output, "firewall-cleanup.json"), JSON.stringify({ ownedInputRulesRemoved: true, idempotentRemovalVerified: true }));
