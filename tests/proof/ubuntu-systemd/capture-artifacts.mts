/** Real host actor, age and uploader-lock boundary. Upload receipts are owned
 * fixture inputs here; real remote readback is qualified by backup-upload.test. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, chown, cp, lstat, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { withReferenceCaptureLock } from "../../../src/service/reference-capture-host.ts";
import { backupPayload, backupUploadReceipt } from "../../../src/service/backup-contract.ts";

const base = "/opt/crew-owned-proof", root = "/var/lib/crew/backup-capture", runs = join(root, "runs");
const deployment = z.object({ installationId: z.uuid(), runtime: z.string() })
  .parse(JSON.parse(await readFile("/var/lib/crew/deployment.json", "utf8")));
const original = join(root, "owned/generation"), manifest = z.object({ generation: z.uuid(), sourceInstance: z.uuid(), createdAt: z.string() })
  .parse(JSON.parse(await readFile(join(original, "manifest.json"), "utf8")));
const configurationFile = join(base, "artifact-configuration.json"), uploadFile = join(base, "artifact-upload.json");
const keys = { recipient: join(base, "recipient"), signingKey: join(base, "signing.pem"), verificationKey: join(base, "verification.pem") };
const execute = (program: string, arguments_: string[]) => execFileSync(program, arguments_, { encoding: "utf8", timeout: 30000 });
// The decryption identity stays only in this disposable fixture.
execute(join(deployment.runtime, "age-keygen"), ["-o", join(base, "identity")]);
await writeFile(keys.recipient, execute(join(deployment.runtime, "age-keygen"), ["-y", join(base, "identity")]), { mode: 0o644 });
execute("/usr/bin/openssl", ["genpkey", "-algorithm", "ED25519", "-out", keys.signingKey]);
await chmod(keys.signingKey, 0o600);
await writeFile(keys.verificationKey, execute("/usr/bin/openssl", ["pkey", "-in", keys.signingKey, "-pubout"]), { mode: 0o644 });
const outbox = "/var/lib/crew/backup-outbox", receipts = "/var/lib/crew/backup/receipts";
await mkdir(receipts, { mode: 0o700 }); await chown(receipts, 2006, 2006);
await writeFile(uploadFile, JSON.stringify({ installationId: deployment.installationId, outbox, receipts,
  verificationKeyFile: keys.verificationKey }), { mode: 0o600 });
await writeFile(configurationFile, JSON.stringify({ version: 1, installationId: deployment.installationId,
  uploadConfiguration: uploadFile, encryption: keys, stateRoots: [], publicRoots: [], publicFiles: [] }), { mode: 0o600 });
await mkdir(runs, { mode: 0o700 });
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const exists = async (path: string) => lstat(path).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
type Packed = { runFile: string; runDirectory: string; raw: string; destination: string; payload: z.infer<typeof backupPayload>; receipt: string };
const packed: Packed[] = [];
await withReferenceCaptureLock(async host => {
  await host.preflight(configurationFile);
  const bindSource = join(base, "owned-outbox-bind");
  await mkdir(bindSource, { mode: 0o750 }); await chown(bindSource, 0, 2006);
  execute("/usr/bin/mount", ["--bind", bindSource, outbox]);
  try {
    assert.equal((await lstat(root)).dev, (await lstat(outbox)).dev);
    await assert.rejects(host.preflight(configurationFile));
    assert.deepEqual(await readdir(bindSource), []);
  } finally { execute("/usr/bin/umount", [outbox]); }
  for (let index = 0; index < 5; index++) {
    const id = randomUUID(), holdId = randomUUID(), directory = join(runs, id), raw = join(directory, "raw", randomUUID(), "generation");
    await mkdir(raw, { recursive: true, mode: 0o700 }); await cp(original, raw, { recursive: true });
    const runFile = join(directory, "request.json");
    await writeFile(runFile, JSON.stringify({ version: 1, id, holdId, generation: manifest.generation,
      installationId: deployment.installationId, sourceInstance: manifest.sourceInstance, configurationFile }), { mode: 0o600 });
    const manifestSha256 = hash(await readFile(join(raw, "manifest.json")));
    await writeFile(join(directory, "raw.json"), JSON.stringify({ version: 1, runId: id, generation: manifest.generation,
      directory: raw, manifestSha256 }), { mode: 0o600 });
    const packing = join(directory, "packing"); await mkdir(packing, { mode: 0o700 });
    if (index === 0) {
      const before = await readFile(join(raw, "manifest.json"));
      await rename(keys.signingKey, keys.signingKey + ".held");
      try { await assert.rejects(host.pack(runFile, raw, packing)); }
      finally { await rename(keys.signingKey + ".held", keys.signingKey); }
      assert.deepEqual(await readFile(join(raw, "manifest.json")), before);
      assert.deepEqual(await readdir(packing), []);
    }
    const { backupId } = await host.pack(runFile, raw, packing), privateBundle = join(packing, backupId);
    const payload = await host.authenticate(runFile, privateBundle);
    assert.equal(payload.createdAt, manifest.createdAt);
    const destination = join(outbox, backupId);
    for (const name of ["archive.age", "envelope.json"]) {
      await chown(join(privateBundle, name), 0, 2006); await chmod(join(privateBundle, name), 0o640);
    }
    await chown(privateBundle, 0, 2006); await chmod(privateBundle, 0o750); await rename(privateBundle, destination);
    await writeFile(join(directory, "sealed.json"), JSON.stringify({ version: 1, runId: id, generation: manifest.generation,
      manifestSha256, backup: payload }), { mode: 0o600 });
    // One unpublished-to-remote bundle and one incomplete Source release must
    // remain regardless of their position in the timestamp/UUID ordering.
    if (index !== 4) await writeFile(join(directory, "source-released.json"),
      JSON.stringify({ version: 1, runId: id, holdId, generation: manifest.generation }), { mode: 0o600 });
    const receipt = join(receipts, backupId + ".json");
    if (index < 3) {
      const objects = await Promise.all(["archive.age", "envelope.json"].map(async name => {
        const bytes = await readFile(join(destination, name));
        return { key: `installations/${deployment.installationId}/backups/${backupId}/${name}`,
          versionId: "owned-fixture-version-" + randomUUID(), bytes: bytes.length, sha256: hash(bytes) };
      }));
      const value = backupUploadReceipt.parse({ version: 1, installationId: deployment.installationId, backup: payload,
        objects, verifiedAt: new Date().toISOString() });
      await writeFile(receipt, JSON.stringify(value), { mode: 0o600 }); await chown(receipt, 2006, 2006);
    }
    packed.push({ runFile, runDirectory: directory, raw, destination, payload, receipt });
  }
  const request = packed[0].runFile;
  await rename(keys.signingKey, keys.signingKey + ".held");
  try { assert.deepEqual(await host.authenticate(request, packed[0].destination), packed[0].payload); }
  finally { await rename(keys.signingKey + ".held", keys.signingKey); }
  const locker = spawn("/usr/bin/python3", ["-c", "import fcntl,os,sys,time; f=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY); fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); time.sleep(600)", receipts],
    { stdio: ["ignore", "pipe", "pipe"] });
  const locked = once(locker.stdout, "data"), stopped = once(locker, "exit");
  try { await locked; assert.deepEqual(await host.prune(request), { retired: 0, retained: 0, busy: true }); }
  finally { locker.kill("SIGTERM"); await stopped; }
  const good = packed.slice(0, 3).sort((a, b) => b.payload.backupId.localeCompare(a.payload.backupId));
  const cipher = join(good[0].destination, "archive.age"), saved = await readFile(cipher);
  await writeFile(cipher, Buffer.concat([saved, Buffer.from("changed")]));
  await assert.rejects(host.prune(request)); await writeFile(cipher, saved);
  for (const item of packed) assert.ok(await exists(item.destination));
  const receipt = await readFile(good[2].receipt), foreign = JSON.parse(receipt.toString()); foreign.installationId = randomUUID();
  await writeFile(good[2].receipt, JSON.stringify(foreign));
  await assert.rejects(host.prune(request)); await writeFile(good[2].receipt, receipt);
  for (const item of packed) assert.ok(await exists(item.destination));
  // A real immutable directory entry makes rmtree delete its predecessor,
  // then fail. The next helper process must recover without that manifest.
  const failure = JSON.parse(execute("/usr/bin/python3", ["-c", `import json,os,subprocess,sys
names=[entry.name for entry in os.scandir(sys.argv[1])]
assert len(names)==2
subprocess.run(['/usr/bin/chattr','+i',sys.argv[1]+'/'+names[1]],check=True)
print(json.dumps({'deleted':names[0],'blocked':names[1]}))`, good[2].destination])) as { deleted: string; blocked: string };
  const retiring = join(good[2].runDirectory, "retiring", "bundle");
  try {
    await assert.rejects(host.prune(request));
    assert.equal(await exists(good[2].raw), false);
    assert.equal(await exists(good[2].destination), false);
    assert.equal(await exists(join(retiring, failure.deleted)), false);
    assert.equal(await exists(join(retiring, failure.blocked)), true);
    assert.ok(await exists(join(good[2].runDirectory, "retirement.json")));
    assert.equal(await exists(join(good[2].runDirectory, "retired.json")), false);
    for (const item of good.slice(0, 2)) assert.deepEqual(await host.authenticate(request, item.destination), item.payload);
  } finally {
    const blocked = await exists(retiring) ? join(retiring, failure.blocked) : join(good[2].destination, failure.blocked);
    execute("/usr/bin/chattr", ["-i", blocked]);
  }
  // Without two independent good copies cleanup remains pending.
  await rename(good[0].receipt, good[0].receipt + ".held");
  try {
    assert.deepEqual(await host.prune(request), { retired: 0, retained: 1, busy: false });
    assert.ok(await exists(join(retiring, failure.blocked)));
  } finally { await rename(good[0].receipt + ".held", good[0].receipt); }
  assert.deepEqual(await host.prune(request), { retired: 1, retained: 2, busy: false });
  assert.ok(await exists(join(good[2].runDirectory, "retired.json")));
  assert.equal(await exists(retiring), false);
  assert.equal(await exists(good[2].destination), false); assert.equal(await exists(good[2].raw), false);
  assert.ok(await exists(good[2].receipt)); assert.ok(await exists(join(good[2].runDirectory, "sealed.json")));
  for (const item of [...good.slice(0, 2), ...packed.slice(3)]) {
    assert.ok(await exists(item.raw)); assert.deepEqual(await host.authenticate(request, item.destination), item.payload);
  }
  assert.deepEqual(await host.prune(request), { retired: 0, retained: 2, busy: false });
});
await writeFile(join(base, "host-artifact-evidence.json"), JSON.stringify({ actualAgeAndEd25519: true,
  artifactBoundaryOnly: true, sourceSqlCoordinator: "not_exercised", remoteReceipts: "owned_fixture_inputs",
  originalSnapshotTimePreserved: true, missingSigningKeyPreservesRaw: true, authenticationNeedsOnlyPublicKey: true,
  actualUploaderDirectoryLockHonored: true, corruptCipherAndForeignReceiptPreventDeletion: true,
  sameDeviceDifferentMountRefusedBeforeCapture: true,
  twoVerifiedLocalBundlesRetained: true, unuploadedAndUnreleasedPreserved: true, pruneReplaySafe: true,
  actualPartialDeletionRecoveredByNewHelperProcess: true, partialCleanupRequiresTwoOtherVerifiedBundles: true }), { mode: 0o600 });
