import { qualifyRestoredHistory } from "./restored-history-guest.mts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, chmod, chown, mkdir, open, readFile, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerAttempt, brokerPrepared, brokerTarget, brokerRegistry } from "../../src/service/job-broker-contract.ts";
import { brokerPrivateRegistry } from "../../src/service/job-broker-history-contract.ts";
import { qualifyBrokerCredentials } from "./broker-credentials-guest.mts";
import { qualifyBrokerArchive } from "./broker-archive-guest.mts";

const prefix = "/opt/crew-broker-state", root = "/var/lib/crew-broker-state-proof";
assert.equal(process.getuid?.(),0); assert.equal(process.argv[1],prefix + "/tests/proof/broker-state-guest.mts");
const attestation = z.strictObject({ token: z.uuid(), imageId: z.uuid() }).parse(JSON.parse(await readFile("/run/crew-broker-state-owned-guest.json","utf8")));
assert.equal(attestation.token,process.argv[2]); assert.ok((await readFile("/proc/cmdline","utf8")).includes("gondolin.tmpfs=none"));
for (const path of ["/", "/opt", "/var", "/var/lib"]) { await chown(path,0,0); await chmod(path,0o755); }
const node = prefix + "/bin/node", binary = prefix + "/bin/job-broker-service-launch", driver = prefix + "/tests/fixtures/job-broker-state.mts";
await mkdir(root,{ mode: 0o700 }); await mkdir(root + "/state",{ mode: 0o700 });
await copyFile("/usr/bin/node",node); await chmod(node,0o555); await chown(node,0,0);
const config = { directory: root + "/state", installationId: randomUUID(), instanceId: randomUUID(), policyDigest: "a".repeat(64), create: true };
const configPath = root + "/config.json";
await writeFile(configPath,JSON.stringify(config),{ mode: 0o600 });
await writeFile(root + "/inherited-canary","owned fixture only",{ mode: 0o600 });
const canary = await open(root + "/inherited-canary","r");
const tracked: Array<{ child: ReturnType<typeof spawn>; closed: Promise<void> }> = [];
async function connect(args = [config.directory,node,driver,configPath]) {
  const child = spawn(binary,args,{ env: { CREW_BROKER_TEST_CANARY: "must disappear" }, stdio: ["pipe","pipe","pipe",canary.fd] });
  let error = ""; child.stderr?.on("data",bytes => { error += bytes.toString(); });
  const closed = new Promise<void>((resolve,reject) => { child.once("error",reject); child.once("close",() => resolve()); });
  tracked.push({ child, closed });
  assert.ok(child.stdout); assert.ok(child.stdin);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator](), initial = await lines.next();
  return { child, closed, ready: !initial.done && initial.value === '{"ready":true}', error: () => error,
    async call(action: string,value?: unknown) {
      child.stdin?.write(JSON.stringify({ action, value }) + "\n");
      const line = await lines.next(); assert.equal(line.done,false,error);
      return z.strictObject({ result: z.unknown() }).parse(JSON.parse(line.value)).result;
    }, async kill() { child.kill("SIGKILL"); await closed; } };
}
let evidence: unknown;
try {
  await mkdir(root + "/replaceable",{ mode: 0o700 }); await chown(root + "/replaceable",1000,1000);
  await copyFile(driver,root + "/replaceable/root-worker.mts");
  const unsafe = await connect([config.directory,node,root + "/replaceable/root-worker.mts",configPath]);
  assert.equal(unsafe.ready,false); await unsafe.closed; assert.match(unsafe.error(),/unsafe_broker_program_parent/);
  await mkdir(root + "/replaceable/state",{ mode: 0o700 });
  const unsafeState = await connect([root + "/replaceable/state",node,driver,configPath]);
  assert.equal(unsafeState.ready,false); await unsafeState.closed; assert.match(unsafeState.error(),/unsafe_broker_state_parent/);
  const first = await connect(); assert.ok(first.ready,first.error());
  const initialPrivate = brokerPrivateRegistry.parse(await first.call("private-snapshot"));
  assert.equal(initialPrivate.version, 2); assert.equal(initialPrivate.revision, 1); assert.deepEqual(initialPrivate.retiring, []);
  assert.deepEqual(await first.call("environment"),{ uid: 0, gid: 0, groups: [0], kernelGroups: "Groups:", canary: null, inheritedCanaryFd: false });
  const jobId = randomUUID(), operationId = randomUUID();
  const prepared = brokerPrepared.parse({ version: 1, backend: "broker", kind: "read_github_issue", descriptorDigest: "d".repeat(64), bindingRevision: 1, workspaceLeaseDigest: "0".repeat(64), authorizationDigest: "b".repeat(64),
    recipe: { kind: "read_issue", plan: { repository: { host: "github.com", owner: "fixture", name: "fixture" }, number: 1 } } });
  const value = { jobId, generation: 1, ownerId: "fixture", operationId, attemptId: randomUUID(), backend: "broker", inputDigest: "c".repeat(64),
    preparedDigest: canonicalDigest(prepared), prepared };
  assert.equal(await first.call("adopt",{ jobId, previousGeneration: 0, adoptionId: randomUUID() }),1);
  const reserved = z.strictObject({ fresh: z.literal(true), attempt: brokerAttempt }).parse(await first.call("reserve",value));
  assert.equal(reserved.attempt.phase.kind,"intent");
  const competing = await connect(); assert.equal(competing.ready,false); await competing.closed; assert.match(competing.error(),/broker_already_running/);
  await first.kill();
  config.create = false; await writeFile(configPath,JSON.stringify(config));
  const replacement = await connect(); assert.ok(replacement.ready,replacement.error());
  const retained = brokerAttempt.parse(await replacement.call("status",brokerTarget.strip().parse(value)));
  assert.equal(retained.phase.kind,"uncertain");
  assert.deepEqual(z.strictObject({ fresh: z.literal(false), attempt: brokerAttempt }).parse(await replacement.call("reserve",value)).attempt,retained);
  const metadata = await stat(config.directory + "/broker.json"); assert.equal(metadata.uid,0); assert.equal(metadata.mode & 0o777,0o600);
  const privateSnapshot = brokerPrivateRegistry.parse(await replacement.call("private-snapshot"));
  assert.ok(privateSnapshot.revision > initialPrivate.revision);
  const publicSnapshot = brokerRegistry.parse(await replacement.call("snapshot"));
  assert.equal(publicSnapshot.version, 1); assert.equal("revision" in publicSnapshot, false); assert.equal("retiring" in publicSnapshot, false);
  await replacement.kill();
  const pending = config.directory + "/.broker-next";
  // Controlled interrupted-write bytes; the actual replacement runs under its
  // inherited kernel flock. A valid uncommitted registry is never authority.
  for (const bytes of ['{"version":2,', JSON.stringify({ ...privateSnapshot,
    revision: privateSnapshot.revision + 1, jobs: privateSnapshot.jobs.map(job => ({ ...job, phase: "active" })) })]) {
    await writeFile(pending, bytes, { mode: 0o600 });
    const recovered = await connect(); assert.ok(recovered.ready, recovered.error());
    const recoveredPrivate = brokerPrivateRegistry.parse(await recovered.call("private-snapshot"));
    assert.deepEqual(recoveredPrivate.jobs, privateSnapshot.jobs); assert.deepEqual(recoveredPrivate.attempts, privateSnapshot.attempts);
    assert.deepEqual((await readdir(config.directory)).sort(), ["broker-instance.json", "broker.json"]);
    await recovered.kill();
  }
  const beforeUnsafe = await readFile(config.directory + "/broker.json");
  await symlink(config.directory + "/broker.json", pending);
  const refusedPending = await connect(); assert.equal(refusedPending.ready, false); await refusedPending.closed;
  assert.match(refusedPending.error(), /broker_recovery_required/);
  assert.deepEqual(await readFile(config.directory + "/broker.json"), beforeUnsafe);
  assert.ok((await readdir(config.directory)).includes(".broker-next")); await unlink(pending);
  const savedBytes = await readFile(config.directory + "/broker.json");
  const legacy = JSON.stringify(publicSnapshot);
  await writeFile(config.directory + "/broker.json", legacy);
  const refusedLegacy = await connect(); assert.equal(refusedLegacy.ready, false); await refusedLegacy.closed;
  assert.match(refusedLegacy.error(), /broker_recovery_required/);
  assert.equal(await readFile(config.directory + "/broker.json", "utf8"), legacy, "Legacy data must never be silently initialized or overwritten");
  await writeFile(config.directory + "/broker.json", savedBytes);
  evidence = { rootBrokerState: "passed", actualRootNativeLauncher: true, actualKernelLock: true, concurrentManagerRefused: true,
    actualSigkillRecovery: true, generationSealedOnOpen: true, missingPermissionNeverReconstructed: true,
    privateV2RevisionPersisted: true, publicRegistryV1Unchanged: true, legacyRegistryRefusedWithoutOverwrite: true,
    boundedPendingWriteRecovery: true, uncommittedRegistryNeverPromoted: true, unsafePendingWritePreserved: true,
    mutableProgramAndStateAncestorsRefused: true, inheritedEnvironmentAndDescriptorCleared: true,
    restoredHistory: await qualifyRestoredHistory(node),
    archive: await qualifyBrokerArchive({ root, node, binary, driver: prefix + "/tests/fixtures/job-broker-archive.mts", stateDriver: driver }),
    credentials: await qualifyBrokerCredentials(), sqlStartAndCredentialedWorker: "not_exercised", processReceipts: "archive_metadata_controlled_no_sql_or_resource_removal" };
} finally {
  for (const operation of tracked) { operation.child.kill("SIGKILL"); await operation.closed; }
  await canary.close(); await rm(root,{ recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ evidence, ownedProcessesReaped: true, ownedStateRemoved: true }) + "\n");
