import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";
import { nativeDatabase } from "./native-fixtures.ts";
import { buildFakeRelease, checkHostSh, repoRoot, rollbackPy, writeFakeDeployment } from "./vm-release-fixture.ts";

test("rollback enforces schema/runtime/root/path gates, mid-cutover resume, active-only restart, operator-pool schema check, and isolated check-host", async t => {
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
  const missingHelperPrior = "7".repeat(40);

  await buildFakeRelease(root, currentCommit, liveSchemas, "1.32.2", { wireRealRecoveryCli: true });
  await buildFakeRelease(root, compatiblePrior, liveSchemas, "1.32.2", { wireRealRecoveryCli: true });
  await buildFakeRelease(root, incompatiblePrior, liveSchemas.slice(0, -1), "1.32.2");
  await buildFakeRelease(root, temporalMismatchPrior, liveSchemas, "1.31.0");
  await buildFakeRelease(root, missingHelperPrior, liveSchemas, "1.32.2");
  await rm(join(root, "opt/crew/runtime", missingHelperPrior, "bin/job-runtime-launch"));

  // Stage synthetic secret files that rollback must never modify.
  const secretPath = join(root, "etc/crew/go.json");
  const secretValue = `SYNTHETIC_ROLLBACK_SECRET_${randomUUID()}`;
  await writeFile(secretPath, secretValue, { mode: 0o600 });
  const secretBefore = await stat(secretPath);

  const ghBytes = await readFile(join(root, "opt/crew/runtime", currentCommit, "bin/gh"));
  await writeFile(join(root, "usr/bin/gh"), ghBytes, { mode: 0o555 });
  const { rows: [ctrl] } = await db.pool.query<{ installation_id: string }>(
    "SELECT installation_id FROM birbcrew_ts.recovery_control WHERE singleton");
  const installationId = ctrl.installation_id;
  const seedDeployment = await writeFakeDeployment(root, currentCommit, { installationId, ghBytes });
  execFileSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", currentCommit, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });

  // Add an orphan unit file owned by currentCommit that compatiblePrior lacks.
  const orphanRel = "etc/systemd/system/crew-orphan.service";
  const orphanBytes = Buffer.from("[Unit]\nDescription=Orphan newer service\n");
  await writeFile(join(root, orphanRel), orphanBytes, { mode: 0o644 });
  const orphanDigest = createHash("sha256").update(orphanBytes).digest("hex");
  const initialDeployment = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  initialDeployment.managedFiles[orphanRel] = orphanDigest;
  initialDeployment.servicesActivated = true;
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(initialDeployment, null, 2) + "\n", { mode: 0o644 });

  // 1. Incompatible prior release (missing newest applied SQL migration) MUST be refused.
  const refusedSchema = spawnSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", incompatiblePrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedSchema.status, 2);
  const refusedPayload = JSON.parse(refusedSchema.stdout);
  assert.equal(refusedPayload.compatible, false);
  assert.equal(refusedPayload.reason, "incompatible_schema_versions");
  assert.deepEqual(refusedPayload.unknownSchemas, [liveSchemas.at(-1)]);
  assert.equal(refusedPayload.action, "restore_matched_backup_isolated");

  // 2. Temporal mismatch, missing native helper (job-runtime-launch), and tampered runtime binary (valid 0555 mode, altered bytes) MUST be refused.
  const refusedTemporal = spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", temporalMismatchPrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedTemporal.status, 2);
  assert.equal(JSON.parse(refusedTemporal.stdout).reason, "incompatible_temporal_version");
  const refusedMissingHelper = spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", missingHelperPrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedMissingHelper.status, 1);
  assert.match(refusedMissingHelper.stderr, /job-runtime-launch/, "Missing-helper check must fail on the actual binary check after .runtime.json validation");
  const tamperedPrior = "6".repeat(40);
  await buildFakeRelease(root, tamperedPrior, liveSchemas, "1.32.2");
  const tamperedBin = join(root, "opt/crew/runtime", tamperedPrior, "bin/temporal-server");
  await rm(tamperedBin, { force: true });
  await writeFile(tamperedBin, "#!/bin/sh\necho tampered\n", { mode: 0o555 });
  const refusedTampered = spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", tamperedPrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  assert.equal(refusedTampered.status, 1);

  // A target lacking .runtime.json fails closed (exit 1) after compatibility check,
  // while an incompatible legacy target still exits 2 (incompatible_schema_versions).
  const legacyPrior = "5".repeat(40);
  await buildFakeRelease(root, legacyPrior, liveSchemas, "1.32.2");
  await rm(join(root, "opt/crew/runtime", legacyPrior, "bin/.runtime.json"));
  assert.equal(spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", legacyPrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" }).status, 1);
  const legacyIncompat = "4".repeat(40);
  await buildFakeRelease(root, legacyIncompat, liveSchemas.slice(0, -1), "1.32.2");
  await rm(join(root, "opt/crew/runtime", legacyIncompat, "bin/.runtime.json"));
  assert.equal(spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", legacyIncompat, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" }).status, 2);

  // 3. Refuses out-of-root managedFiles entries, world-readable --database-url-file, --applied-schemas on execute, and alternate-root execute without test override.
  const outsideSentinel = join(tmpdir(), `crew-rollback-sentinel-${randomUUID()}`);
  const sentinelBytes = Buffer.from("do-not-delete\n");
  await writeFile(outsideSentinel, sentinelBytes, { mode: 0o600 });
  t.after(() => rm(outsideSentinel, { force: true }));
  const poisonedDep = structuredClone(initialDeployment);
  poisonedDep.managedFiles[outsideSentinel] = createHash("sha256").update(sentinelBytes).digest("hex");
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(poisonedDep, null, 2) + "\n", { mode: 0o644 });
  assert.equal(spawnSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", compatiblePrior, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" }).status, 1);
  assert.equal(await readFile(outsideSentinel, "utf8"), "do-not-delete\n", "Out-of-root sentinel must never be unlinked");
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(initialDeployment, null, 2) + "\n", { mode: 0o644 });

  const badUrlFile = join(root, "etc/crew/bad-db.url");
  await writeFile(badUrlFile, "postgres://user:pass@127.0.0.1:5432/crew\n", { mode: 0o644 });
  assert.equal(spawnSync("/usr/bin/python3", [rollbackPy, "check", "--root", root, "--target-commit", compatiblePrior, "--database-url-file", badUrlFile], { encoding: "utf8" }).status, 1);
  assert.notEqual(spawnSync("/usr/bin/python3", [rollbackPy, "execute", "--root", root, "--target-commit", compatiblePrior, "--applied-schemas", "1", "--operator-module", "/tmp/unused.mjs"], { encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("/usr/bin/python3", [rollbackPy, "execute", "--root", root, "--target-commit", compatiblePrior, "--operator-module", "/tmp/unused.mjs", "--systemctl", "/bin/systemctl"], { encoding: "utf8" }).status, 2);

  // 4. Stage succeeds cleanly on offline root, cleans orphan unit, updates managed Caddy/Docker, omits maintenanceHoldId, and preserves secrets.
  const stageId = randomUUID();
  const staged = JSON.parse(execFileSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", compatiblePrior, "--rollback-id", stageId, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" }));
  assert.equal(staged.status, "staged");
  assert.equal(staged.fromCommit, currentCommit);
  assert.equal(staged.toCommit, compatiblePrior);
  assert.deepEqual(staged.removedOrphans, [orphanRel]);
  await assert.rejects(stat(join(root, orphanRel)));
  const stageManifest = JSON.parse(await readFile(staged.manifest, "utf8"));
  assert.equal("maintenanceHoldId" in stageManifest, false);
  // Replaying stage with the same rollbackId preserves the immutable manifest's fromCommit/toCommit.
  const stagedReplay = JSON.parse(execFileSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", compatiblePrior, "--rollback-id", stageId, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" }));
  assert.equal(stagedReplay.fromCommit, stageManifest.fromCommit);
  assert.equal(stagedReplay.toCommit, stageManifest.toCommit);
  const targetInventoryBytes = await readFile(join(root, "etc/crew/public/service-inventory.json"));

  // 5. Full execute lifecycle using SHIPPED src/service/recovery-cli.ts (including schema-versions!) + real InstallationRecovery!
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(seedDeployment, null, 2) + "\n", { mode: 0o644 });
  await rm(join(root, "usr/bin/gh"), { force: true });
  await writeFile(join(root, "usr/bin/gh"), ghBytes, { mode: 0o555 });
  execFileSync("/usr/bin/python3", [rollbackPy, "stage", "--root", root, "--target-commit", currentCommit, "--applied-schemas", liveSchemas.join(",")], { encoding: "utf8" });
  const liveInitial = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  await writeFile(join(root, orphanRel), orphanBytes, { mode: 0o644 });
  liveInitial.managedFiles[orphanRel] = orphanDigest;
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(liveInitial, null, 2) + "\n", { mode: 0o644 });

  const stubDir = await mkdtemp(join(tmpdir(), "crew-rollback-stubs-"));
  t.after(() => rm(stubDir, { recursive: true, force: true }));
  const eventsLog = join(stubDir, "events.log");
  const systemctlStub = join(stubDir, "systemctl");
  // Report crew-backup-drain.service (maintenance oneshot) ACTIVE to prove rollback
  // stops it AND still excludes it from restart; report crew-notifications.service inactive.
  await writeFile(systemctlStub, `#!/usr/bin/python3
import os, sys
log = ${JSON.stringify(eventsLog)}
args = sys.argv[1:]
with open(log, "a") as f:
    f.write("systemctl:" + " ".join(args) + "\\n")
if args and args[0] == "show":
    active = "active" if os.environ.get("FAIL_STOP") == "1" else "inactive"
    if "--property=LoadState" in args:
        print("LoadState=loaded")
        print(f"ActiveState={active}")
    else:
        print(f"ActiveState={active}")
        print("MainPID=0")
        print("TasksCurrent=0")
        print("ControlGroup=")
elif args and args[0] == "is-active":
    unit = args[-1]
    if unit == "crew-notifications.service":
        sys.exit(3)
    sys.exit(0)
`, { mode: 0o755 });
  const apparmorStub = join(stubDir, "apparmor_parser");
  await writeFile(apparmorStub, `#!/bin/sh
echo "apparmor:$*" >> ${JSON.stringify(eventsLog)}
if [ "$FAIL_APPARMOR" = "1" ]; then exit 1; fi
`, { mode: 0o755 });
  const dbUrl = String(db.pool.options.connectionString);
  const fenceFile = join(stubDir, "fence");
  const operatorMod = join(stubDir, "operator.mjs");
  await writeFile(operatorMod, `import pg from ${JSON.stringify(join(repoRoot, "node_modules/pg/lib/index.js"))};
import { InstallationRecovery } from ${JSON.stringify(join(repoRoot, "src/service/recovery.ts"))};
import { FileRecoveryFence } from ${JSON.stringify(join(repoRoot, "src/service/recovery-fence.ts"))};
const pool = new pg.Pool({ connectionString: ${JSON.stringify(dbUrl)} });
export const operator = {
  recovery: new InstallationRecovery(pool, new FileRecoveryFence(${JSON.stringify(fenceFile)})),
  hooks: { quiesce: async () => {}, snapshot: async () => [], reconcile: async () => {} },
  close: () => pool.end(),
};
`, { mode: 0o600 });

  const rollbackId = randomUUID();
  const execArgs = [rollbackPy, "execute", "--root", root, "--target-commit", compatiblePrior,
    "--rollback-id", rollbackId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"];

  // 5a. If a writer fails to stop, execute aborts BEFORE rewriting deployment.json, reports rollbackId/holdId, and keeps maintenance held!
  const failStop = spawnSync("/usr/bin/python3", execArgs, { env: { ...process.env, FAIL_STOP: "1" }, encoding: "utf8" });
  assert.equal(failStop.status, 1);
  const failStopJson = JSON.parse(failStop.stderr);
  assert.equal(failStopJson.rollbackId, rollbackId);
  assert.ok(failStopJson.maintenanceHoldId);
  assert.match(failStopJson.message, /did not stop before rollback cutover/);
  assert.equal(JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8")).applicationCommit, currentCommit);
  const maintenance = new InstallationMaintenance(db.pool);
  assert.equal((await maintenance.status()).phase, "held");

  // 5b. Retry directly from 'prepared' with FAIL_APPARMOR=1: proves idempotent maintenance-begin
  // on retry-from-prepared, cuts over to compatiblePrior, cleans orphan, and keeps hold on AppArmor failure!
  const failAppArmor = spawnSync("/usr/bin/python3", execArgs, { env: { ...process.env, FAIL_APPARMOR: "1" }, encoding: "utf8" });
  assert.equal(failAppArmor.status, 1);
  assert.equal(JSON.parse(failAppArmor.stderr).rollbackId, rollbackId);
  assert.equal(JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8")).applicationCommit, compatiblePrior);
  assert.equal((await maintenance.status()).phase, "held");

  // 5b2. Simulate crash right after publishing target deployment.json while phase is still 'cutover_started'
  // and a source orphan still sits on disk + host rebooted (FAIL_STOP=1 must block cutover until stopped!).
  const manifestPath = join(root, "var/lib/crew/rollback", rollbackId, "manifest.json");
  const midRecord = JSON.parse(await readFile(manifestPath, "utf8"));
  midRecord.phase = "cutover_started";
  await writeFile(manifestPath, JSON.stringify(midRecord, null, 2) + "\n", { mode: 0o600 });
  await writeFile(join(root, orphanRel), orphanBytes, { mode: 0o644 });
  await writeFile(join(root, "etc/crew/public/service-inventory.json"), targetInventoryBytes, { mode: 0o644 });
  const failRebootStop = spawnSync("/usr/bin/python3", execArgs, { env: { ...process.env, FAIL_STOP: "1" }, encoding: "utf8" });
  assert.equal(failRebootStop.status, 1, "Resuming cutover_started must re-verify writers are stopped before mutating disk");
  assert.ok((await stat(join(root, orphanRel))).isFile(), "Orphan must remain untouched when writer stop fails during cutover_started resume");

  // 5c. Retrying the SAME rollbackId finishes cutover_started (cleaning orphan via sourceManagedFiles!),
  // restarts ONLY previously active non-maintenance services + timers, and releases maintenance!
  const execResult = JSON.parse(execFileSync("/usr/bin/python3", execArgs, { encoding: "utf8" }));
  assert.equal(execResult.status, "rolled_back");
  assert.equal(execResult.servicesActivated, true);
  assert.deepEqual(execResult.removedOrphans, [orphanRel], "sourceManagedFiles must clean orphans even if deployment.json already published");
  await assert.rejects(stat(join(root, orphanRel)));
  assert.ok(execResult.restartedTimers.includes("crew-backup-upload.timer"));
  assert.ok(execResult.restartedServices.includes("crew-caddy.service"));
  assert.equal(execResult.restartedServices.includes("crew-backup-drain.service"), false, "Active maintenance oneshot must be stopped and NOT restarted");
  assert.equal(execResult.restartedServices.includes("crew-notifications.service"), false, "Previously inactive service must not be started");
  assert.equal((await maintenance.status()).phase, "open");
  const eventsText = await readFile(eventsLog, "utf8");
  assert.match(eventsText, /systemctl:stop .*user@2001\.service/);
  assert.match(eventsText, /systemctl:stop .*crew-caddy\.service/);
  assert.match(eventsText, /systemctl:stop .*crew-backup-drain\.service/);
  assert.match(eventsText, /systemctl:stop .*crew-backup-upload\.service/);
  assert.match(eventsText, /apparmor:-r /);
  assert.match(eventsText, /systemctl:daemon-reload/);
  assert.match(eventsText, /systemctl:start .*crew-backup-upload\.timer/);
  assert.match(eventsText, /systemctl:is-active --quiet /);

  // 5d. Simulate crash after maintenance-release committed while phase is 'services_activated' AND a new backup hold opened!
  // Retrying the original rollbackId must complete cleanly WITHOUT touching systemd or the newer backup hold.
  const backupHoldId = randomUUID();
  await maintenance.begin({ holdId: backupHoldId, purpose: "backup" });
  const postActRecord = JSON.parse(await readFile(manifestPath, "utf8"));
  postActRecord.phase = "services_activated";
  await writeFile(manifestPath, JSON.stringify(postActRecord, null, 2) + "\n", { mode: 0o600 });
  const eventsBeforeServicesActRetry = eventsText;
  const resumedPostRelease = JSON.parse(execFileSync("/usr/bin/python3", execArgs, { encoding: "utf8" }));
  assert.equal(resumedPostRelease.status, "rolled_back");
  assert.equal(await readFile(eventsLog, "utf8"), eventsBeforeServicesActRetry, "services_activated resume must not replay systemd commands");
  assert.equal((await maintenance.status()).holdId, backupHoldId, "Must not disturb a newer backup hold");
  await maintenance.release(backupHoldId);

  // 5e. Retrying execute after completion is an idempotent no-op (no extra systemctl start or maintenance-release)!
  const eventsBeforeReplay = eventsText;
  const replayed = JSON.parse(execFileSync("/usr/bin/python3", execArgs, { encoding: "utf8" }));
  assert.equal(replayed.status, "already_rolled_back");
  assert.equal(await readFile(eventsLog, "utf8"), eventsBeforeReplay, "Completed rollback retry must not restart services or touch systemd");

  // 5e0. Unowned `prepared` abort (e.g. preflight failed before host ownership/stop)
  // marks aborted WITHOUT running `systemctl start`!
  const unownedAbortId = randomUUID();
  const unownedOrphanRel = "etc/systemd/system/crew-drifted-orphan.service";
  await writeFile(join(root, unownedOrphanRel), Buffer.from("[Unit]\nDescription=Drifted\n"), { mode: 0o644 });
  const depForDrift = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  depForDrift.managedFiles[unownedOrphanRel] = "0".repeat(64);
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depForDrift, null, 2) + "\n", { mode: 0o644 });
  const failPreflight = spawnSync("/usr/bin/python3", [rollbackPy, "execute", "--root", root, "--target-commit", currentCommit,
    "--rollback-id", unownedAbortId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"], { encoding: "utf8" });
  assert.equal(failPreflight.status, 1);
  await assert.rejects(stat(join(root, "var/lib/crew/rollback/active")), "Preflight failure must not set rollback active marker");
  const eventsBeforeUnownedAbort = await readFile(eventsLog, "utf8");
  const unownedAbortOut = JSON.parse(execFileSync("/usr/bin/python3", [rollbackPy, "abort", "--root", root,
    "--rollback-id", unownedAbortId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"], { encoding: "utf8" }));
  assert.equal(unownedAbortOut.status, "aborted");
  assert.deepEqual(unownedAbortOut.restartedUnits, []);
  assert.equal(await readFile(eventsLog, "utf8"), eventsBeforeUnownedAbort, "Unowned prepared abort must not run systemctl start");
  await rm(join(root, unownedOrphanRel), { force: true });
  delete depForDrift.managedFiles[unownedOrphanRel];
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depForDrift, null, 2) + "\n", { mode: 0o644 });

  // restore.sh rejects invalid actions with exit 2 even when deployment manifest is absent.
  const badRestoreAction = spawnSync("/bin/bash", [join(repoRoot, "deploy/vm/restore.sh"), "invalid-action"], {
    env: { ...process.env, CREW_DEPLOYMENT_FILE: join(root, "nonexistent-deployment.json") },
    encoding: "utf8",
  });
  assert.equal(badRestoreAction.status, 2);
  assert.match(badRestoreAction.stderr, /Usage: restore\.sh/);

  // 5e1. Operator abort directly from `prepared` (after FAIL_STOP failure):
  // refuses when a foreign hold owns maintenance, then with its own hold clears
  // inhibit, restarts previously active source units, releases its hold, clears active, and marks aborted!
  const prepAbortId = randomUUID();
  const prepAbortExec = [rollbackPy, "execute", "--root", root, "--target-commit", currentCommit,
    "--rollback-id", prepAbortId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"];
  assert.equal(spawnSync("/usr/bin/python3", prepAbortExec, { env: { ...process.env, FAIL_STOP: "1" }, encoding: "utf8" }).status, 1);
  const prepManifestPath = join(root, "var/lib/crew/rollback", prepAbortId, "manifest.json");
  const prepRec = JSON.parse(await readFile(prepManifestPath, "utf8"));
  assert.equal(prepRec.phase, "prepared");
  await maintenance.release(prepRec.maintenanceHoldId);
  const foreignHold = randomUUID();
  await maintenance.begin({ holdId: foreignHold, purpose: "backup" });
  const abortForeignRefused = spawnSync("/usr/bin/python3", [rollbackPy, "abort", "--root", root,
    "--rollback-id", prepAbortId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"], { encoding: "utf8" });
  assert.equal(abortForeignRefused.status, 1, "Abort from prepared must refuse when another maintenance hold owns the installation");
  await maintenance.release(foreignHold);
  const prepAbortOut = JSON.parse(execFileSync("/usr/bin/python3", [rollbackPy, "abort", "--root", root,
    "--rollback-id", prepAbortId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"], { encoding: "utf8" }));
  assert.equal(prepAbortOut.status, "aborted");
  assert.ok(prepAbortOut.restartedUnits.includes("crew-caddy.service"), "Abort from prepared must restart previously active source services");
  assert.ok(prepAbortOut.restartedUnits.includes("crew-backup-upload.timer"), "Abort from prepared must restart previously active source timers");
  await assert.rejects(stat(join(root, "var/lib/crew/rollback/inhibit")), "Abort from prepared must clear inhibit");
  await assert.rejects(stat(join(root, "var/lib/crew/rollback/active")), "Abort from prepared must clear active");
  assert.equal((await maintenance.status()).phase, "open");

  // 5e2. Abort recovery after abort_restarted crash with a newer backup hold active
  // completes cleanly without disturbing the newer backup hold and clears the rollback active marker!
  const abortRollbackId = randomUUID();
  const abortArgs = [rollbackPy, "execute", "--root", root, "--target-commit", currentCommit,
    "--rollback-id", abortRollbackId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"];
  const abortFailStop = spawnSync("/usr/bin/python3", abortArgs, { env: { ...process.env, FAIL_STOP: "1" }, encoding: "utf8" });
  assert.equal(abortFailStop.status, 1);
  const abortManifestPath = join(root, "var/lib/crew/rollback", abortRollbackId, "manifest.json");
  const abortRec = JSON.parse(await readFile(abortManifestPath, "utf8"));
  await maintenance.release(abortRec.maintenanceHoldId);
  const concurrentBackupHold = randomUUID();
  await maintenance.begin({ holdId: concurrentBackupHold, purpose: "backup" });
  abortRec.phase = "abort_restarted";
  await writeFile(abortManifestPath, JSON.stringify(abortRec, null, 2) + "\n", { mode: 0o600 });
  await rm(join(root, "var/lib/crew/rollback/inhibit"), { force: true });
  const abortOut = JSON.parse(execFileSync("/usr/bin/python3", [rollbackPy, "abort", "--root", root,
    "--rollback-id", abortRollbackId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override"], { encoding: "utf8" }));
  assert.equal(abortOut.status, "aborted");
  assert.equal((await maintenance.status()).holdId, concurrentBackupHold, "Resuming abort_restarted must not disturb a newer backup hold");
  await assert.rejects(stat(join(root, "var/lib/crew/rollback/active")), "Abort must clear the rollback active marker");
  await maintenance.release(concurrentBackupHold);

  // 5e3. Explicit --units containing an active source-only managed orphan unit that is
  // retired during cutover MUST NOT be included in restartedServices!
  const orphanUnitRollbackId = randomUUID();
  const retiredOrphanRel = "etc/systemd/system/crew-retired-extra.service";
  const retiredOrphanBytes = Buffer.from("[Unit]\nDescription=Retired source-only extra unit\n");
  await writeFile(join(root, retiredOrphanRel), retiredOrphanBytes, { mode: 0o644 });
  const depForOrphanExtra = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  depForOrphanExtra.managedFiles[retiredOrphanRel] = createHash("sha256").update(retiredOrphanBytes).digest("hex");
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depForOrphanExtra, null, 2) + "\n", { mode: 0o644 });
  const sourceInvUnits = JSON.parse(await readFile(join(root, "etc/crew/public/service-inventory.json"), "utf8"));
  const reqUnits = ["crew-caddy.service", ...sourceInvUnits.services.map((s: { unit: string }) => s.unit), sourceInvUnits.execution.systemUnit, "crew-retired-extra.service"];
  const orphanExecOut = JSON.parse(execFileSync("/usr/bin/python3", [
    rollbackPy, "execute", "--root", root, "--target-commit", compatiblePrior,
    "--rollback-id", orphanUnitRollbackId, "--operator-module", operatorMod,
    "--systemctl", systemctlStub, "--apparmor-parser", apparmorStub, "--test-root-override",
    "--units", [...new Set(reqUnits)].join(","),
  ], { encoding: "utf8" }));
  assert.equal(orphanExecOut.status, "rolled_back");
  assert.equal(orphanExecOut.restartedServices.includes("crew-retired-extra.service"), false,
    "Retired source-only managed unit passed via --units must NOT be restarted after cutover");
  await assert.rejects(stat(join(root, retiredOrphanRel)));

  // 5f. Replaying a completed A->B rollbackId after restaging A MUST be refused (strict phase-to-commit binding)!
  const depNow = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  const restagedA = { ...depNow, applicationCommit: currentCommit, release: `/opt/crew/releases/${currentCommit}`, runtime: `/opt/crew/runtime/${currentCommit}/bin` };
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(restagedA, null, 2) + "\n", { mode: 0o644 });
  assert.equal(spawnSync("/usr/bin/python3", execArgs, { encoding: "utf8" }).status, 1, "Completed rollback ID must be refused when deployment no longer matches toCommit");
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depNow, null, 2) + "\n", { mode: 0o644 });

  // Private credential untouched and absent from manifest/deployment.
  const secretAfter = await stat(secretPath);
  assert.equal(await readFile(secretPath, "utf8"), secretValue);
  assert.equal(secretAfter.mtimeMs, secretBefore.mtimeMs);
  assert.ok(!(await readFile(execResult.manifest, "utf8")).includes(secretValue));

  // 6. check-host.sh runs isolated (-I) against a poisoned CWD, validates manifest & Caddyfile digest/render, and rejects tampering.
  const poisonedCwd = await mkdtemp(join(tmpdir(), "crew-check-cwd-"));
  t.after(() => rm(poisonedCwd, { recursive: true, force: true }));
  await writeFile(join(poisonedCwd, "grp.py"), 'raise SystemExit("planted_cwd_import")\n', { mode: 0o644 });
  const check = spawnSync("/bin/bash", [checkHostSh, "--staged"], { cwd: poisonedCwd, env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" });
  assert.equal(check.status, 0, `check-host.sh must ignore planted cwd grp.py via python3 -I: ${check.stderr}`);
  const checkResult = JSON.parse(check.stdout);
  assert.equal(checkResult.checks.deployment_manifest.ok, true);
  assert.equal(checkResult.checks.caddy_config_allowlist_and_sse.ok, true);
  assert.equal(checkResult.checks.pinned_gh_binary.ok, true);
  assert.equal(spawnSync("/bin/bash", [checkHostSh, "--lve"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).status, 2);
  // --live MUST refuse a non-/ CREW_CHECK_ROOT so staged files can never mix with the running host.
  const liveWithStagedRoot = spawnSync("/bin/bash", [checkHostSh, "--live"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" });
  assert.equal(liveWithStagedRoot.status, 2);
  assert.match(liveWithStagedRoot.stderr, /--live requires root/);

  // Group-writable Caddyfile (0o664) MUST fail caddy_config_allowlist_and_sse even when bytes match!
  const stagedCaddy = join(root, "etc/crew/public/Caddyfile");
  await chmod(stagedCaddy, 0o664);
  const groupWriteCaddy = JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout);
  assert.equal(groupWriteCaddy.checks.caddy_config_allowlist_and_sse.ok, false);
  assert.equal(groupWriteCaddy.checks.caddy_config_allowlist_and_sse.detail.permissionsMatched, false);
  await chmod(stagedCaddy, 0o644);

  // Stripping execute bits OR setting setuid bit (0o4555) on /usr/bin/gh MUST fail pinned_gh_binary!
  const stagedGh = join(root, "usr/bin/gh");
  await chmod(stagedGh, 0o644);
  assert.equal(JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout).checks.pinned_gh_binary.ok, false);
  await chmod(stagedGh, 0o4555);
  assert.equal(JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout).checks.pinned_gh_binary.ok, false);
  await chmod(stagedGh, 0o555);

  // Removing a runtime binary or mutating package-lock.json MUST fail deployment_manifest in check-host.sh --staged!
  const targetLock = join(root, "opt/crew/releases", compatiblePrior, "package-lock.json");
  const origLock = await readFile(targetLock);
  await writeFile(targetLock, '{"tampered":true}\n', { mode: 0o644 });
  assert.equal(JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout).checks.deployment_manifest.ok, false);
  await writeFile(targetLock, origLock, { mode: 0o644 });

  // Manifest missing lockfileSha256 or tools MUST fail deployment_manifest!
  const depMissingTools = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  delete depMissingTools.tools;
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depMissingTools, null, 2) + "\n", { mode: 0o644 });
  assert.equal(JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout).checks.deployment_manifest.ok, false);
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depNow, null, 2) + "\n", { mode: 0o644 });

  // Manifest missing Caddyfile digest entry MUST fail caddy_config_allowlist_and_sse!
  const depMissingCaddy = JSON.parse(await readFile(join(root, "var/lib/crew/deployment.json"), "utf8"));
  delete depMissingCaddy.managedFiles["etc/crew/public/Caddyfile"];
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depMissingCaddy, null, 2) + "\n", { mode: 0o644 });
  const missingCaddyDigest = JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout);
  assert.equal(missingCaddyDigest.checks.caddy_config_allowlist_and_sse.ok, false);

  // Comment-only Caddyfile must fail check-host on rendered comparison even when its digest is recorded in deployment.json.
  const commentOnlyCaddy = "# admin off handle /v1/* reverse_proxy 127.0.0.1:8080 flush_interval -1 respond 404\ncrew.example.com {\n  reverse_proxy 127.0.0.1:8080\n}\n";
  await writeFile(join(root, "etc/crew/public/Caddyfile"), commentOnlyCaddy, { mode: 0o644 });
  const depCommentCaddy = JSON.parse(JSON.stringify(depNow));
  depCommentCaddy.managedFiles["etc/crew/public/Caddyfile"] = createHash("sha256").update(commentOnlyCaddy).digest("hex");
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(depCommentCaddy, null, 2) + "\n", { mode: 0o644 });
  const badCaddy = JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout);
  assert.equal(badCaddy.checks.caddy_config_allowlist_and_sse.ok, false);
  assert.equal(badCaddy.checks.caddy_config_allowlist_and_sse.detail.digestMatched, true);
  assert.equal(badCaddy.checks.caddy_config_allowlist_and_sse.detail.renderedMatched, false);

  // Empty JSON deployment manifest must fail both deployment_manifest AND pinned_gh_binary.
  await writeFile(join(root, "var/lib/crew/deployment.json"), "{}\n", { mode: 0o644 });
  const emptyManifest = JSON.parse(spawnSync("/bin/bash", [checkHostSh, "--staged"], { env: { ...process.env, CREW_CHECK_ROOT: root }, encoding: "utf8" }).stdout);
  assert.equal(emptyManifest.checks.deployment_manifest.ok, false);
  assert.equal(emptyManifest.checks.pinned_gh_binary.ok, false);
});
