import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";
import { nativeDatabase } from "./native-fixtures.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const rollbackPy = join(repoRoot, "deploy/vm/rollback.py");
const checkHostSh = join(repoRoot, "deploy/vm/check-host.sh");

async function buildFakeRelease(root: string, commit: string, schemas: number[], temporalVersion = "1.32.2") {
  const release = join(root, "opt/crew/releases", commit);
  const runtime = join(root, "opt/crew/runtime", commit, "bin");
  await mkdir(join(release, "src/service/sql"), { recursive: true, mode: 0o755 });
  await mkdir(join(release, "deploy/vm"), { recursive: true, mode: 0o755 });
  await mkdir(runtime, { recursive: true, mode: 0o755 });

  // Copy real deploy/vm templates from checkout so rendered unit generation is genuine.
  const deploySrc = join(repoRoot, "deploy/vm");
  const { readdir, copyFile, chmod } = await import("node:fs/promises");
  for (const name of await readdir(deploySrc)) {
    if (name === "__pycache__") continue;
    const srcPath = join(deploySrc, name);
    const info = await stat(srcPath);
    if (!info.isFile()) continue;
    if (name === "pins.json") {
      const pins = JSON.parse(await readFile(srcPath, "utf8"));
      pins.tools.temporal.version = temporalVersion;
      await writeFile(join(release, "deploy/vm/pins.json"), JSON.stringify(pins, null, 2) + "\n", { mode: 0o644 });
    } else {
      await copyFile(srcPath, join(release, "deploy/vm", name));
      await chmod(join(release, "deploy/vm", name), 0o644);
    }
  }
  await writeFile(join(release, "package-lock.json"), `{"lockfileVersion":3,"commit":"${commit}"}\n`, { mode: 0o644 });
  for (const version of schemas) {
    const padded = String(version).padStart(3, "0");
    await writeFile(join(release, "src/service/sql", `${padded}-fixture.sql`), `-- migration ${version}\n`, { mode: 0o644 });
  }
  for (const bin of ["node", "gh", "caddy", "age", "rootlesskit", "docker"]) {
    await writeFile(join(runtime, bin), `#!/bin/sh\necho ${bin}-${commit}\n`, { mode: 0o555 });
  }
  // Write exact .release.json integrity marker matching install.py's format.
  const tree: Record<string, unknown> = {};
  async function walk(dir: string, rel = "") {
    for (const name of (await readdir(dir)).sort()) {
      if (rel === "" && name === ".release.json") continue;
      const full = join(dir, name);
      const nextRel = rel ? `${rel}/${name}` : name;
      const info = await stat(full);
      if (info.isDirectory()) {
        tree[nextRel] = { directoryMode: info.mode & 0o777 };
        await walk(full, nextRel);
      } else {
        const bytes = await readFile(full);
        tree[nextRel] = { sha256: createHash("sha256").update(bytes).digest("hex"), mode: info.mode & 0o777 };
      }
    }
  }
  await walk(release);
  await writeFile(join(release, ".release.json"), JSON.stringify({ version: 1, commit, tree }, null, 2) + "\n", { mode: 0o644 });
}

test("rollback proves schema compatibility check, refuses incompatible prior release, and stages compatible rollback with manifest and preserved secrets", async t => {
  const db = await nativeDatabase(t);
  const root = await mkdtemp(join(tmpdir(), "crew-rollback-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "var/lib/crew"), { recursive: true, mode: 0o755 });
  await mkdir(join(root, "etc/crew/public"), { recursive: true, mode: 0o755 });
  await mkdir(join(root, "usr/bin"), { recursive: true, mode: 0o755 });

  const { rows: schemaRows } = await db.pool.query<{ version: number }>("SELECT version FROM birbcrew_ts.schema_versions ORDER BY version");
  const liveSchemas = schemaRows.map(r => r.version);
  assert.ok(liveSchemas.length >= 151);

  const currentCommit = "b".repeat(40);
  const compatiblePrior = "a".repeat(40);
  const incompatiblePrior = "9".repeat(40);
  const temporalMismatchPrior = "8".repeat(40);

  await buildFakeRelease(root, currentCommit, liveSchemas, "1.32.2");
  await buildFakeRelease(root, compatiblePrior, liveSchemas, "1.32.2");
  await buildFakeRelease(root, incompatiblePrior, liveSchemas.slice(0, -1), "1.32.2");
  await buildFakeRelease(root, temporalMismatchPrior, liveSchemas, "1.31.0");

  // Stage synthetic secret files that rollback must never modify.
  const secretPath = join(root, "etc/crew/go.json");
  const secretValue = `SYNTHETIC_ROLLBACK_SECRET_${randomUUID()}`;
  await writeFile(secretPath, secretValue, { mode: 0o600 });
  const secretBefore = await stat(secretPath);

  // Stage current deployment.json & owned /usr/bin/gh & Caddyfile.
  const ghBytes = await readFile(join(root, "opt/crew/runtime", currentCommit, "bin/gh"));
  await writeFile(join(root, "usr/bin/gh"), ghBytes, { mode: 0o555 });
  const ghDigest = createHash("sha256").update(ghBytes).digest("hex");
  await writeFile(join(root, "etc/crew/public/Caddyfile"),
    `{\n    admin off\n}\ncrew.example.com {\n    handle /v1/* {\n        reverse_proxy 127.0.0.1:8080 {\n            flush_interval -1\n        }\n    }\n    handle {\n        respond 404\n    }\n}\n`,
    { mode: 0o644 });
  const installationId = randomUUID();
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify({
    version: 1, installationId, hostname: "crew.example.com",
    applicationCommit: currentCommit,
    release: `/opt/crew/releases/${currentCommit}`,
    runtime: `/opt/crew/runtime/${currentCommit}/bin`,
    managedFiles: { "usr/bin/gh": ghDigest },
    servicesActivated: true, runtimeQualified: true,
  }, null, 2) + "\n", { mode: 0o644 });

  // 1. Incompatible prior release (missing newest applied SQL migration) MUST be refused.
  const refusedSchema = spawnSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", incompatiblePrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedSchema.status, 2);
  const refusedPayload = JSON.parse(refusedSchema.stdout);
  assert.equal(refusedPayload.compatible, false);
  assert.equal(refusedPayload.reason, "incompatible_schema_versions");
  assert.deepEqual(refusedPayload.unknownSchemas, [liveSchemas.at(-1)]);
  assert.equal(refusedPayload.action, "restore_matched_backup_isolated");
  assert.equal(JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8")).applicationCommit, currentCommit);

  // 2. Temporal version mismatch MUST be refused.
  const refusedTemporal = spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", temporalMismatchPrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedTemporal.status, 2);
  assert.equal(JSON.parse(refusedTemporal.stdout).reason, "incompatible_temporal_version");

  // 3. Compatible prior release with maintenance hold lifecycle succeeds, preserves credentials, writes immutable rollback manifest, and updates units.
  const maintenance = new InstallationMaintenance(db.pool);
  const holdId = randomUUID();
  assert.equal((await maintenance.begin({ holdId, purpose: "rollback" })).phase, "held");
  const stagedRaw = execFileSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", compatiblePrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  const staged = JSON.parse(stagedRaw);
  assert.equal(staged.status, "staged");
  assert.equal(staged.fromCommit, currentCommit);
  assert.equal(staged.toCommit, compatiblePrior);
  const manifest = JSON.parse(await readFile(staged.manifest, "utf8"));
  assert.equal(manifest.fromCommit, currentCommit);
  assert.equal(manifest.toCommit, compatiblePrior);
  assert.equal(manifest.operatorAccessPreserved, true);
  const nextDeployment = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  assert.equal(nextDeployment.applicationCommit, compatiblePrior);
  assert.ok(nextDeployment.managedFiles["etc/crew/public/Caddyfile"]);
  assert.ok(nextDeployment.managedFiles["etc/crew/public/docker.json"]);
  assert.match(await readFile(join(root, "etc/systemd/system/crew-coding.service"), "utf8"), new RegExp(compatiblePrior));
  // Refuses world-readable --database-url-file to protect DB credentials.
  const badUrlFile = join(root, "etc/crew/bad-db.url");
  await writeFile(badUrlFile, "postgres://user:pass@127.0.0.1:5432/crew\n", { mode: 0o644 });
  const refusedPerms = spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", compatiblePrior, "--database-url-file", badUrlFile], { encoding: "utf8" });
  assert.equal(refusedPerms.status, 1);
  // Private credential untouched and absent from manifest/deployment.
  const secretAfter = await stat(secretPath);
  assert.equal(await readFile(secretPath, "utf8"), secretValue);
  assert.equal(secretAfter.mtimeMs, secretBefore.mtimeMs);
  assert.ok(!(await readFile(staged.manifest, "utf8")).includes(secretValue));
  assert.ok(!(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8")).includes(secretValue));
  assert.equal((await maintenance.release(holdId)).phase, "open");

  // 4. Staged host verification script validates manifest, Caddy allowlist/SSE, and pinned gh binary.
  const check = spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" });
  const checkResult = JSON.parse(check.stdout);
  assert.equal(checkResult.checks.deployment_manifest.ok, true);
  assert.equal(checkResult.checks.caddy_config_allowlist_and_sse.ok, true);
  assert.equal(checkResult.checks.pinned_gh_binary.ok, true);
});
