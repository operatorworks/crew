import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import type { TestContext } from "node:test";
import { InstallationRecovery, readRecoveryManifest, type RecoveryHooks, type RecoveryPins } from "../../src/service/recovery.ts";
import { FileRecoveryFence } from "../../src/service/recovery-fence.ts";
import { restoredAuthorityImport } from "../../src/service/job-authority-import-contract.ts";
import { acceptedRestoreHistory } from "../../src/service/recovery-acceptance-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

/** Actual Core capture/transfer/SQL acceptance with controlled artifact contents.
 * This does not claim a PostgreSQL restore, physical source fencing, or actual
 * Root journal installation. Those boundaries have separate machine proofs. */
export async function controlledRestore(t: TestContext, pool: Pool, existingFence?: FileRecoveryFence) {
  const directory = await mkdtemp(join(tmpdir(), "crew-acceptance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fence = existingFence ?? new FileRecoveryFence(join(directory, "fence")), recovery = new InstallationRecovery(pool, fence);
  const bundle = join(directory, "bundle"); await mkdir(bundle);
  const pins: RecoveryPins = { applicationCommit: "a".repeat(40), lockfileSha256: "b".repeat(64),
    temporal: { mode: "development-fixture", serverVersion: "fixture", persistenceFormat: "controlled" }, logicalNativeRoot: "/var/lib/crew/native" };
  const hooks: RecoveryHooks = { quiesce: async () => {}, reconcile: async () => {}, snapshot: async destination => {
    const artifacts = [];
    for (const kind of ["application-postgres", "temporal-persistence", "native-volumes", "configuration"] as const) {
      const file = `${kind}.fixture`; await writeFile(join(destination, file), `Controlled artifact: ${kind}`); artifacts.push({ kind, file });
    }
    return artifacts;
  } };
  await recovery.initializeFence();
  await recovery.capture(bundle, pins, hooks);
  const manifest = await readRecoveryManifest(bundle), target = randomUUID();
  async function accept() { return recovery.acceptRestore(bundle, pins, target); }
  async function historyBinding() {
    const accepted = await recovery.acceptedRestore();
    if (!accepted) throw new Error("Accept the fixture transfer before constructing its import");
    const transfer = accepted.record.transfer;
    const imported = restoredAuthorityImport.parse({ version: 1, installationId: transfer.installationId, generation: transfer.generation,
      manifestSha256: transfer.manifestSha256, epoch: transfer.epoch,
      sourceBroker: { installationId: transfer.installationId, instanceId: transfer.artifactSourceInstance, policyDigest: "c".repeat(64) },
      targetBroker: { installationId: transfer.installationId, instanceId: transfer.targetInstance, policyDigest: "d".repeat(64) },
      sourceRuntimePolicyDigest: "e".repeat(64), targetRuntimePolicyDigest: "f".repeat(64),
      floors: (await pool.query("SELECT birbcrew_ts.recovery_sql_authority_floors() AS floors")).rows[0].floors });
    const binding = acceptedRestoreHistory.parse({ imported, importDigest: canonicalDigest(imported),
      selector: { restoreOperationId: randomUUID(), brokerRootId: "broker", runtimeRootId: "runtime" } });
    const jobs = imported.floors.map(floor => ({ ...floor, phase: "quiesced" }));
    const observations = { selector: binding.selector,
      broker: { version: 2, ...imported.targetBroker, revision: 1, jobs, attempts: [], retiring: [], restoredFrom: imported },
      runtime: { version: 4, installationId: imported.installationId, policyDigest: imported.targetRuntimePolicyDigest,
        jobs, attempts: [], linkedOperations: [], network: null, restoredFrom: imported } };
    return { key: accepted.key, binding, observations };
  }
  return { recovery, fence, bundle, pins, hooks, manifest, target, accept, historyBinding };
}
