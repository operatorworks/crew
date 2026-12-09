import assert from "node:assert/strict";
import { chmod, chown, link, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { JobBrokerCredentials, BrokerCredentialRefused } from "../../src/service/job-broker-credentials.ts";

/** Called only by the attested, owned Root-state VM proof. No operator paths. */
export async function qualifyBrokerCredentials() {
  assert.equal(process.getuid?.(), 0);
  const directory = "/var/lib/crew-broker-state-proof/credentials";
  const sourceDirectory = join(directory, "operator"), hosts = join(sourceDirectory, "hosts.yml"), identityFile = join(sourceDirectory, "identity"), knownHostsFile = join(sourceDirectory, "known_hosts");
  await mkdir(directory, { mode: 0o700 }); await mkdir(sourceDirectory, { mode: 0o700 }); await chown(sourceDirectory, 1000, 1000);
  const token = "fixture_selected_" + "a".repeat(32), other = "fixture_unselected_" + "b".repeat(32);
  const recipe = { kind: "read_issue", plan: { repository: { host: "github.com", owner: "fixture", name: "fixture" }, number: 1 } };
  const sshRecipe = { kind: "fetch", plan: { jobId: randomUUID(), operationId: randomUUID(), repository: recipe.plan.repository, transport: "ssh", branch: "main", expected: { format: "sha1", hex: "c".repeat(40) } } };
  const config = { credentialUid: 2000, github: { kind: "gh_hosts_file", path: hosts, ownerUid: 1000, account: "fixture" },
    ssh: { kind: "ssh_files", identityFile, knownHostsFile, ownerUid: 1000 } };
  const loader = new JobBrokerCredentials(config);
  async function save(text: string) { await writeFile(hosts, text, { mode: 0o600 }); await chown(hosts, 1000, 1000); await chmod(hosts, 0o600); }
  const current = `github.com:\n  user: fixture\n  oauth_token: ${token}\n  users:\n    fixture:\n      oauth_token: ${token}\n    other:\n      oauth_token: ${other}\n`;
  const unavailable = (error: unknown) => error instanceof BrokerCredentialRefused && error.message === "broker_credential_unavailable" && !JSON.stringify(error).includes(token);
  let refusals = 0;
  async function refused() { await assert.rejects(loader.load(recipe), unavailable); refusals++; }
  try {
    // Neither credential source exists. A local-only recipe must open neither.
    assert.deepEqual(await loader.load({ kind: "export_bundle", bundleId: randomUUID(), tip: { format: "sha1", hex: "a".repeat(40) } }), { kind: "none" });
    await save(current);
    assert.deepEqual(await loader.load(recipe), { kind: "https", token });
    assert.deepEqual(await loader.load({ ...sshRecipe, plan: { ...sshRecipe.plan, transport: "https" } }), { kind: "https", token });
    assert.equal(await readFile(hosts, "utf8"), current);
    await save(`github.com:\n  user: fixture\n  oauth_token: ${token}\n`);
    assert.deepEqual(await loader.load(recipe), { kind: "https", token });
    for (const text of [
      current.replace("user: fixture", "user: other"),
      current.replace(`oauth_token: ${token}`, `oauth_token: ${other}`),
      `github.com:\n  user: fixture\n  users:\n    fixture: {}\n    other:\n      oauth_token: ${other}\n`,
      current + "github.com: {}\n",
      `saved: &saved { user: fixture, oauth_token: ${token} }\ngithub.com: *saved\n`,
      "github.com: !unknown {}\n",
      " ".repeat(65537),
    ]) { await save(text); await refused(); }
    await save(current); await chmod(hosts, 0o640); await refused();
    await chmod(hosts, 0o600); await chown(hosts, 2000, 2000); await refused();
    await chown(hosts, 1000, 1000); await chmod(sourceDirectory, 0o777); await refused(); await chmod(sourceDirectory, 0o700);
    const alias = join(sourceDirectory, "alias"); await link(hosts, alias); await refused(); await unlink(alias);
    await unlink(hosts); await writeFile(alias, current, { mode: 0o600 }); await chown(alias, 1000, 1000); await symlink(alias, hosts); await refused(); await unlink(hosts);
    await save(current); assert.deepEqual(await loader.load(recipe), { kind: "https", token });
    await unlink(hosts);
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-only-not-a-live-key\n-----END OPENSSH PRIVATE KEY-----\n";
    const knownHosts = "github.com ssh-ed25519 AAAAfixtureonlypublichostkey\n";
    await writeFile(identityFile, key, { mode: 0o600 }); await chown(identityFile, 1000, 1000);
    await writeFile(knownHostsFile, knownHosts, { mode: 0o644 }); // Root-owned public known_hosts is supported.
    assert.deepEqual(await loader.load(sshRecipe), { kind: "ssh", privateKey: key, knownHosts });
    await chmod(identityFile, 0o644); await assert.rejects(loader.load(sshRecipe), unavailable);
    await chmod(identityFile, 0o600); await chmod(knownHostsFile, 0o666); await assert.rejects(loader.load(sshRecipe), unavailable);
    await chmod(knownHostsFile, 0o644); await writeFile(knownHostsFile, key); await assert.rejects(loader.load(sshRecipe), unavailable);
    await assert.rejects(new JobBrokerCredentials({ ...config, ssh: null }).load(sshRecipe), unavailable);
    assert.throws(() => new JobBrokerCredentials({ ...config, credentialUid: 1000 }));
    return { selectedCredentialFiles: "passed", selectedAccountOnly: true, legacyAndCurrentGhFiles: true, noAlternativeSourceFallback: true,
      noSourceReadsForLocalRecipe: true, actualOwnershipAndSymlinkChecks: true, yamlAliasesAndDuplicateKeysRefused: true, refusedGithubSources: refusals,
      sshFileMaterialOnly: true, actualAuthenticatedSshTransfer: "not_exercised", actualSqlGateOrOperatorCredentials: "not_exercised" };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
