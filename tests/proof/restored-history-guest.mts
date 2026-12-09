import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { chmod, chown, link, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, utimes, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerIntent, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { brokerPrivateRegistry } from "../../src/service/job-broker-history-contract.ts";
import { runtimeRegistry, runtimeWorkspaceAttempt } from "../../src/service/job-runtime-contract.ts";
import { restoredAuthorityImport } from "../../src/service/job-authority-import-contract.ts";
import { RestoredJobHistory } from "../../src/service/job-restored-history.ts";
import { recoveryManifest } from "../../src/service/recovery.ts";
import { syntheticBrokerHistory } from "../service/job-broker-history-fixture.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const integer = (value: bigint) => { const number = Number(value); assert.equal(BigInt(number), value); return number; };
async function bytes(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOATIME | constants.O_NOFOLLOW);
  try { return await file.readFile(); } finally { await file.close(); }
}
/** Actual Root filesystem, original service UID and production read-only reader.
 * The coordinator records/receipts are controlled fixture metadata; this does
 * not authenticate a new backup, restore SQL, fence a source or activate a host. */
export async function qualifyRestoredHistory(node: string) {
  assert.equal(process.getuid?.(), 0);
  const parents: string[] = [], operationId = randomUUID(), base = `/var/lib/crew/restore/${operationId}`;
  for (const path of ["/var/lib/crew", "/var/lib/crew/restore"]) {
    try { await lstat(path); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; await mkdir(path, { mode: 0o700 }); parents.push(path); }
  }
  await mkdir(base, { mode: 0o700 });
  try {
    for (const path of ["raw", "state", "history", "history/broker", "history/runtime", "history/sdk"]) await mkdir(`${base}/${path}`, { mode: 0o700 });
    const { receipt } = syntheticBrokerHistory(), target = brokerTarget.strip().parse(receipt.attempt);
    const runtimeAttemptId = randomUUID();
    const runtime = runtimeWorkspaceAttempt.parse({ jobId: randomUUID(), generation: 1, operationId: randomUUID(), attemptId: runtimeAttemptId,
      inputDigest: "a".repeat(64), toolKind: "command", containerName: `crew-attempt-${runtimeAttemptId}`,
      phase: { kind: "running", containerId: "b".repeat(64), deadline: new Date(Date.now() + 60000).toISOString() } });
    const runtimePolicy = "c".repeat(64), jobs = [{ jobId: target.jobId, generation: target.generation, adoptionId: randomUUID(), phase: "quiesced" }];
    const broker = brokerPrivateRegistry.parse({ ...receipt.identity, version: 2, revision: 0, jobs, attempts: [], retiring: [] });
    const runtimeJob = { jobId: runtime.jobId, generation: 2, adoptionId: randomUUID(), phase: "quiesced" };
    const registry = runtimeRegistry.parse({ version: 2, installationId: receipt.identity.installationId, policyDigest: runtimePolicy,
      jobs: [runtimeJob], attempts: [runtime], linkedOperations: [], network: null });
    const json = async (name: string, value: unknown, mode = 0o600) => {
      const path = base + "/" + name; await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, JSON.stringify(value), { mode }); await chmod(path, mode); await utimes(path, 1700000000, 1700000000);
    };
    await json("history/broker/broker-instance.json", receipt.identity); await json("history/broker/broker.json", broker);
    const alias = { version: 1, identity: receipt.identity, original: target, archiveDigest: canonicalDigest(receipt),
      member: { kind: "original", intentDigest: canonicalDigest(brokerIntent.strip().parse(receipt.attempt)) } };
    for (const [namespace, id, value] of [["operations", target.operationId, alias], ["physical", target.attemptId, alias], ["receipts", target.operationId, receipt]] as const)
      await json(`history/broker/history/${namespace}/${id.slice(0, 2)}/${id}.json`, value, 0o400);
    await json("history/runtime/runtime.json", registry);
    await json(`history/runtime/.runtime-${randomUUID()}`, { uncommitted: "must remain untouched" });
    for (const name of await readdir(base + "/history/runtime")) await chown(base + "/history/runtime/" + name, 2001, 2001);
    await chown(base + "/history/runtime", 2001, 2001);
    await json("history/sdk/original.json", { sdk: "unrelated hardlinks are valid capture data" });
    await link(base + "/history/sdk/original.json", base + "/history/sdk/retained.json");
    const manifest = recoveryManifest.parse({ format: "birbcrew-recovery-v1", generation: randomUUID(), installation: receipt.identity.installationId,
      sourceInstance: receipt.identity.instanceId, createdAt: new Date().toISOString(), applicationCommit: "1".repeat(40), lockfileSha256: "2".repeat(64),
      schemaVersions: [1], temporal: { serverVersion: "fixture", persistenceFormat: "fixture", mode: "development-fixture" }, logicalNativeRoot: "/var/lib/crew/native",
      artifacts: ["application-postgres", "temporal-persistence", "native-volumes", "configuration"].map((kind, index) => ({ kind, file: `fixture-${index}`, bytes: 0, sha256: sha(new Uint8Array()) })),
      inventory: {}, pendingPolicy: "hold-until-reconciled" });
    await json("raw/manifest.json", manifest);
    const manifestSha256 = sha(await bytes(base + "/raw/manifest.json"));
    const restoration = restoredAuthorityImport.parse({ version: 1, installationId: manifest.installation, generation: manifest.generation, manifestSha256, epoch: 2,
      sourceBroker: receipt.identity, targetBroker: { ...receipt.identity, instanceId: randomUUID(), policyDigest: "d".repeat(64) },
      sourceRuntimePolicyDigest: runtimePolicy, targetRuntimePolicyDigest: "e".repeat(64),
      floors: [...jobs, runtimeJob].map(({ jobId, generation, adoptionId }) => ({ jobId, generation, adoptionId })) });
    const roots = [{ id: "broker", path: "/var/lib/crew/broker", uid: 0, gid: 0 },
      { id: "runtime", path: "/var/lib/crew/runtime-state", uid: 2001, gid: 2001 }, { id: "sdk", path: "/var/lib/crew/fixture-sdk", uid: 0, gid: 0 }]
      .map(root => ({ ...root, archive: "state/" + root.id }));
    const entries: unknown[] = [], seen = new Map<string, string>();
    const snapshot = async () => {
      const records: unknown[] = [];
      const walk = async (name: string) => {
        const path = base + "/history/" + name, info = await lstat(path, { bigint: true });
        records.push({ name, device: String(info.dev), inode: String(info.ino), mode: String(info.mode), uid: String(info.uid), gid: String(info.gid),
          ctime: String(info.ctimeNs), mtime: String(info.mtimeNs), ...(info.isFile() ? { sha256: sha(await bytes(path)) } : {}) });
        if (info.isDirectory()) for (const child of (await readdir(path)).sort()) await walk(name + "/" + child);
      };
      for (const root of roots) await walk(root.id);
      return records;
    };
    const walk = async (name: string) => {
      const path = base + "/history/" + name, info = await lstat(path, { bigint: true }), member = "state/" + name;
      const common = { path: member, uid: integer(info.uid), gid: integer(info.gid), mode: integer(info.mode & 0o7777n), mtimeNs: String(info.mtimeNs) };
      if (info.isDirectory()) {
        entries.push({ ...common, kind: "directory" });
        for (const child of (await readdir(path)).sort()) await walk(name + "/" + child);
      } else {
        const key = `${info.dev}:${info.ino}`, original = seen.get(key);
        entries.push(original ? { ...common, kind: "hardlink", target: original } : { ...common, kind: "file", bytes: integer(info.size), sha256: sha(await bytes(path)) });
        seen.set(key, original ?? member);
      }
    };
    for (const root of roots) await walk(root.id);
    const published = Object.fromEntries(await Promise.all(roots.map(async root => {
      const info = await lstat(`${base}/history/${root.id}`, { bigint: true });
      return [root.id, { destination: `${base}/history/${root.id}`, device: integer(info.dev), inode: integer(info.ino), uid: root.uid, gid: root.gid, baseline: null }];
    })));
    await json("request.json", { version: 1, operationId, manifestSha256, historyRoots: roots.map(root => root.id) });
    await json("state/state.json", { version: 1, manifestSha256, roots, entries });
    await json("state-publication.json", published);
    await json("prepared.json", { version: 1, operationId, installationId: manifest.installation, generation: manifest.generation,
      manifestSha256, rawDirectory: base + "/raw", state: published });
    const history = new RestoredJobHistory({ currentBroker: restoration.targetBroker, restoration,
      selector: { restoreOperationId: operationId, brokerRootId: "broker", runtimeRootId: "runtime" } });
    const runtimeTarget = { backend: "runtime", input: { version: "legacy_runtime", ownerId: "fixture-owner", jobId: runtime.jobId, generation: runtime.generation,
      operationId: runtime.operationId, attemptId: runtime.attemptId, inputDigest: runtime.inputDigest } };
    const before = await snapshot();
    const original = await history.operation({ backend: "broker", input: target });
    assert.equal(original.kind, "restored"); if (original.kind !== "restored") assert.fail();
    assert.deepEqual(original.observation, { backend: "broker", attempt: receipt.attempt });
    const { sourceOperationTarget } = await import("../../src/service/job-operation-observation-contract.ts");
    const selected = sourceOperationTarget.parse(runtimeTarget), observed = await history.operation(selected);
    assert.equal(observed.kind, "restored"); if (observed.kind !== "restored") assert.fail();
    assert.deepEqual(observed.observation, { backend: "runtime", attempt: runtime });
    assert.equal(observed.source.sourceRuntimePolicyDigest, runtimePolicy);
    assert.notEqual(observed.source.sourceRuntimePolicyDigest, restoration.targetRuntimePolicyDigest);
    const descriptors = (await readdir("/proc/self/fd")).length;
    await Promise.all(Array.from({ length: 3 }, () => history.operation(selected)));
    assert.equal((await readdir("/proc/self/fd")).length, descriptors);
    assert.deepEqual(await snapshot(), before, "Reads preserve all source bytes, inodes, metadata and temporary files");
    execFileSync(node, ["--input-type=module", "-e", `import {readFileSync} from 'node:fs'; process.setgroups([]); process.setgid(2001); process.setuid(2001); try {readFileSync(process.argv[1]);process.exit(2)} catch(e) {if(e.code!=='EACCES')process.exit(3)}`, base + "/history/runtime/runtime.json"], { env: {} });
    await assert.rejects(history.operation(sourceOperationTarget.parse({ ...runtimeTarget, input: { ...runtimeTarget.input, generation: 2 } })));
    await assert.rejects(history.operation({ backend: "broker", input: { ...target, operationId: randomUUID() } }));
    await assert.rejects(history.operation({ backend: "broker", input: { ...target, operationId: randomUUID(), attemptId: randomUUID() } }));
    const runtimeFile = base + "/history/runtime/runtime.json", raw = await bytes(runtimeFile);
    const reordered = Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(registry).reverse())));
    assert.equal(reordered.length, raw.length); assert.notDeepEqual(reordered, raw);
    await writeFile(runtimeFile, reordered); await utimes(runtimeFile, 1700000000, 1700000000);
    await assert.rejects(history.operation(selected), "Semantically identical JSON with the original size and timestamp still needs the captured byte hash");
    await writeFile(runtimeFile, raw); await utimes(runtimeFile, 1700000000, 1700000000);
    assert.equal((await history.operation(selected)).kind, "restored");
    await link(runtimeFile, base + "/owned-runtime-alias"); await assert.rejects(history.operation(selected)); await rm(base + "/owned-runtime-alias");
    assert.equal((await history.operation(selected)).kind, "restored");
    await rename(base + "/history/broker", base + "/retained-broker");
    execFileSync("/bin/cp", ["-a", base + "/retained-broker", base + "/history/broker"]);
    await assert.rejects(history.operation({ backend: "broker", input: target }), "An exact metadata/content copy cannot substitute for the prepared directory inode");
    await rm(base + "/history/broker", { recursive: true }); await rename(base + "/retained-broker", base + "/history/broker");
    const marker = base + "/raw/manifest.json", manifestRaw = await bytes(marker); await writeFile(marker, Buffer.concat([manifestRaw, Buffer.from("\n")]));
    await assert.rejects(history.operation(selected));
    assert.deepEqual(await history.operation(sourceOperationTarget.parse({ ...runtimeTarget, input: { ...runtimeTarget.input, generation: 3 } })), { kind: "current" });
    await writeFile(marker, manifestRaw);
    return { actualRootProtectedFiles: true, originalRuntimeUidDeniedAncestorAccess: true, originalTargetsAndSourcePolicyPreserved: true,
      sourceBytesInodesMetadataAndTemporariesUnchanged: true, unrelatedSdkHardlinksAccepted: true, sourceMissingNeverUsesCurrent: true,
      wrongGenerationCorruptionHardlinksDirectorySwapAndManifestRefused: true, aboveFloorRoutingIndependentOfSource: true,
      boundedConcurrentReadDescriptorsClosed: true, coordinatorAndPhysicalEvidence: "controlled_metadata_no_activation" };
  } finally {
    await rm(base, { recursive: true, force: true });
    for (const parent of parents.reverse()) await rmdir(parent);
  }
}
