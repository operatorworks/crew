import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chown, link, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import type { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import type { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { pushReadReceipt } from "../../src/service/job-publication-readback-contract.ts";
import { BrokerRemovalSession } from "../../src/service/job-broker-removal.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerReadRemovalCertificate, type brokerReadRemovalPlan } from "../../src/service/job-broker-read-removal-contract.ts";
import { brokerPushReadProbe } from "../../src/service/job-broker-read-state-contract.ts";
import { brokerNeverLaunchedAbsence } from "../../src/service/job-broker-history-contract.ts";

async function qualifyManagerLifetime(plan: z.infer<typeof brokerReadRemovalPlan>, directory: string) {
  const prefix = "/opt/crew-broker-scope", configuration = join(directory, "config.json"), large = join(plan.lease.root, "home", plan.handle.attemptId, "large");
  await mkdir(directory, { mode: 0o700 }); await mkdir(large, { mode: 0o700 }); await chown(large, 2000, 2000);
  const total = 2048;
  for (let index = 0; index < total; index++) await writeFile(join(large, String(index)), "owned\n", { mode: 0o600, flag: "wx" });
  const base = { directory, cgroupRoot: "/sys/fs/cgroup/crew-broker-fixture", plan };
  const configure = async (mode: "wait" | "resume") => {
    const file = await open(configuration, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(JSON.stringify({ ...base, mode })); await file.sync(); } finally { await file.close(); }
  };
  const args = [directory, prefix + "/bin/node", prefix + "/tests/proof/broker-read-removal-lifetime-child.mts", configuration];
  const begin = () => {
    const child = spawn(prefix + "/bin/job-broker-service-launch", args, { env: {}, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", closed = false;
    child.stdout.on("data", value => { stdout += value; assert.ok(stdout.length < 16384); });
    child.stderr.on("data", value => { stderr += value; assert.ok(stderr.length < 32768); });
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject); child.once("close", (code, signal) => { closed = true; resolve({ code, signal }); });
    }); void done.catch(() => {});
    return { child, done, get closed() { return closed; }, get stdout() { return stdout; }, get stderr() { return stderr; } };
  };
  const managers: ReturnType<typeof begin>[] = [];
  try {
    await configure("wait"); const first = begin(); managers.push(first);
    const deadline = performance.now() + 20000;
    for (;;) {
      try { await lstat(join(directory, "ready")); break; }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      assert.equal(first.closed, false, first.stderr); assert.ok(performance.now() < deadline); await delay(1);
    }
    const competing = begin(); managers.push(competing);
    assert.deepEqual(await competing.done, { code: 71, signal: null }); assert.match(competing.stderr, /broker_already_running/);
    await writeFile(join(directory, "continue"), "continue\n", { flag: "wx", mode: 0o600 });
    let remaining = total;
    for (;;) {
      const count = (await readdir(large)).length;
      if (count > 0 && count < total) { remaining = count; break; }
      assert.equal(first.closed, false, first.stderr); assert.ok(performance.now() < deadline); await delay(1);
    }
    assert.ok(first.child.pid); process.kill(first.child.pid, "SIGKILL");
    assert.deepEqual(await first.done, { code: null, signal: "SIGKILL" });
    assert.ok(remaining > 0 && remaining < total, "Manager death must interrupt actual unlinks");
    const retainedAfterKill = (await readdir(large)).length;
    assert.ok(retainedAfterKill > 0 && retainedAfterKill < total, "Partial deletion must still be observable after the killed manager exits");
    await configure("resume"); const replacement = begin(); managers.push(replacement);
    assert.deepEqual(await replacement.done, { code: 0, signal: null }, replacement.stderr);
    assert.equal(replacement.stdout, "");
    assert.deepEqual(JSON.parse(await readFile(join(directory, "done.json"), "utf8")), { actualRemovalResumed: true, allSessionDescriptorsClosed: true });
  } finally {
    for (const manager of managers) {
      if (!manager.closed && manager.child.pid) process.kill(-manager.child.pid, "SIGKILL");
      await manager.done;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

/** Physical facility proof only. SQL eligibility and this fixture's plan file
 * are controlled; actual Root journal/owner retirement is a separate journey. */
export async function qualifyReadRemoval(input: { lease: z.infer<typeof brokerWorkspaceLease>; processes: BrokerProcesses; receipt: unknown }) {
  assert.equal(process.getuid?.(), 0); assert.equal(process.argv[1], "/opt/crew-broker-scope/tests/proof/broker-worker-driver.mts");
  assert.match(process.env.CREW_BROKER_STATE_FD ?? "", /^[1-9][0-9]*$/);
  const { lease, processes } = input, receipt = pushReadReceipt.parse(input.receipt), id = receipt.permission.probeId;
  const cgroupRoot = "/sys/fs/cgroup/crew-broker-fixture", scope = join(cgroupRoot, `crew-attempt-${id}`);
  const home = join(lease.root, "home", id), temporary = join(lease.root, "tmp", id), output = join(lease.root, "output", id);
  const sentinel = join(lease.root, "work", `removal-sentinel-${id}`), sentinelText = "Shared source must survive private reader removal\n";
  const file = await open(sentinel, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try { await file.writeFile(sentinelText); } finally { await file.close(); }
  const sentinelInfo = await lstat(sentinel, { bigint: true });
  const fds = (await readdir("/proc/self/fd")).length;
  const selected = { cgroupRoot, processes, lease, terminal: { kind: "read", receipt }, authority: { kind: "nonselected" } } as const;
  const refuses = async () => {
    const result = await BrokerRemovalSession.prepareRead(selected).then(value => ({ kind: "prepared", value }) as const, () => ({ kind: "refused" }) as const);
    if (result.kind === "prepared") { await result.value.session.close(); assert.fail("Changed private identity must refuse preparation"); }
  };
  const saved = temporary + ".saved";
  await rename(temporary, saved); await symlink(sentinel, temporary);
  try { await refuses(); } finally { await unlink(temporary); await rename(saved, temporary); }
  const beforeMount = await lstat(temporary, { bigint: true });
  execFileSync("/bin/mount", ["--bind", temporary, temporary], { env: {}, timeout: 10000 });
  try {
    const mounted = await lstat(temporary, { bigint: true }); assert.equal(mounted.dev, beforeMount.dev); assert.equal(mounted.ino, beforeMount.ino);
    await refuses();
  } finally { execFileSync("/bin/umount", [temporary], { env: {}, timeout: 10000 }); }
  await link(sentinel, join(home, "hard-link")); await symlink(sentinel, join(home, "symbolic-link"));
  const nested = join(temporary, "nested"); await mkdir(nested, { mode: 0o700 }); await chown(nested, 2000, 2000);
  const bytes = Buffer.concat([Buffer.from(nested + "/"), Buffer.from([0xff, 0xfe, 0x61])]);
  const raw = await open(bytes, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try { await raw.writeFile("Raw filename bytes belong only to this reader\n"); } finally { await raw.close(); }
  const prepared = await BrokerRemovalSession.prepareRead(selected);
  await prepared.session.close();
  const parentPath = join(lease.root, "home"), parentSaved = parentPath + ".retirement-proof";
  await rename(parentPath, parentSaved); await mkdir(parentPath, { mode: 0o700 }); await chown(parentPath, lease.credentialUid, lease.credentialGid);
  try { await assert.rejects(BrokerRemovalSession.resume({ cgroupRoot, plan: prepared.plan })); }
  finally { await rm(parentPath, { recursive: true }); await rename(parentSaved, parentPath); }
  const permission = { ...receipt.permission, ordinal: 2, probeId: randomUUID() };
  const neverBody = { version: 1, permission, observedAt: new Date().toISOString() };
  const negative = { cgroupRoot, lease, terminal: { kind: "never_launched", receipt: { ...neverBody, proofDigest: canonicalDigest(neverBody) } } };
  const absent = await BrokerRemovalSession.neverLaunched(negative);
  const proof = await absent.certifyNeverLaunched(negative.terminal); await absent.close();
  const certified = await processes.certifyNeverLaunched({ terminal: negative.terminal, lease });
  assert.deepEqual(certified.target, proof.target); assert.deepEqual(certified.pins, proof.pins);
  assert.equal(certified.terminalDigest, proof.terminalDigest);
  const proofPath = `/var/lib/crew-broker-scope-proof/never-${permission.probeId}.json`;
  const proofFile = await open(proofPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await proofFile.writeFile(JSON.stringify(proof)); await proofFile.sync(); } finally { await proofFile.close(); }
  const proofParent = await open("/var/lib/crew-broker-scope-proof", constants.O_RDONLY | constants.O_DIRECTORY);
  try { await proofParent.sync(); } finally { await proofParent.close(); }
  const restoredProof = brokerNeverLaunchedAbsence.parse(JSON.parse(await readFile(proofPath, "utf8")));
  assert.deepEqual(await processes.proveNeverLaunched({ terminal: negative.terminal, proof: restoredProof }), proof);
  const { evidenceDigest: _proofDigest, ...proofBody } = proof;
  const changed = { ...proofBody, pins: { ...proofBody.pins, work: { ...proofBody.pins.work, inode: "9007199254740991" } } };
  const changedProof = brokerNeverLaunchedAbsence.parse({ ...changed, evidenceDigest: canonicalDigest(changed) });
  await assert.rejects(processes.proveNeverLaunched({ terminal: negative.terminal, proof: changedProof }));
  const unexpected = join(lease.root, "home", permission.probeId);
  await mkdir(unexpected, { mode: 0o700 }); await writeFile(join(unexpected, "must-survive"), "No deletion authority\n");
  try {
    await assert.rejects(BrokerRemovalSession.neverLaunched(negative));
    assert.equal(await readFile(join(unexpected, "must-survive"), "utf8"), "No deletion authority\n");
  } finally { await rm(unexpected, { recursive: true }); }
  for (const path of ["home", "tmp", "output"].map(slot => join(lease.root, slot, permission.probeId)).concat(join(cgroupRoot, "crew-attempt-" + permission.probeId))) {
    const cgroup = path.startsWith(cgroupRoot + "/");
    await mkdir(path, { mode: 0o700 });
    try {
      if (!cgroup) await writeFile(join(path, "must-survive"), "No deletion authority\n", { mode: 0o600 });
      const inode = (await lstat(path)).ino;
      await assert.rejects(processes.proveNeverLaunched({ terminal: negative.terminal, proof }));
      assert.equal((await lstat(path)).ino, inode);
      if (!cgroup) assert.equal(await readFile(join(path, "must-survive"), "utf8"), "No deletion authority\n");
    } finally { if (cgroup) await rmdir(path); else await rm(path, { recursive: true }); }
  }
  await unlink(proofPath);
  assert.equal((await readdir("/proc/self/fd")).length, fds);
  const planPath = `/var/lib/crew-broker-scope-proof/removal-${id}.json`;
  try {
    const record = await open(planPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await record.writeFile(JSON.stringify(prepared.plan)); await record.sync(); } finally { await record.close(); }
    const parent = await open("/var/lib/crew-broker-scope-proof", constants.O_RDONLY | constants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
    // Close the preparer's FDs before transferring this owned physical test
    // to the native singleton-lock process. The plan file was already synced.
    await prepared.session.close();
    await qualifyManagerLifetime(prepared.plan, `/var/lib/crew-broker-scope-proof/removal-life-${id}`);
  } finally { await prepared.session.close(); }
  for (const path of [home, temporary, output, scope]) await assert.rejects(lstat(path), { code: "ENOENT" });
  const repeated = await BrokerRemovalSession.resume({ cgroupRoot, plan: JSON.parse(await readFile(planPath, "utf8")) });
  try { await repeated.assertAbsent(); } finally { await repeated.close(); }
  const body = { version: 1, plan: prepared.plan, absent: { scope: true, home: true, tmp: true, output: true } };
  const certificate = brokerReadRemovalCertificate.parse({ ...body, evidenceDigest: canonicalDigest(body) });
  const probe = brokerPushReadProbe.parse({ permission: receipt.permission, phase: { kind: "completed", receipt }, physical: { kind: "removed", certificate } });
  assert.deepEqual(await processes.proveReadRemoval(probe), certificate);
  assert.equal((await readdir("/proc/self/fd")).length, fds);
  assert.equal(await readFile(sentinel, "utf8"), sentinelText); assert.equal((await lstat(sentinel, { bigint: true })).ino, sentinelInfo.ino);
  await unlink(sentinel); await unlink(planPath);
  return { actualPrivateDataRemoved: true, exactEmptyCgroupRemoved: true, sameDeviceBindRefused: true, symlinkReplacementRefused: true,
    rawFilenameBytesRemoved: true, outsideHardlinkAndSymlinkTargetsPreserved: true, descriptorsClosed: true, repeatedAbsenceVerified: true,
    replacedParentRefusedOnResume: true, neverLaunchedVerifiedWithoutDeletion: true, neverLaunchedUnexpectedDataPreserved: true,
    authority: "controlled_not_sql", originalAndSharedWorkPreserved: true, managerDeathDuringUnlinkResumed: true,
    nativeSingletonLockRefusedConcurrentManager: true, productionReadAbsenceProof: true,
    negativeProofFileRoundtrip: true, changedNeverLaunchedPinsRefused: true, neverLaunchedAllNamedRecreationsRefused: true, productionNegativeProofCertification: true };
}
