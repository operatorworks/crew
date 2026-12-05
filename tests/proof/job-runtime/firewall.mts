import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RuntimeState, RuntimeRefused } from "../../../src/service/job-runtime-state.ts";
import { RootlessNetworkNamespace, networkNamespaceConfiguration } from "../../../src/service/job-network-namespace.ts";
import { JobFirewall, jobFirewallIdentity } from "../../../src/service/job-egress-firewall.ts";

const config = z.object({ directory: z.string(), protocolVersion: z.union([z.literal(2), z.literal(3), z.literal(4)]), installationId: z.uuid(), policyDigest: z.string(),
  namespace: networkNamespaceConfiguration,
  jobs: z.tuple([z.uuid(), z.uuid()]), output: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const state = await RuntimeState.open({ directory: config.directory, installationId: config.installationId, policyDigest: config.policyDigest, protocolVersion: config.protocolVersion });
const namespace = await RootlessNetworkNamespace.open(state, config.namespace);
const firewall = new JobFirewall(namespace);
for (const jobId of config.jobs) {
  const identity = jobFirewallIdentity({ installationId: config.installationId, jobId });
  await firewall.ensure(identity); await firewall.ensure(identity);
}
const firstIdentity = jobFirewallIdentity({ installationId: config.installationId, jobId: config.jobs[0] });
const injected = await namespace.iptables("ipv4", ["-I", "INPUT", "1", "-i", "cwunknown", "-j", firstIdentity.chain]);
if (injected.status !== 0) throw new Error("Cannot create owned negative fixture reference");
try {
  let held = false;
  try { await firewall.remove(firstIdentity); }
  catch (error) { if (!(error instanceof RuntimeRefused && error.code === "runtime_recovery_required")) throw error; held = true; }
  if (!held) throw new Error("An unknown chain reference must hold removal");
  const retained = await namespace.iptables("ipv4", ["-S", firstIdentity.chain]);
  if (retained.status !== 0 || !retained.stdout.includes(`-A ${firstIdentity.chain} -j DROP`)) throw new Error("The held chain was modified");
} finally {
  const removed = await namespace.iptables("ipv4", ["-D", "INPUT", "-i", "cwunknown", "-j", firstIdentity.chain]);
  if (removed.status !== 0) throw new Error("Cannot remove owned negative fixture reference");
}
for (const family of ["ipv4", "ipv6"] satisfies Array<"ipv4" | "ipv6">) {
  const rules = await namespace.iptables(family, ["-S", "INPUT"]);
  if (rules.status !== 0) throw new Error("Private namespace rule read failed");
}
await writeFile(join(config.output, "namespace-client.json"), JSON.stringify({ initialInode: namespace.initialInode, privateInode: namespace.privateInode, ipv4InputRead: true, ipv6InputRead: true, ownedJobRulesEnsuredIdempotently: true, unknownReferenceHeldWithoutChangingDrop: true }));
