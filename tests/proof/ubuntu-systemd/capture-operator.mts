/** Real SQL/fence guard qualification. Live backend drain remains a separate
 * journey; these cases must refuse before any SQL or host lifecycle change. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { Pool, Client } from "pg";
import { z } from "zod";
import { MemberStore } from "../../../src/service/store.ts";
import { InstallationRecovery, readRecoveryManifest } from "../../../src/service/recovery.ts";
import { InstallationMaintenance } from "../../../src/service/installation-maintenance.ts";
import { FileRecoveryFence } from "../../../src/service/recovery-fence.ts";
import { openReferenceCapture, assertReferenceDatabaseClientsClosed } from "../../../src/service/reference-capture.ts";

const base = "/opt/crew-owned-proof", root = "/var/lib/crew/backup-capture";
const source = z.object({ installationId: z.uuid(), postgres: z.object({ socketDirectory: z.string(), port: z.int(),
  binaryDirectory: z.string(), systemIdentifier: z.string(), application: z.string(), persistence: z.string(), visibility: z.string() }),
  limits: z.object({ applicationBytes: z.int(), temporalBytes: z.int(), nativeBytes: z.int(), configurationBytes: z.int(), stateBytes: z.int(), stateFiles: z.int() }) })
  .parse(JSON.parse(await readFile(base + "/capture-request.json", "utf8")));
const admin = new Pool({ host: "/run/postgresql", user: "root", database: "postgres" });
try { await admin.query("CREATE DATABASE crew_operator_guards OWNER root"); } finally { await admin.end(); }
const pool = new Pool({ host: "/run/postgresql", user: "root", database: "crew_operator_guards", application_name: `crew-reference-capture:${process.pid}` });
const fenceDirectory = "/var/lib/crew/owned-operator-fence", fence = new FileRecoveryFence(fenceDirectory);
try {
  await new MemberStore(pool).migrate();
  await pool.query("UPDATE birbcrew_ts.recovery_control SET installation_id=$1", [source.installationId]);
  const core = new InstallationRecovery(pool, fence); await core.initializeFence();
  const manifest = await readRecoveryManifest(root + "/owned/generation");
  const pins = { applicationCommit: manifest.applicationCommit, lockfileSha256: manifest.lockfileSha256,
    temporal: manifest.temporal, logicalNativeRoot: manifest.logicalNativeRoot };
  const configurationFile = base + "/operator-configuration.json";
  await writeFile(configurationFile, JSON.stringify({ version: 1, installationId: source.installationId,
    codingConfiguration: "/etc/crew/coding.json", workspacePlan: "/etc/crew/public/workspace-filesystem.json",
    uploadConfiguration: base + "/artifact-upload.json", imageReference: "owned-ubuntu-24.04",
    postgres: { ...source.postgres, application: "crew_operator_guards" },
    temporal: { address: "127.0.0.1:7233" },
    stateRoots: [{ id: "sdk", path: "/var/lib/crew/worker/jobs", account: "crew-worker" }], additionalConsumers: [],
    publicRoots: ["/etc/crew/public"], publicFiles: [], limits: source.limits, reserveBytes: 64 * 1024 ** 2,
    encryption: { recipient: base + "/recipient", signingKey: base + "/signing.pem", verificationKey: base + "/verification.pem" } }), { mode: 0o600 });
  // Keep all prior artifact evidence, outside the actual operator's catalog.
  await rename(root + "/runs", root + "/owned-artifact-fixture-runs"); await mkdir(root + "/runs", { mode: 0o700 });
  const service = await openReferenceCapture({ pool, fence, pins, configurationFile });
  const connection = { host: "/run/postgresql", user: "root", database: "crew_operator_guards" };
  const check = (controller = false) => assertReferenceDatabaseClientsClosed({ pool, application: connection.database,
    databases: [connection.database, source.postgres.persistence, source.postgres.visibility],
    applicationName: `crew-reference-capture:${process.pid}`, controller });
  await check();
  for (const applicationName of ["unregistered-writer", "birbcrew-recovery-controller"]) {
    const client = new Client({ ...connection, application_name: applicationName }); await client.connect();
    try {
      await assert.rejects(check()); await assert.rejects(check(true));
      if (applicationName === "birbcrew-recovery-controller") {
        await client.query("SELECT pg_advisory_lock(hashtextextended('birbcrew.recovery.controller',0))");
        await assert.rejects(check()); await check(true);
      }
    } finally { await client.end(); }
    await check();
  }
  const before = await core.status(), authority = await fence.verifyOwner(before.control.installation, before.control.instance);
  for (const invoke of [
    () => service.operator.recovery.freeze(randomUUID()),
    () => service.operator.recovery.capture(root + "/unprepared", pins, service.operator.hooks),
    () => service.operator.recovery.resume(service.operator.hooks, manifest),
    () => service.operator.recovery.holdForRestore(randomUUID(), service.operator.hooks),
    () => service.operator.recovery.acceptRestore(root + "/owned/generation", pins, randomUUID()),
  ]) {
    await assert.rejects(invoke()); assert.deepEqual(await core.status(), before);
    assert.deepEqual(await fence.verifyOwner(before.control.installation, before.control.instance), authority);
  }
  const maintenance = new InstallationMaintenance(pool), holdId = randomUUID();
  await maintenance.begin({ holdId, purpose: "backup" });
  const held = await maintenance.status();
  await assert.rejects(service.run("recover")); assert.deepEqual(await maintenance.status(), held);
  assert.deepEqual(await core.status(), before);
  const status = await service.status(); assert.equal(status.phase, "active"); assert.equal(status.maintenance, "held");
  assert.equal(status.unfinished, 0); assert.equal(status.missed, true);
  await maintenance.release(holdId);
  await writeFile(base + "/operator-guard-evidence.json", JSON.stringify({ actualSqlAndFence: true,
    directFreezeCaptureResumeRefusedBeforeMutation: true, sourceOperatorCannotAcceptRestore: true,
    foreignHoldPreserved: true, statusReportsHeldAndMissed: true, unknownDatabaseClientRefused: true,
    controllerRequiresItsActualKernelDatabaseLock: true, liveSourceCoordinator: "not_exercised" }), { mode: 0o600 });
} finally { await pool.end(); }
