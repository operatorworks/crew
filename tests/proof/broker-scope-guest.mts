import assert from "node:assert/strict";
import { pushReadbackPolicy } from "../../src/service/job-publication-readback-contract.ts";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, chown, copyFile, lstat, mkdir, readFile, rm, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { brokerDeath, brokerHandle, brokerIntent, brokerRegistry, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerLaunchReceipt } from "../../src/service/job-broker-launch-contract.ts";
import { z } from "zod";
import { qualifyBrokerInventoryBound } from "./broker-inventory-bound-guest.mts";

const prefix = "/opt/crew-broker-scope", root = "/var/lib/crew-broker-scope-proof", cgroups = "/sys/fs/cgroup";
assert.equal(process.argv[1],prefix + "/tests/proof/broker-scope-guest.mts");
assert.equal(process.getuid?.(),0); assert.equal(process.versions.node,"24.22.3");
const attestation = z.strictObject({ token: z.uuid(), imageId: z.uuid() }).parse(JSON.parse(await readFile("/run/crew-broker-scope-owned-guest.json","utf8")));
assert.equal(attestation.token,process.argv[2]); assert.ok((await readFile("/proc/cmdline","utf8")).includes("gondolin.tmpfs=none"));
assert.notEqual((await statfs(cgroups)).type,0x63677270,"Only an owned guest with no existing cgroup mount may run this fixture");
const binary = prefix + "/bin/job-broker-launch", node = prefix + "/bin/node", worker = prefix + "/tests/proof/broker-scope-child.mjs";
const brokerRoot = cgroups + "/crew-broker-fixture", escape = cgroups + "/crew-broker-escape-fixture";
const supervisedRoot = cgroups + "/crew-broker-supervision-fixture";
const scopes: string[] = [], children: Array<{ child: ReturnType<typeof spawn>; closed: Promise<unknown[]> }> = [];
const pool = join(root, "pool"), backing = join(root, "backing.img"), jobId = randomUUID();
let poolMounted = false, loopAttached = false;
let lease: z.infer<typeof brokerWorkspaceLease>;
const launchArgs = (attempt: string, token: string, program: string, mode = "mutation") => [brokerRoot, attempt, "2000", "2000", node, program, token, lease.root, String(lease.projectId), lease.rootInode, mode, String(process.pid)];
const outputFor = (attempt: string) => join(lease.root, "output", attempt);
let mounted = false, original: Awaited<ReturnType<typeof stat>> | null = null;
const command = (name: string,args: string[]) => execFileSync(name,args,{ encoding: "utf8", env: {}, timeout: 20000 });
async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 10000;
  while (!await check()) { assert.ok(Date.now() < deadline,"Broker fixture deadline"); await delay(10); }
}
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return false; throw error; } }
async function empty(path: string) {
  return (await readFile(join(path,"cgroup.procs"),"utf8")).trim() === "" && /^populated 0$/m.test(await readFile(join(path,"cgroup.events"),"utf8"));
}
function track(child: ReturnType<typeof spawn>) {
  const closed = once(child,"close"); children.push({ child, closed }); return { child, closed };
}
async function launch(attemptId: string,token: string, program = worker, mode = "mutation", scopeRoot = brokerRoot) {
  const scope = join(scopeRoot,`crew-attempt-${attemptId}`); scopes.push(scope);
  const args = launchArgs(attemptId,token,program,mode); args[0] = scopeRoot;
  const operation = track(spawn(binary,args,
    { env: { CREW_BROKER_PROOF_SECRET: "synthetic-inherited-value-must-be-cleared" }, stdio: ["pipe","pipe","pipe"] }));
  let text = "", stderr = "";
  operation.child.stdout?.on("data",bytes => { text += bytes.toString(); assert.ok(Buffer.byteLength(text)<16384); });
  operation.child.stderr?.on("data",bytes => { stderr += bytes.toString(); });
  await until(async () => { assert.equal(operation.child.exitCode,null,stderr); return text.includes("\n"); });
  const receipt = brokerLaunchReceipt.parse(JSON.parse(text.split("\n")[0]));
  assert.equal(receipt.attemptId,attemptId); assert.equal(receipt.nonce,token); assert.equal(receipt.pid,operation.child.pid);
  assert.equal(String((await stat(scope,{ bigint: true })).ino),receipt.cgroupInode);
  const ids = (await readFile(join(scope,"cgroup.procs"),"utf8")).trim().split("\n").map(Number);
  assert.ok(ids.includes(receipt.pid)); assert.ok(ids.includes(receipt.childPid));
  return { ...operation, receipt, scope, output: outputFor(attemptId), stderr: () => stderr };
}
const resourceEvidence: unknown[] = [];
let evidence: unknown, processes: BrokerProcesses | null = null;
try {
  for (const path of ["/","/var","/var/lib","/opt",prefix,prefix + "/bin",prefix + "/tests",prefix + "/tests/proof"]) {
    await chown(path,0,0); await chmod(path,0o755);
  }
  await mkdir(root,{ mode: 0o711 }); await mkdir(join(root,"output"),{ mode: 0o700 }); await chown(join(root,"output"),2000,2000);
  await copyFile("/usr/bin/node",node); await chown(node,0,0); await chmod(node,0o555);
  const secret = randomBytes(32);
  await mkdir(pool); command("/sbin/modprobe", ["loop"]); command("/usr/bin/fallocate", ["-l", "268435456", backing]); await chmod(backing, 0o600);
  command("/sbin/losetup", ["/dev/loop0", backing]); loopAttached = true;
  await writeFile("/sys/block/loop0/queue/discard_max_bytes", "0");
  command("/sbin/mkfs.ext4", ["-q", "-O", "project,quota", "-E", "quotatype=prjquota", "/dev/loop0"]);
  command("/bin/mount", ["-t", "ext4", "-o", "nodev,nosuid,prjquota", "/dev/loop0", pool]); poolMounted = true; await chmod(pool, 0o711);
  const device = String((await lstat(pool)).dev), helper = prefix + "/bin/job-workspace";
  command(helper, ["prepare", pool, device, jobId, "1000000", "8388608", "512", "1000", "1000", "65536", "65536"]);
  const view = z.object({ rootInode: z.string() }).parse(JSON.parse(command(helper, ["prepare-broker", pool, device, jobId, "1000000", "2000", "2000"])));
  lease = brokerWorkspaceLease.parse({ jobId, projectId: 1000000, phase: "ready", policyDigest: "a".repeat(64), bytes: 8388608, inodes: 512,
    poolUuid: randomUUID(), device, root: join(pool, ".brokers", jobId), rootInode: view.rootInode, credentialUid: 2000, credentialGid: 2000 });
  for (const path of ["/home/crew-scope-canary", "/root/crew-scope-canary", "/run/crew-scope-canary"]) await writeFile(path, "owned synthetic canary", { mode: 0o444 });
  const otherJob = randomUUID();
  command(helper, ["prepare", pool, device, otherJob, "1000001", "8388608", "512", "1000", "1000", "65536", "65536"]);
  command(helper, ["prepare-broker", pool, device, otherJob, "1000001", "2000", "2000"]);
  const otherJobFile = join(pool, ".brokers", otherJob, "work", "other-job-private"); await writeFile(otherJobFile, "other synthetic job", { mode: 0o600 }); await chown(otherJobFile, 2000, 2000);
  command("/bin/mount",["-t","cgroup2","none",cgroups]); mounted = true;
  await writeFile(join(cgroups,"cgroup.subtree_control"),"+cpu +memory +pids");
  await mkdir(brokerRoot,{ mode: 0o700 });
  await mkdir(escape,{ mode: 0o700 }); await chown(escape,2000,2000);
  original = await stat(join(cgroups,"cgroup.procs")); await chown(join(cgroups,"cgroup.procs"),2000,2000);
  await chown(join(escape,"cgroup.procs"),2000,2000);
  // Positive control: the same credential UID really can migrate through the
  // outside mount. The protected worker must lose this route, including /proc.
  const peer = track(spawn(node,["-e",`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(escape + "/cgroup.procs")},String(process.pid));process.stdout.write('ready\\n');setInterval(()=>{},1000)`],
    { uid: 2000, gid: 2000, env: {}, stdio: ["ignore","pipe","pipe"] }));
  let peerOutput = "", peerError = ""; peer.child.stdout?.on("data",bytes => { peerOutput += bytes.toString(); }); peer.child.stderr?.on("data",bytes => { peerError += bytes.toString(); });
  await until(async () => { assert.equal(peer.child.exitCode,null,peerError); return peerOutput.includes("ready\n"); }); assert.ok(peer.child.pid);
  assert.ok((await readFile(join(escape,"cgroup.procs"),"utf8")).split("\n").includes(String(peer.child.pid)));
  const unsafe = track(spawn(binary,launchArgs(randomUUID(), randomBytes(32).toString("hex"), worker),{ env: {}, stdio: ["ignore","pipe","pipe"] }));
  let unsafeError = ""; unsafe.child.stdout?.resume(); unsafe.child.stderr?.on("data",bytes => { unsafeError += bytes.toString(); }); await unsafe.closed;
  assert.ok(unsafeError.includes("unsafe_broker_cgroup_ancestor"));
  await chown(join(cgroups,"cgroup.procs"),original.uid,original.gid);
  const replaceableWorker = join(root,"output/replaceable-worker.mjs");
  await writeFile(replaceableWorker,"throw new Error('A mutable program must never run')",{ mode: 0o444 });
  const mutable = track(spawn(binary,launchArgs(randomUUID(), randomBytes(32).toString("hex"), replaceableWorker),{ env: {}, stdio: ["ignore","pipe","pipe"] }));
  let mutableError = ""; mutable.child.stdout?.resume(); mutable.child.stderr?.on("data",bytes => { mutableError += bytes.toString(); }); await mutable.closed;
  assert.ok(mutableError.includes("unsafe_broker_program_parent"));

  const unavailableAttempt = randomUUID(), unavailableScope = join(brokerRoot, `crew-attempt-${unavailableAttempt}`); scopes.push(unavailableScope);
  const unavailable = track(spawn(binary, launchArgs(unavailableAttempt, randomBytes(32).toString("hex"), worker), { env: {}, stdio: ["ignore", "pipe", "pipe"] }));
  let unavailableOutput = "", unavailableError = "";
  unavailable.child.stdout?.on("data", bytes => { unavailableOutput += bytes.toString(); });
  unavailable.child.stderr?.on("data", bytes => { unavailableError += bytes.toString(); }); await unavailable.closed;
  assert.equal(unavailableOutput, ""); assert.match(unavailableError, /broker_resource_limit_failed/); assert.ok(await empty(unavailableScope));
  await writeFile(join(brokerRoot,"cgroup.subtree_control"),"+cpu +memory +pids");
  const wrongParentAttempt = randomUUID(), wrongParentArgs = launchArgs(wrongParentAttempt, randomBytes(32).toString("hex"), worker);
  wrongParentArgs[11] = String(process.pid + 100000);
  const wrongParent = track(spawn(binary, wrongParentArgs, { env: {}, stdio: ["ignore", "pipe", "pipe"] }));
  let wrongParentOutput = "", wrongParentError = "";
  wrongParent.child.stdout?.on("data", bytes => { wrongParentOutput += bytes.toString(); });
  wrongParent.child.stderr?.on("data", bytes => { wrongParentError += bytes.toString(); }); await wrongParent.closed;
  assert.equal(wrongParentOutput, ""); assert.match(wrongParentError, /broker_parent_lost/);
  assert.equal(await exists(join(brokerRoot, `crew-attempt-${wrongParentAttempt}`)), false);
  processes = await BrokerProcesses.open({ cgroupRoot: brokerRoot, credentialUid: 2000 });
  const activeProcesses = processes;
  const boundedInventory = await qualifyBrokerInventoryBound();
  await mkdir(supervisedRoot, { mode: 0o700 });
  await writeFile(join(supervisedRoot, "cgroup.subtree_control"), "+cpu +memory +pids");
  const supervisedProcesses = await BrokerProcesses.open({ cgroupRoot: supervisedRoot, credentialUid: 2000 });
  const stateDirectory = join(root, "supervised-state"), stateConfig = join(root, "supervised-config.json");
  await mkdir(stateDirectory, { mode: 0o700 });
  await writeFile(stateConfig, JSON.stringify({ create: true, directory: stateDirectory, installationId: randomUUID(), instanceId: randomUUID(),
    policyDigest: canonicalDigest({ supervisedRoot }), processes: { cgroupRoot: supervisedRoot, credentialUid: 2000 } }), { mode: 0o600 });
  const manager = track(spawn(prefix + "/bin/job-broker-service-launch", [stateDirectory, node, prefix + "/tests/fixtures/job-broker-state.mts", stateConfig],
    { env: {}, stdio: ["pipe", "pipe", "pipe"] }));
  let managerError = ""; manager.child.stderr?.on("data", bytes => { managerError += bytes.toString(); });
  assert.ok(manager.child.stdout);
  const managerLines = createInterface({ input: manager.child.stdout })[Symbol.asyncIterator]();
  const initial = await managerLines.next(); assert.equal(initial.done, false, managerError); assert.equal(initial.value, '{"ready":true}');
  async function supervise(action: string, value?: unknown, extra?: unknown) {
    manager.child.stdin?.write(JSON.stringify({ action, value, extra }) + "\n");
    const line = await managerLines.next(); assert.equal(line.done, false, managerError);
    return z.union([z.strictObject({ result: z.unknown() }), z.strictObject({ code: z.string() })]).parse(JSON.parse(line.value));
  }
  const succeeded = (reply: Awaited<ReturnType<typeof supervise>>) => { if (!("result" in reply)) assert.fail(JSON.stringify(reply) + managerError); return reply.result; };
  const originalLease = lease;
  try {
    const orphan = join(supervisedRoot, `crew-attempt-${randomUUID()}`); scopes.push(orphan); await mkdir(orphan, { mode: 0o700 });
    const adoption = { jobId, previousGeneration: 0, adoptionId: randomUUID() };
    assert.deepEqual(await supervise("supervised-adopt", adoption), { code: "broker_recovery_required" });
    await rmdir(orphan); assert.equal(succeeded(await supervise("supervised-adopt", adoption)), 1);
    async function superviseAttempt(retain: "handle" | "lost_ready" | "wrong_inode" | "no_launch" | "empty_launch") {
      const prepared = { version: 1, backend: "broker", kind: "read_github_issue", descriptorDigest: "d".repeat(64), bindingRevision: 1, authorizationDigest: "a".repeat(64), workspaceLeaseDigest: canonicalDigest(lease),
        recipe: { kind: "read_issue", plan: { repository: { host: "github.com", owner: "fixture", name: "repository" }, number: 1 } } };
      const intent = brokerIntent.parse({ jobId: lease.jobId, generation: 1, ownerId: "owned-supervision-fixture", operationId: randomUUID(), attemptId: randomUUID(),
        backend: "broker", inputDigest: "b".repeat(64), prepared, preparedDigest: canonicalDigest(prepared) });
      succeeded(await supervise("reserve", intent));
      if (retain === "no_launch" || retain === "empty_launch") {
        if (retain === "empty_launch") {
          const emptyScope = join(supervisedRoot, `crew-attempt-${intent.attemptId}`); scopes.push(emptyScope); await mkdir(emptyScope, { mode: 0o700 });
        }
        return { intent, launched: null, handle: null };
      }
      const launched = await launch(intent.attemptId, randomBytes(32).toString("hex"), worker, "read_only", supervisedRoot);
      const handle = await supervisedProcesses.observeReady(launched.receipt, { lease, mode: "read_only" });
      if (retain !== "lost_ready") succeeded(await supervise("handle", brokerTarget.strip().parse(intent),
        retain === "wrong_inode" ? { ...handle, cgroupInode: String(BigInt(handle.cgroupInode) + 1000000n) } : handle));
      return { intent, launched, handle };
    }
    const retained = await superviseAttempt("handle"), lostReady = await superviseAttempt("lost_ready");
    const scope = { jobId, generation: 1 };
    succeeded(await supervise("supervised-quiesce", scope));
    const settled = brokerRegistry.parse(succeeded(await supervise("snapshot")));
    assert.equal(settled.jobs[0]?.phase, "quiesced"); assert.equal(settled.attempts.length, 2);
    for (const attempt of settled.attempts) {
      assert.equal(attempt.phase.kind, "uncertain"); if (attempt.phase.kind !== "uncertain") assert.fail();
      brokerDeath.parse(attempt.phase.death);
      assert.equal(attempt.phase.launch.kind, attempt.attemptId === lostReady.intent.attemptId ? "scoped" : "gated");
    }
    assert.ok(retained.handle && lostReady.handle);
    await supervisedProcesses.proveDeath(retained.handle); await supervisedProcesses.proveDeath(lostReady.handle);
    succeeded(await supervise("supervised-quiesce", scope));
    assert.deepEqual(brokerRegistry.parse(succeeded(await supervise("snapshot"))), settled);
    assert.deepEqual(await supervise("supervised-adopt", adoption), { code: "broker_recovery_required" });
    assert.deepEqual(await supervise("supervised-adopt", { jobId, previousGeneration: 1, adoptionId: randomUUID() }), { code: "broker_recovery_required" });
    lease = brokerWorkspaceLease.parse({ ...originalLease, jobId: otherJob, projectId: 1000001, root: join(pool, ".brokers", otherJob),
      rootInode: String((await stat(join(pool, ".brokers", otherJob))).ino) });
    succeeded(await supervise("supervised-adopt", { jobId: otherJob, previousGeneration: 0, adoptionId: randomUUID() }));
    const broken = await superviseAttempt("wrong_inode"), remaining = await superviseAttempt("lost_ready"), unresolved = await superviseAttempt("no_launch");
    const pendingAttachment = await superviseAttempt("empty_launch");
    assert.deepEqual(await supervise("supervised-terminate", { jobId: otherJob, generation: 1 }), { code: "broker_recovery_required" });
    assert.ok(broken.launched && broken.handle && remaining.launched && remaining.handle);
    assert.equal(await empty(broken.launched.scope), false); assert.ok(await empty(remaining.launched.scope));
    const afterFailure = brokerRegistry.parse(succeeded(await supervise("snapshot")));
    assert.equal(afterFailure.jobs.find(job => job.jobId === otherJob)?.phase, "quiescing");
    const remainingPhase = afterFailure.attempts.find(attempt => attempt.attemptId === remaining.intent.attemptId)?.phase;
    assert.ok(remainingPhase?.kind === "uncertain" && remainingPhase.death && remainingPhase.launch.kind === "scoped");
    const missingPhase = afterFailure.attempts.find(attempt => attempt.attemptId === unresolved.intent.attemptId)?.phase;
    assert.ok(missingPhase?.kind === "uncertain" && missingPhase.death === null && missingPhase.launch.kind === "intent");
    const pendingPhase = afterFailure.attempts.find(attempt => attempt.attemptId === pendingAttachment.intent.attemptId)?.phase;
    assert.ok(pendingPhase?.kind === "uncertain" && pendingPhase.death === null && pendingPhase.launch.kind === "intent");
    assert.deepEqual(await supervise("supervised-quiesce", { jobId: otherJob, generation: 1 }), { code: "broker_recovery_required" });
    assert.deepEqual(await supervise("supervised-adopt", { jobId: randomUUID(), previousGeneration: 0, adoptionId: randomUUID() }), { code: "broker_recovery_required" });
    await supervisedProcesses.terminate(broken.handle);
    assert.equal(peer.child.exitCode, null);
  } finally { lease = originalLease; manager.child.kill("SIGKILL"); await manager.closed; await supervisedProcesses.close(); }
  const workerState = join(root, "worker-state"), workerConfig = join(root, "worker-config.json");
  await mkdir(workerState, { mode: 0o700 });
  await writeFile(workerConfig, JSON.stringify({ directory: workerState, installationId: randomUUID(), instanceId: randomUUID(), policyDigest: "a".repeat(64),
    leases: [lease, brokerWorkspaceLease.parse({ ...lease, jobId: otherJob, projectId: 1000001,
      root: join(pool, ".brokers", otherJob), rootInode: String((await stat(join(pool, ".brokers", otherJob))).ino) })] }), { mode: 0o600 });
  const workerDriver = track(spawn(prefix + "/bin/job-broker-service-launch", [workerState, node, prefix + "/tests/proof/broker-worker-driver.mts", workerConfig], { env: {}, stdio: ["ignore", "pipe", "pipe"] }));
  let workerOutput = "", workerError = "";
  workerDriver.child.stdout?.on("data", bytes => { workerOutput += bytes.toString(); assert.ok(Buffer.byteLength(workerOutput) < 16384 + 12 * pushReadbackPolicy.receiptBytes); });
  workerDriver.child.stderr?.on("data", bytes => { workerError += bytes.toString(); assert.ok(Buffer.byteLength(workerError) < 32768); });
  await workerDriver.closed; assert.equal(workerDriver.child.exitCode, 0, workerError);
  const qualifiedWorker = JSON.parse(workerOutput);
  const parentAttempt = randomUUID(), parentToken = randomBytes(32).toString("hex");
  const parentScope = join(brokerRoot, `crew-attempt-${parentAttempt}`); scopes.push(parentScope);
  const parent = track(spawn(node, [prefix + "/tests/proof/broker-parent-child.mjs", attestation.token], { env: {}, stdio: ["pipe", "pipe", "pipe"] }));
  let parentOutput = "", parentError = "";
  parent.child.stdout?.on("data", bytes => { parentOutput += bytes.toString(); assert.ok(Buffer.byteLength(parentOutput) < 16384); });
  parent.child.stderr?.on("data", bytes => { parentError += bytes.toString(); });
  parent.child.stdin?.write(JSON.stringify({ args: launchArgs(parentAttempt, parentToken, worker).slice(0, 11), lease }) + "\n");
  await until(async () => { assert.equal(parent.child.exitCode, null, parentError); return parentOutput.includes("\n"); });
  const parentReady = z.strictObject({ receipt: brokerLaunchReceipt, handle: brokerHandle }).parse(JSON.parse(parentOutput.trim()));
  parent.child.stdin?.write(JSON.stringify({ mode: "mutation", root, secret: randomBytes(32).toString("hex"), otherJobFile, escape, peerPid: peer.child.pid }) + "\n");
  const parentOutputDirectory = outputFor(parentAttempt);
  await until(async () => { assert.equal(parent.child.exitCode, null, parentError); return exists(join(parentOutputDirectory, "heartbeat")); });
  parent.child.kill("SIGKILL"); await parent.closed;
  await until(async () => { try { await activeProcesses.proveDeath(parentReady.handle); return true; } catch (error) { if (error instanceof Error && error.message === "broker_process_unproven") return false; throw error; } });
  const parentStopped = (await stat(join(parentOutputDirectory, "heartbeat"))).size;
  await delay(100); assert.equal((await stat(join(parentOutputDirectory, "heartbeat"))).size, parentStopped);
  assert.equal(peer.child.exitCode, null);
  const withheld = await launch(randomUUID(),randomBytes(32).toString("hex"));
  const withheldHandle = await processes.observeReady(withheld.receipt, { lease, mode: "mutation" }).catch(async error => {
    process.stderr.write(JSON.stringify({ ready: withheld.receipt, lease, mounts: await readFile(`/proc/${withheld.receipt.childPid}/mountinfo`, "utf8"), error: String(error), cause: String(error.cause) }) + "\n"); throw error;
  });
  assert.equal(await exists(join(withheld.output,"worker.json")),false); withheld.child.stdin?.end(); await withheld.closed;
  assert.ok(withheld.stderr().includes("broker_gate_refused")); assert.ok(await empty(withheld.scope));
  brokerDeath.parse(await processes.proveDeath(withheldHandle));
  assert.equal(await exists(join(withheld.output,"worker.json")),false);
  const unretained = await launch(randomUUID(), randomBytes(32).toString("hex"));
  const discovered = await processes.discoverScope({ attemptId: unretained.receipt.attemptId, cgroupInode: unretained.receipt.cgroupInode });
  const unretainedDeath = brokerDeath.parse(await processes.terminateDiscovered(discovered)); await unretained.closed;
  assert.equal(unretainedDeath.attemptId, discovered.attemptId); assert.ok(unretainedDeath.observedProcesses.length >= 2);
  assert.ok(await empty(unretained.scope));
  const wrongGate = await launch(randomUUID(),randomBytes(32).toString("hex")); wrongGate.child.stdin?.end("invalid-gate\n"); await wrongGate.closed;
  assert.ok(wrongGate.stderr().includes("broker_gate_refused")); assert.ok(await empty(wrongGate.scope));
  const deadlineToken = randomBytes(32).toString("hex"), timed = await launch(randomUUID(), deadlineToken);
  const deadlineHandle = await processes.observeReady(timed.receipt, { lease, mode: "mutation" });
  await assert.rejects(processes.observeReady({ ...timed.receipt, deadlineNs: (BigInt(timed.receipt.deadlineNs) + 1000000000n).toString() }, { lease, mode: "mutation" }), /broker_process_unproven/);
  await assert.rejects(processes.observeReady({ ...timed.receipt, deadlineFd: timed.receipt.deadlineFd + 1000 }, { lease, mode: "mutation" }), /broker_process_unproven/);
  timed.child.stdin?.end(deadlineToken + "\n" + JSON.stringify({ mode: "mutation", root, secret: randomBytes(32).toString("hex"), otherJobFile, escape, peerPid: peer.child.pid }));
  await until(async () => { assert.equal(timed.child.exitCode, null, timed.stderr()); return exists(join(timed.output, "worker.json")); });
  await until(() => exists(join(timed.output, "heartbeat")));
  const expiredGate = await launch(randomUUID(),randomBytes(32).toString("hex"));
  await expiredGate.closed; assert.equal(expiredGate.child.exitCode,76);
  assert.ok(await empty(expiredGate.scope)); assert.equal(await exists(join(expiredGate.output,"worker.json")),false);

  const resourceWorker = prefix + "/tests/proof/broker-resource-entry.cjs";
  for (const mode of ["pids", "cpu", "memory"] satisfies string[]) {
    const token = randomBytes(32).toString("hex"), originalScore = await readFile("/proc/self/oom_score_adj", "utf8");
    await writeFile("/proc/self/oom_score_adj", "-1000");
    let limited: Awaited<ReturnType<typeof launch>>;
    try { limited = await launch(randomUUID(), token, resourceWorker); }
    finally { await writeFile("/proc/self/oom_score_adj", originalScore); }
    const handle = await processes.observeReady(limited.receipt, { lease, mode: "mutation" });
    assert.equal((await readFile(join(limited.scope,"memory.max"),"utf8")).trim(), "536870912");
    assert.equal((await readFile(join(limited.scope,"memory.swap.max"),"utf8")).trim(), "0");
    assert.equal((await readFile(join(limited.scope,"memory.oom.group"),"utf8")).trim(), "1");
    assert.equal((await readFile(join(limited.scope,"pids.max"),"utf8")).trim(), "128");
    assert.equal((await readFile(join(limited.scope,"cpu.max"),"utf8")).trim(), "100000 100000");
    limited.child.stdin?.end(token + "\n" + JSON.stringify({ mode }));
    await until(async () => {
      if (limited.child.exitCode !== null) assert.fail(JSON.stringify({ mode, exit: limited.child.exitCode, stderr: limited.stderr(),
        memory: await readFile(join(limited.scope,"memory.events"),"utf8"), pids: await readFile(join(limited.scope,"pids.events"),"utf8") }));
      return exists(join(limited.output,"resource.json"));
    });
    const terminate = async () => {
      const started = Date.now();
      try { return await activeProcesses.terminate(handle); }
      catch (error) {
        const actors = [];
        for (const identity of [handle.supervisor, handle.worker]) {
          try { actors.push({ identity, stat: await readFile(`/proc/${identity.pid}/stat`, "utf8"), status: await readFile(`/proc/${identity.pid}/status`, "utf8") }); }
          catch (readError) { actors.push({ identity, error: String(readError) }); }
        }
        throw new Error(JSON.stringify({ mode, elapsedMs: Date.now() - started, cause: String(error), detail: error instanceof Error ? String(error.cause) : null,
          members: await readFile(join(limited.scope, "cgroup.procs"), "utf8"), events: await readFile(join(limited.scope, "cgroup.events"), "utf8"), actors }));
      }
    };
    if (mode === "pids") {
      const result = z.strictObject({ mode: z.literal("pids"), limited: z.literal(true), started: z.int().positive() }).parse(JSON.parse(await readFile(join(limited.output,"resource.json"),"utf8")));
      assert.ok(result.started < 128); assert.match(await readFile(join(limited.scope,"pids.events"),"utf8"), /^max [1-9][0-9]*$/m);
      brokerDeath.parse(await terminate()); await limited.closed;
    } else if (mode === "cpu") {
      await until(async () => /^nr_throttled [1-9][0-9]*$/m.test(await readFile(join(limited.scope,"cpu.stat"),"utf8")));
      brokerDeath.parse(await terminate()); await limited.closed;
    } else {
      await limited.closed; assert.equal(limited.child.signalCode, "SIGKILL");
      assert.match(await readFile(join(limited.scope,"memory.events"),"utf8"), /^oom_group_kill [1-9][0-9]*$/m);
      await until(async () => { try { await activeProcesses.proveDeath(handle); return true; } catch (error) { if (error instanceof Error && error.message === "broker_process_unproven") return false; throw error; } });
    }
    assert.ok(await empty(limited.scope)); assert.equal(peer.child.exitCode, null);
    resourceEvidence.push({ mode, exitCode: limited.child.exitCode, signal: limited.child.signalCode,
      pidsEvents: await readFile(join(limited.scope,"pids.events"),"utf8"), cpu: await readFile(join(limited.scope,"cpu.stat"),"utf8"),
      memoryEvents: await readFile(join(limited.scope,"memory.events"),"utf8"), inheritedOomExemptionCleared: true });
  }

  const attemptId = randomUUID(), token = randomBytes(32).toString("hex"), running = await launch(attemptId,token);
  const handle = brokerHandle.parse(await processes.observeReady(running.receipt, { lease, mode: "mutation" }));
  assert.equal(handle.supervisor.pid, running.receipt.pid); assert.equal(handle.worker.pid, running.receipt.childPid);
  assert.equal(handle.attemptId, attemptId); assert.equal(handle.nonce, token);
  await assert.rejects(processes.proveDeath(handle), /broker_process_unproven/);
  await assert.rejects(processes.terminate({ ...handle, cgroupInode: "9999999999999999999" }), /broker_process_unproven/);
  await assert.rejects(processes.observeReady({ ...running.receipt, childPid: peer.child.pid }, { lease, mode: "mutation" }), /broker_process_unproven/);
  const duplicate = track(spawn(binary,launchArgs(attemptId, token, worker),{ env: {}, stdio: ["ignore","pipe","pipe"] }));
  let duplicateError = ""; duplicate.child.stdout?.resume(); duplicate.child.stderr?.on("data",bytes => { duplicateError += bytes.toString(); }); await duplicate.closed;
  assert.ok(duplicateError.includes("broker_attempt_already_exists")); assert.equal(await exists(join(running.output,"worker.json")),false);
  running.child.stdin?.end(token + "\n" + JSON.stringify({ mode: "mutation", root, secret: secret.toString("hex"), otherJobFile, escape, peerPid: peer.child.pid }));
  await until(async () => { assert.equal(running.child.exitCode,null,running.stderr()); return exists(join(running.output,"worker.json")); });
  await until(async () => { assert.equal(running.child.exitCode,null,running.stderr()); return exists(join(running.output,"heartbeat")); });
  const observed = z.strictObject({ credentialRead: z.literal(true), credentialDigest: z.string().regex(/^[a-f0-9]{64}$/),
    ancestorMigrationDenied: z.literal(true), outsideSameUidProcHidden: z.literal(true), pidNamespaceInit: z.literal(true),
    cgroupMountReadonly: z.literal(true), allCapabilitiesDropped: z.literal(true), privateQuotaViews: z.literal(true), readonlyHost: z.literal(true), quotaWriteDenied: z.literal(true), otherJobDenied: z.literal(true), maskedHostCredentials: z.literal(true) }).parse(JSON.parse(await readFile(join(running.output,"worker.json"),"utf8")));
  assert.equal(observed.credentialDigest,createHash("sha256").update(secret).digest("hex"));
  await assert.rejects(processes.observeReady({ ...running.receipt, views: { ...running.receipt.views, workInode: "99999999" } }, { lease, mode: "mutation" }), /broker_process_unproven/);
  await assert.rejects(processes.observeReady(running.receipt, { lease: { ...lease, bytes: lease.bytes * 2 }, mode: "mutation" }), /broker_process_unproven/);
  await assert.rejects(processes.observeReady(running.receipt, { lease, mode: "read_only" }), /broker_process_unproven/);
  const readToken = randomBytes(32).toString("hex"), reader = await launch(randomUUID(), readToken, worker, "read_only");
  const readerHandle = await processes.observeReady(reader.receipt, { lease, mode: "read_only" });
  assert.equal(readerHandle.workspaceLeaseDigest, canonicalDigest(lease));
  for (const field of ["homeInode", "tmpInode", "outputInode"] satisfies Array<keyof typeof handle.views>) assert.notEqual(readerHandle.views[field], handle.views[field]);
  assert.equal(readerHandle.views.workInode, handle.views.workInode);
  reader.child.stdin?.end(readToken + "\n" + JSON.stringify({ mode: "read_only", root, secret: randomBytes(32).toString("hex"), otherJobFile,
    otherAttemptHome: join(lease.root, "home", running.receipt.attemptId, "credential"), escape, peerPid: peer.child.pid }));
  await reader.closed; assert.equal(reader.child.exitCode, 0, reader.stderr());
  assert.equal(await readFile(join(lease.root, "work", "work-canary"), "utf8"), "retained mutation");
  assert.equal(JSON.parse(await readFile(join(reader.output, "worker.json"), "utf8")).readOnlyWorkDenied, true);
  brokerDeath.parse(await processes.proveDeath(readerHandle));
  const first = (await stat(join(running.output,"heartbeat"))).size; await until(async () => (await stat(join(running.output,"heartbeat"))).size > first);
  const members = (await readFile(join(running.scope,"cgroup.procs"),"utf8")).trim().split("\n").map(Number); assert.ok(members.length>=3);
  const inventory = await processes.inventory();
  assert.equal(inventory.find(entry => entry.attemptId === attemptId)?.populated, true);
  const death = brokerDeath.parse(await processes.terminate(handle)); await running.closed; await until(() => empty(running.scope));
  assert.equal(death.attemptId, attemptId); assert.equal(death.cgroupInode, handle.cgroupInode);
  assert.equal(death.bootId, handle.supervisor.bootId); assert.equal(death.observedBy.pid, process.pid);
  brokerDeath.parse(await processes.proveDeath(handle));
  for (const pid of members) await assert.rejects(readFile(`/proc/${pid}/stat`));
  const stopped = (await stat(join(running.output,"heartbeat"))).size; await delay(100); assert.equal((await stat(join(running.output,"heartbeat"))).size,stopped);
  assert.equal(peer.child.exitCode,null,"The separate same-UID process must survive scope termination");
  // No service-side termination is sent to this operation. Its actual native
  // timer must stop PID-namespace init and every detached descendant.
  await timed.closed; assert.equal(timed.child.exitCode, 124, timed.stderr());
  assert.ok(process.hrtime.bigint() >= BigInt(deadlineHandle.deadlineNs));
  await until(async () => { try { await activeProcesses.proveDeath(deadlineHandle); return true; } catch (error) { if (error instanceof Error && error.message === "broker_process_unproven") return false; throw error; } });
  const timedStopped = (await stat(join(timed.output, "heartbeat"))).size;
  await delay(100); assert.equal((await stat(join(timed.output, "heartbeat"))).size, timedStopped);
  assert.ok(await empty(timed.scope)); assert.equal(peer.child.exitCode, null);
  evidence = { brokerProcessScope: "passed", scope: "native-launch-gate-and-whole-cgroup-only", sqlAndCredentialedGitBroker: "not_exercised",
    boundedInventory,
    gateWithheldDidNotExecute: true, incorrectAndExpiredGateRefused: true, replaceableProgramAncestorRefused: true,
    duplicateAttemptRefused: true, outsideSameUidMigrationPositiveControl: true, writableAncestorRefused: true,
    protectedAncestorMigrationDenied: observed.ancestorMigrationDenied, outsideSameUidProcHidden: observed.outsideSameUidProcHidden,
    realHandleIndependentlyObserved: true, productionScopeDeathReceipt: true, liveAndWrongScopeDeathRefused: true, lostReadyScopeTerminatedWithoutFakeHandle: true,
    missingControllerPolicyRefused: true, fixedResourcePolicy: true, inheritedOomExemptionCleared: true, resourceEvidence, actualPidsLimit: true, actualCpuThrottling: true, actualMemoryOomGroupKill: true,
    privateQuotaViews: observed.privateQuotaViews, readonlyHost: observed.readonlyHost, actualSharedQuotaEDQUOT: observed.quotaWriteDenied,
    otherJobDenied: observed.otherJobDenied, maskedHostCredentials: observed.maskedHostCredentials, attemptPrivateHomeTmpOutput: true, readOnlyWorkMutationDenied: true, forgedViewOrQuotaRefused: true,
    allCapabilitiesDropped: observed.allCapabilitiesDropped, readonlyCgroupMount: observed.cgroupMountReadonly,
    pidNamespaceInit: observed.pidNamespaceInit, actualDetachedDoubleForkTerminated: true, fullScopeEmpty: true,
    worker: qualifiedWorker, retainedRegistryAndActualScopes: true, failedCleanupStillTerminatesOtherAttempts: true, absentLaunchRemainsHeld: true, emptyPreReadyScopeRemainsHeld: true, orphanScopeRefusesAdoption: true,
    managerDeathKilledNativeScope: true, wrongParentRefusedBeforeScope: true, nativeHardDeadline: true, forgedDeadlineRefused: true, deadlineEvidence: { deadlineNs: deadlineHandle.deadlineNs, timeoutExitCode: timed.child.exitCode, detachedHeartbeatStopped: true, wholeScopeEmpty: true },
    unrelatedSameUidProcessSurvived: true, noCredentialsBeforeGate: true, inheritedEnvironmentCleared: true, receipt: running.receipt };
} finally {
  await processes?.close();
  for (const scope of scopes) if (await exists(scope)) { await writeFile(join(scope,"cgroup.kill"),"1"); await until(() => empty(scope)); }
  for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await Promise.all(children.map(child => child.closed));
  for (const scope of scopes) if (await exists(scope)) await rmdir(scope);
  if (await exists(escape)) { await until(() => empty(escape)); await rmdir(escape); }
  if (await exists(brokerRoot)) { await until(() => empty(brokerRoot)); await rmdir(brokerRoot); }
  if (await exists(supervisedRoot)) { await until(() => empty(supervisedRoot)); await rmdir(supervisedRoot); }
  if (original) { await chown(join(cgroups,"cgroup.procs"),original.uid,original.gid); await chmod(join(cgroups,"cgroup.procs"),original.mode & 0o7777); }
  if (mounted) command("/bin/umount",[cgroups]);
  if (poolMounted) command("/bin/umount", [pool]);
  if (loopAttached) command("/sbin/losetup", ["-d", "/dev/loop0"]);
  await assert.rejects(readFile("/sys/block/loop0/loop/backing_file"), { code: "ENOENT" });
  assert.equal((await readFile("/proc/self/mountinfo", "utf8")).split("\n").some(line => line.split(" ")[4] === pool), false);
  for (const path of ["/home/crew-scope-canary", "/root/crew-scope-canary", "/run/crew-scope-canary"]) await rm(path, { force: true });
  await rm(root,{ recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ evidence, ownedProcessesReaped: true, ownedCgroupsRemoved: true, ownedCgroupMountRemoved: true, ownedPoolMountRemoved: true, ownedLoopRemoved: true }) + "\n");
