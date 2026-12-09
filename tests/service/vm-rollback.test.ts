import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";
import { nativeDatabase } from "./native-fixtures.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const rollbackPy = join(repoRoot, "deploy/vm/rollback.py");
const checkHostSh = join(repoRoot, "deploy/vm/check-host.sh");

async function buildFakeRelease(root: string, commit: string, schemas: number[], temporalVersion = "1.32.2", opts?: { dropNode?: boolean; realNodeSymlink?: boolean }) {
  const release = join(root, "opt/crew/releases", commit);
  const runtime = join(root, "opt/crew/runtime", commit, "bin");
  await mkdir(join(release, "src/service/sql"), { recursive: true, mode: 0o755 });
  await mkdir(join(release, "deploy/vm"), { recursive: true, mode: 0o755 });
  await mkdir(runtime, { recursive: true, mode: 0o755 });

  // Copy real deploy/vm templates from checkout so rendered unit generation is genuine.
  const deploySrc = join(repoRoot, "deploy/vm");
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
  await writeFile(join(release, "package.json"), `{"type":"module"}\n`, { mode: 0o644 });
  await writeFile(join(release, "package-lock.json"), `{"lockfileVersion":3,"commit":"${commit}"}\n`, { mode: 0o644 });
  for (const version of schemas) {
    const padded = String(version).padStart(3, "0");
    await writeFile(join(release, "src/service/sql", `${padded}-fixture.sql`), `-- migration ${version}\n`, { mode: 0o644 });
  }
  // Wire a minimal recovery-cli wrapper for execute testing when requested.
  await writeFile(join(release, "src/service/recovery-cli.ts"),
    `import { pathToFileURL } from "node:url";\nconst [cmd, modPath, holdId, purpose] = process.argv.slice(2);\nconst { operator } = await import(pathToFileURL(modPath).href);\ntry {\n  if (cmd === "maintenance-begin") console.log(JSON.stringify(await operator.maintenance.begin({ holdId, purpose })));\n  else if (cmd === "maintenance-release") console.log(JSON.stringify(await operator.maintenance.release(holdId)));\n  else throw new Error("unexpected");\n} finally { await operator.close(); }\n`,
    { mode: 0o644 });

  for (const bin of ["node", "gh", "caddy", "age", "rootlesskit", "docker"]) {
    if (bin === "node" && opts?.dropNode) continue;
    if (bin === "node" && opts?.realNodeSymlink) {
      await writeFile(join(runtime, bin), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o555 });
    } else {
      await writeFile(join(runtime, bin), `#!/bin/sh\necho ${bin}-${commit}\n`, { mode: 0o555 });
    }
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

test("rollback enforces schema/runtime/root gates, cleans orphans, executes hold/stop/apparmor/start lifecycle, and hardens check-host", async t => {
  const db = await nativeDatabase(t);
  const root = await mkdtemp(join(tmpdir(), "crew-rollback-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "var/lib/crew"), { recursive: true, mode: 0o755 });
  await mkdir(join(root, "etc/crew/public"), { recursive: true, mode: 0o755 });
  await mkdir(join(root, "etc/systemd/system"), { recursive: true, mode: 0o755 });
  await mkdir(join(root, "usr/bin"), { recursive: true, mode: 0o755 });

  const { rows: schemaRows } = await db.pool.query<{ version: number }>("SELECT version FROM birbcrew_ts.schema_versions ORDER BY version");
  const liveSchemas = schemaRows.map(r => r.version);
  assert.ok(liveSchemas.length >= 151);

  const currentCommit = "b".repeat(40);
  const compatiblePrior = "a".repeat(40);
  const incompatiblePrior = "9".repeat(40);
  const temporalMismatchPrior = "8".repeat(40);
  const incompleteRuntimePrior = "7".repeat(40);

  await buildFakeRelease(root, currentCommit, liveSchemas, "1.32.2", { realNodeSymlink: true });
  await buildFakeRelease(root, compatiblePrior, liveSchemas, "1.32.2", { realNodeSymlink: true });
  await buildFakeRelease(root, incompatiblePrior, liveSchemas.slice(0, -1), "1.32.2");
  await buildFakeRelease(root, temporalMismatchPrior, liveSchemas, "1.31.0");
  await buildFakeRelease(root, incompleteRuntimePrior, liveSchemas, "1.32.2", { dropNode: true });

  // Stage synthetic secret files that rollback must never modify.
  const secretPath = join(root, "etc/crew/go.json");
  const secretValue = `SYNTHETIC_ROLLBACK_SECRET_${randomUUID()}`;
  await writeFile(secretPath, secretValue, { mode: 0o600 });
  const secretBefore = await stat(secretPath);

  // Stage an orphan unit file owned by currentCommit that compatiblePrior lacks.
  const orphanRel = "etc/systemd/system/crew-orphan.service";
  const orphanBytes = Buffer.from("[Unit]\nDescription=Orphan newer service\n");
  await writeFile(join(root, orphanRel), orphanBytes, { mode: 0o644 });
  const orphanDigest = createHash("sha256").update(orphanBytes).digest("hex");

  // Stage current deployment.json & owned /usr/bin/gh & Caddyfile.
  const ghBytes = await readFile(join(root, "opt/crew/runtime", currentCommit, "bin/gh"));
  await writeFile(join(root, "usr/bin/gh"), ghBytes, { mode: 0o555 });
  const ghDigest = createHash("sha256").update(ghBytes).digest("hex");
  const caddyBytes = Buffer.from(
    `{\n    admin off\n}\ncrew.example.com {\n    handle /v1/* {\n        reverse_proxy 127.0.0.1:8080 {\n            flush_interval -1\n            transport http {\n                dial_timeout 5s\n            }\n        }\n    }\n    handle {\n        respond 404\n    }\n}\n`
  );
  await writeFile(join(root, "etc/crew/public/Caddyfile"), caddyBytes, { mode: 0o644 });
  const installationId = randomUUID();
  const initialDeployment = {
    version: 1, installationId, hostname: "crew.example.com",
    applicationCommit: currentCommit,
    release: `/opt/crew/releases/${currentCommit}`,
    runtime: `/opt/crew/runtime/${currentCommit}/bin`,
    managedFiles: {
      "usr/bin/gh": ghDigest,
      "etc/crew/public/Caddyfile": createHash("sha256").update(caddyBytes).digest("hex"),
      [orphanRel]: orphanDigest,
    },
    servicesActivated: true, runtimeQualified: true,
  };
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(initialDeployment, null, 2) + "\n", { mode: 0o644 });

  // 1. Incompatible prior release (missing newest applied SQL migration) MUST be refused.
  const refusedSchema = spawnSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", incompatiblePrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedSchema.status, 2);
  const refusedPayload = JSON.parse(refusedSchema.stdout);
  assert.equal(refusedPayload.compatible, false);
  assert.equal(refusedPayload.reason, "incompatible_schema_versions");
  assert.deepEqual(refusedPayload.unknownSchemas, [liveSchemas.at(-1)]);
  assert.equal(refusedPayload.action, "restore_matched_backup_isolated");

  // 2. Temporal mismatch & incomplete runtime (missing node binary) MUST be refused.
  const refusedTemporal = spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", temporalMismatchPrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedTemporal.status, 2);
  assert.equal(JSON.parse(refusedTemporal.stdout).reason, "incompatible_temporal_version");
  const refusedMissingBin = spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", incompleteRuntimePrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedMissingBin.status, 1);

  // 3. Refuses world-readable --database-url-file and refuses --applied-schemas on execute.
  const badUrlFile = join(root, "etc/crew/bad-db.url");
  await writeFile(badUrlFile, "postgres://user:pass@127.0.0.1:5432/crew\n", { mode: 0o644 });
  assert.equal(spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", compatiblePrior, "--database-url-file", badUrlFile], { encoding: "utf8" }).status, 1);
  assert.notEqual(spawnSync("/usr/bin/python3", [rollbackPy, "execute", "--root", root, "--target-commit", compatiblePrior, "--applied-schemas", "1", "--operator-module", "/tmp/unused.mjs"], { encoding: "utf8" }).status, 0);

  // 4. Stage succeeds cleanly on offline root, cleans orphan unit, updates managed Caddy/Docker, omits maintenanceHoldId, and preserves secrets.
  const staged = JSON.parse(execFileSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", compatiblePrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" }));
  assert.equal(staged.status, "staged");
  assert.deepEqual(staged.removedOrphans, [orphanRel]);
  await assert.rejects(stat(join(root, orphanRel)));
  const stageManifest = JSON.parse(await readFile(staged.manifest, "utf8"));
  assert.equal("maintenanceHoldId" in stageManifest, false, "stage manifest must not fabricate an unacquired maintenanceHoldId");
  const stagedDeployment = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  assert.equal(stagedDeployment.applicationCommit, compatiblePrior);
  assert.ok(stagedDeployment.managedFiles["etc/crew/public/Caddyfile"]);
  assert.ok(stagedDeployment.managedFiles["etc/crew/public/docker.json"]);

  // 5. Full execute lifecycle with stubbed psql/systemctl/apparmor_parser and real InstallationMaintenance hold!
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(initialDeployment, null, 2) + "\n", { mode: 0o644 });
  await rm(join(root, "usr/bin/gh"), { force: true });
  await writeFile(join(root, "usr/bin/gh"), ghBytes, { mode: 0o555 });
  await writeFile(join(root, orphanRel), orphanBytes, { mode: 0o644 });

  const stubDir = await mkdtemp(join(tmpdir(), "crew-rollback-stubs-"));
  t.after(() => rm(stubDir, { recursive: true, force: true }));
  const eventsLog = join(stubDir, "events.log");
  const psqlStub = join(stubDir, "psql");
  await writeFile(psqlStub, `#!/bin/sh\necho "psql:$PGHOST:$PGPORT:$PGDATABASE" >> ${JSON.stringify(eventsLog)}\nprintf '%s\\n' ${liveSchemas.join(" ")}\n`, { mode: 0o755 });
  const systemctlStub = join(stubDir, "systemctl");
  await writeFile(systemctlStub, `#!/usr/bin/env python3
import os, sys
log = ${JSON.stringify(eventsLog)}
args = sys.argv[1:]
with open(log, "a") as f:
    f.write("systemctl:" + " ".join(args) + "\\n")
if args and args[0] == "show":
    print("active" if os.environ.get("FAIL_STOP") == "1" else "inactive")
elif args and args[0] == "is-active":
    sys.exit(0)
`, { mode: 0o755 });
  const apparmorStub = join(stubDir, "apparmor_parser");
  await writeFile(apparmorStub, `#!/bin/sh\necho "apparmor:$*" >> ${JSON.stringify(eventsLog)}\n`, { mode: 0o755 });
  const dbUrl = String(db.pool.options.connectionString);
  const dbUrlFile = join(stubDir, "db.url");
  await writeFile(dbUrlFile, dbUrl + "\n", { mode: 0o600 });
  const operatorMod = join(stubDir, "operator.mjs");
  await writeFile(operatorMod, `import pg from ${JSON.stringify(join(repoRoot, "node_modules/pg/lib/index.js"))};
import { InstallationMaintenance } from ${JSON.stringify(join(repoRoot, "src/service/installation-maintenance.ts"))};
const pool = new pg.Pool({ connectionString: ${JSON.stringify(dbUrl)} });
export const operator = { maintenance: new InstallationMaintenance(pool), close: () => pool.end() };
`, { mode: 0o600 });

  // 5a. If a writer fails to stop, execute aborts BEFORE rewriting deployment.json and leaves hold active!
  const rollbackId = randomUUID();
  const failStop = spawnSync("/usr/bin/python3", [rollbackPy, "execute", "--root", root, "--target-commit", compatiblePrior,
    "--rollback-id", rollbackId, "--database-url-file", dbUrlFile, "--psql", psqlStub,
    "--operator-module", operatorMod, "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub],
    { env: { ...process.env, FAIL_STOP: "1" }, encoding: "utf8" });
  assert.equal(failStop.status, 1);
  assert.match(failStop.stderr, /did not stop before rollback cutover/, `Unexpected failStop stderr: ${failStop.stderr}`);
  assert.equal(JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8")).applicationCommit, currentCommit);
  const maintenance = new InstallationMaintenance(db.pool);
  assert.equal((await maintenance.status()).phase, "held", "Maintenance hold must remain held after aborted stop");

  // 5b. Resuming the SAME rollbackId succeeds, stops user@2001.service + writers, reloads AppArmor, starts units, and releases the hold!
  const execResult = JSON.parse(execFileSync("/usr/bin/python3", [rollbackPy, "execute", "--root", root, "--target-commit", compatiblePrior,
    "--rollback-id", rollbackId, "--database-url-file", dbUrlFile, "--psql", psqlStub,
    "--operator-module", operatorMod, "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub], { encoding: "utf8" }));
  assert.equal(execResult.status, "rolled_back");
  assert.equal(execResult.servicesActivated, true);
  assert.equal((await maintenance.status()).phase, "open", "Maintenance hold must be released after verified start");
  const eventsText = await readFile(eventsLog, "utf8");
  assert.match(eventsText, /systemctl:stop .*user@2001\.service/);
  assert.match(eventsText, /systemctl:stop .*crew-caddy\.service/);
  assert.match(eventsText, /apparmor:-r /);
  assert.match(eventsText, /systemctl:daemon-reload/);
  assert.match(eventsText, /systemctl:is-active --quiet /);

  // Private credential untouched and absent from manifest/deployment.
  const secretAfter = await stat(secretPath);
  assert.equal(await readFile(secretPath, "utf8"), secretValue);
  assert.equal(secretAfter.mtimeMs, secretBefore.mtimeMs);
  assert.ok(!(await readFile(execResult.manifest, "utf8")).includes(secretValue));

  // 6. check-host.sh validates manifest, Caddy digest + allowlist, rejects unknown modes, empty manifests, and commented-out Caddyfiles.
  const check = spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" });
  const checkResult = JSON.parse(check.stdout);
  assert.equal(checkResult.checks.deployment_manifest.ok, true);
  assert.equal(checkResult.checks.caddy_config_allowlist_and_sse.ok, true);
  assert.equal(checkResult.checks.pinned_gh_binary.ok, true);
  assert.equal(spawnSync("/bin/bash", [checkHostSh, "--lve"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).status, 2);
  // Comment-only Caddyfile must fail check-host even if substrings appear in comments.
  await writeFile(join(root, "etc/crew/public/Caddyfile"),
    "# admin off handle /v1/* reverse_proxy 127.0.0.1:8080 flush_interval -1 respond 404\ncrew.example.com {\n  reverse_proxy 127.0.0.1:8080\n}\n", { mode: 0o644 });
  const badCaddy = JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout);
  assert.equal(badCaddy.checks.caddy_config_allowlist_and_sse.ok, false);
  // Empty JSON deployment manifest must fail both deployment_manifest AND pinned_gh_binary.
  await writeFile(join(root, "var/lib/crew/deployment.json"), "{}\n", { mode: 0o644 });
  const emptyManifest = JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout);
  assert.equal(emptyManifest.checks.deployment_manifest.ok, false);
  assert.equal(emptyManifest.checks.pinned_gh_binary.ok, false);
});
