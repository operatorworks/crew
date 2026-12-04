import assert from "node:assert/strict";
import test from "node:test";
import { JobBrokerCredentials, BrokerCredentialRefused } from "../../src/service/job-broker-credentials.ts";

test("an ordinary service caller cannot read the broker's configured credential source, even for a local recipe", async () => {
  assert.notEqual(process.getuid?.(), 0);
  const loader = new JobBrokerCredentials({ credentialUid: 2000,
    github: { kind: "gh_hosts_file", path: "/must-not-open/operator/hosts.yml", ownerUid: 1000, account: "fixture" }, ssh: null });
  for (const recipe of [
    { kind: "read_issue", plan: { repository: { host: "github.com", owner: "fixture", name: "fixture" }, number: 1 } },
    { kind: "export_bundle", bundleId: "858c3de5-603c-4a41-a944-c9a8b91fe2e9", tip: { format: "sha1", hex: "a".repeat(40) } },
  ]) await assert.rejects(loader.load(recipe), error => error instanceof BrokerCredentialRefused && error.message === "broker_credential_unavailable");
});
