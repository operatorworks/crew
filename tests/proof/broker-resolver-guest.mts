import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, chown, link, mkdir, readlink, rm, symlink, writeFile } from "node:fs/promises";

export async function qualifyPublicResolver(prefix: string) {
  const original = await readlink("/etc/resolv.conf"), directory = "/run/crew-resolver-probe", source = directory + "/resolv.conf";
  const probe = () => spawnSync(prefix + "/bin/broker-resolver-probe", [], { env: {}, encoding: "utf8", timeout: 10000 });
  await mkdir(directory, { mode: 0o755 });
  await chown(directory, 0, 0);
  await writeFile(source, "nameserver 192.0.2.1\n", { mode: 0o644 });
  await writeFile("/run/crew-resolver-hidden", "owned synthetic hidden canary", { mode: 0o444 });
  try {
    await rm("/etc/resolv.conf"); await symlink(source, "/etc/resolv.conf");
    for (const uid of [0, 995]) {
      await chown(source, uid, uid); const result = probe(); assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), "public resolver inode preserved read-only; runtime masked");
    }
    const refused = () => { const result = probe(); assert.equal(result.status, 71, result.stderr); assert.match(result.stderr, /broker_resolver_unproven/); };
    for (const uid of [1000, 2000]) { await chown(source, uid, uid); refused(); }
    await chown(source, 0, 0);
    await chmod(source, 0o666); refused(); await chmod(source, 0o644);
    await chmod(directory, 0o700); refused(); await chmod(directory, 0o755);
    await chmod(directory, 0o777); refused(); await chmod(directory, 0o755);
    await chown(directory, 2000, 2000); refused(); await chown(directory, 0, 0);
    await link(source, directory + "/alias"); refused(); await rm(directory + "/alias");
    await writeFile(source, Buffer.alloc(65537)); refused();
  } finally {
    await rm("/etc/resolv.conf"); await symlink(original, "/etc/resolv.conf");
    await rm(directory, { recursive: true }); await rm("/run/crew-resolver-hidden");
  }
  // Restoration must preserve the real fixture DNS before the SQL/HTTPS proof.
  await access("/etc/resolv.conf", constants.R_OK);
}
