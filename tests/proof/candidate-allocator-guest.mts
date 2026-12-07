import { z } from "zod";
import { watchProofEndpoint,watchProofJobCount } from "./broker-watch-proof-contract.ts";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, chown, copyFile, lstat, mkdir, readFile, readdir, readlink, rename, rm, statfs, symlink, unlink, writeFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { candidateRegistry, candidateServiceCoverage } from "../../src/service/job-candidate-lifecycle.ts";
import { JobWorkspaces } from "../../src/service/job-workspace-client.ts";
import { JobBrokerCandidates } from "../../src/service/job-broker-candidates.ts";
import { workspaceLease, brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { workspaceAllocatorConfig, workspaceAllocatorPolicyDigest } from "../../src/service/job-workspace-allocation.ts";
import { qualifyCheckoutStages } from "./checkout-stage-guest.mts";
import { checkoutStageRecord } from "../../src/service/job-checkout-stage-contract.ts";
import { checkoutStageName } from "../../src/service/job-checkout-contract.ts";
import { qualifyBrokerDispatch } from "./broker-dispatch-guest.mts";
import { qualifyCandidateMaterialization } from "./candidate-materialization-guest.mts";

assert.equal(process.getuid?.(),0); assert.equal(process.versions.node,"24.22.3");
const base = "/var/lib/crew-candidate-allocator-proof", programs = "/opt/crew-candidate-allocator/bin";
const pool = join(base,"pool"), backing = join(base,"backing.img"), state = join(base,"state"), socket = join(base,"api/allocator.sock");
const helper = join(programs,"job-workspace"), launcher = join(programs,"capabilities"), node = join(programs,"node"), configPath = join(base,"config.json");
const command = (file: string,args: string[]) => execFileSync(file,args,{ encoding: "utf8", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }, timeout: 20000, maxBuffer: 1024 * 1024 });
async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 8000;
  while (!await check()) { assert.ok(Date.now() < deadline,"Owned fixture deadline"); await delay(10); }
}
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return false; throw error; } }
function call(path: string,value: unknown, expectedPolicyDigest = workspaceAllocatorPolicyDigest(config)) {
  if (path === "/v1/candidate-control" || path === "/v1/capture-candidate")
    value = { version: 1, expectedPool: { poolUuid: config.pool.uuid, device: config.pool.device, policyDigest: expectedPolicyDigest }, input: value };
  const body = JSON.stringify(value);
  return new Promise<{ status: number | undefined; body: unknown }>((resolve,reject) => {
    const operation = request({ socketPath: socket, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" } },response => {
      const chunks: Buffer[] = []; let bytes = 0;
      response.on("data",(chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) operation.destroy(new Error("Fixture response bound")); else chunks.push(chunk); });
      response.once("error",reject); response.once("aborted",() => reject(new Error("Lost reply")));
      response.once("end",() => { try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (error) { reject(error); } });
    });
    operation.once("error",reject); operation.setTimeout(15000,() => operation.destroy(new Error("Fixture request deadline"))); operation.end(body);
  });
}
const control = async (value: unknown) => {
  const reply = await call("/v1/candidate-control",value);
  if (reply.status !== 200) return reply;
  const coverage = candidateServiceCoverage.parse(reply.body);
  assert.equal(coverage.identity.installationId, config.installationId);
  assert.equal(coverage.identity.poolUuid, config.pool.uuid);
  assert.equal(coverage.identity.device, config.pool.device);
  assert.equal(coverage.identity.policyDigest, workspaceAllocatorPolicyDigest(config));
  assert.equal(coverage.identity.registryId, JSON.parse(await readFile(join(state, "candidates.json"), "utf8")).registryId);
  return { ...reply, body: coverage.registry };
};
let mounted = false, loopAttached = false;
let daemon: { child: ReturnType<typeof spawn>; done: Promise<unknown[]> } | null = null;
let daemonDiagnostics = "";
let config: ReturnType<typeof workspaceAllocatorConfig.parse>;
async function start() {
  const child = spawn(launcher,[helper,"serve",pool,node,"/opt/crew-candidate-allocator/tests/proof/candidate-allocator-server.mts",configPath],
    { detached: true, env: { CREW_CANDIDATE_ALLOCATOR_FIXTURE: "1" }, stdio: ["ignore","pipe","pipe"] });
  const done = once(child,"close"); daemon = { child, done }; let stderr = "", stdout = "";
  child.stdout?.on("data", bytes => { stdout += bytes.toString(); }); child.stderr?.on("data",bytes => { stderr += bytes.toString(); daemonDiagnostics += bytes.toString(); });
  await until(async () => { assert.equal(child.exitCode,null,stderr); return stdout.split("\n").includes('{"allocatorReady":true}'); });
  assert.ok(child.pid);
  const status = await readFile(`/proc/${child.pid}/status`,"utf8");
  assert.match(status,/^NoNewPrivs:\s+1$/m); assert.match(status,/^CapEff:\s+000000000020000b$/m);
  return child.pid;
}
async function stop() {
  if (!daemon) return;
  const { child, done } = daemon; assert.ok(child.pid);
  try { process.kill(-child.pid,"SIGKILL"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
  await done; await assert.rejects(readFile(`/proc/${child.pid}/stat`)); daemon = null;
  if (await exists(socket)) { assert.equal((await lstat(socket)).isSocket(),true); await unlink(socket); }
}
const brokerMode = process.argv[2] === "--broker-workspaces";
const dispatchMode = process.argv.includes("--broker-dispatch");
const retainColdFixture = process.argv.includes("--retain-cold-fixture");
if(retainColdFixture)assert.ok(brokerMode && !dispatchMode);
const sqlFixture = dispatchMode ? z.object({ jobId: z.uuid(), installationId: z.uuid(), adoptionId: z.uuid(),watch:watchProofEndpoint.optional() }).parse(JSON.parse(await readFile("/run/crew-broker-dispatch-owned.json", "utf8"))) : null;
let publicBrokerMount: string | null = null;
let publicBrokerMounted = false;
let brokerEvidence: unknown = null;
let evidence: unknown;
try {
  await mkdir(base,{ mode: 0o700 }); await mkdir(pool); await mkdir(state,{ mode: 0o700 }); await mkdir(join(state,"jobs"),{ mode: 0o700 }); await mkdir(join(base,"api"),{ mode: 0o750 });
  // Actual execution-UID probes need to traverse to their allocated job root.
  // State, credentials and broker roots retain their individual private modes.
  await chmod(base, 0o711);
  await copyFile("/usr/bin/node",node); await chown(node,0,0); await chmod(node,0o555);
  if (!await exists("/usr/sbin/blkid")) await symlink("/sbin/blkid","/usr/sbin/blkid");
  command("/sbin/modprobe",["loop"]); command("/usr/bin/fallocate",["-l","268435456",backing]); await chmod(backing,0o600);
  command("/sbin/losetup",["/dev/loop0",backing]); loopAttached = true;
  await writeFile("/sys/block/loop0/queue/discard_max_bytes","0");
  command("/sbin/mkfs.ext4",["-q","-O","project,quota","-E","quotatype=prjquota","/dev/loop0"]);
  command("/bin/mount",["-t","ext4","-o","nodev,nosuid,prjquota","/dev/loop0",pool]); mounted = true; await chmod(pool,0o711);
  const device = String((await lstat(pool)).dev), poolUuid = command("/usr/sbin/blkid",["-p","-s","UUID","-o","value","/dev/loop0"]).trim();
  config = workspaceAllocatorConfig.parse({ version: brokerMode ? 2 : 1, ...(brokerMode ? { broker: { uid: 2000, gid: 2000 } } : {}), installationId: sqlFixture?.installationId ?? randomUUID(), pool: { path: pool, device, uuid: poolUuid },
    backing: { path: backing, loopDevice: "/dev/loop0", bytes: 268435456 }, stateDirectory: state, helper, serviceDataPath: base,
    execution: { uid: 1000, gid: 1000, writableUid: 65536, writableGid: 65536 },
    limits: { bytes: 8 * 1024 ** 2, inodes: 512, reserveBytes: 64 * 1024 ** 2, reserveInodes: 32, maxJobs: sqlFixture?.watch ? watchProofJobCount+1 : dispatchMode ? 5 : 4, serviceReserveBytes: 64 * 1024 ** 2 } });
  await writeFile(configPath,JSON.stringify(config),{ mode: 0o600 }); await start();
  const peerProbe=`import {request} from 'node:http';
    process.setgroups([]);process.setgid(Number(process.argv[3]));process.setuid(Number(process.argv[2]));
    const call=request({socketPath:process.argv[1],path:'/peer-probe',method:'GET',headers:{'x-crew-uid':'1000'}},response=>{
      response.resume();response.once('end',()=>process.stdout.write(JSON.stringify({status:response.statusCode})));});
    call.once('error',()=>process.exitCode=1);call.end();`;
  const sameGroup=async(uid:number)=>z.strictObject({status:z.int()}).parse(JSON.parse(command(node,["--input-type=module","-e",peerProbe,socket,String(uid),String(config.execution.gid)]))).status;
  assert.equal(await sameGroup(config.execution.uid),404,"The configured execution UID can reach the typed Unix service");
  assert.equal(await sameGroup(3000),403,"A different UID in the permitted socket group cannot spoof its identity with a header");
  const jobId = sqlFixture?.jobId ?? randomUUID(), scope = { jobId, generation: 1 }, adoption = { jobId, previousGeneration: 0, adoptionId: sqlFixture?.adoptionId ?? randomUUID() };
  const beforeWrongPool = await readFile(join(state, "registry.json"));
  assert.equal((await call("/v1/candidate-control", { action: "adopt", adoption }, "0".repeat(64))).status, 503);
  assert.deepEqual(await readFile(join(state, "registry.json")), beforeWrongPool);
  assert.equal(await exists(join(state, "candidates.json")), false, "Wrong-pool admission cannot initialize or mutate the candidate registry");
  const provisioningConfiguration = { socket, poolPath: pool, poolUuid, device, policyDigest: workspaceAllocatorPolicyDigest(config),
    executionGid: config.execution.gid, writableUid: config.execution.writableUid, writableGid: config.execution.writableGid };
  await assert.rejects(new JobWorkspaces({ ...provisioningConfiguration, policyDigest: "0".repeat(64) }).provisionCandidates(), /host_unqualified/);
  assert.equal(await exists(join(state, "candidates.json")), false);
  const provisioningClient = new JobWorkspaces(provisioningConfiguration), provisionedIdentity = await provisioningClient.provisionCandidates();
  const provisionedBytes = await readFile(join(state, "candidates.json"));
  assert.deepEqual(await provisioningClient.provisionCandidates(), provisionedIdentity);
  assert.deepEqual(await readFile(join(state, "candidates.json")), provisionedBytes, "Repeated provisioning cannot rewrite the retained registry");
  assert.equal(JSON.parse(await readFile(join(state, "registry.json"), "utf8")).nextProjectId, 1000000);
  assert.equal((await control({ action: "adopt", adoption })).status,200);
  assert.equal(JSON.parse(await readFile(join(state,"registry.json"),"utf8")).nextProjectId,1000000,"Fencing must not reserve workspace capacity");
  const beforeMissingInspection = await readFile(join(state, "registry.json"));
  assert.deepEqual(await call(`/v1/workspaces/${jobId}/inspect`, {}), { status: 503, body: { code: "workspace_not_found" } });
  assert.deepEqual(await readFile(join(state, "registry.json")), beforeMissingInspection);
  assert.equal(await exists(join(pool, jobId)), false);
  const allocated = await call(`/v1/workspaces/${jobId}`,{}); assert.equal(allocated.status,200, JSON.stringify({ body: allocated.body, daemon: daemonDiagnostics }));
  const allocatedLease = workspaceLease.parse(allocated.body);
  const root = join(pool,jobId), source = join(root,"workspace/private"), bytes = Buffer.alloc(1024 ** 2,0x79);
  const jobFree = await statfs(root,{ bigint: true }), poolFree = await statfs(pool,{ bigint: true });
  assert.ok(jobFree.bavail * jobFree.bsize < 64n * 1024n ** 2n); assert.ok(poolFree.bavail * poolFree.bsize > 64n * 1024n ** 2n);
  await writeFile(source,bytes,{ mode: 0o600 }); await chown(source,65536,65536); await chmod(source,0);
  const projectProbe = z.strictObject({ originalProjectId: z.int().positive(), fileProjectId: z.int().nonnegative(),
    flagChanged: z.boolean(), flagErrno: z.int(), projectChanged: z.boolean(), projectErrno: z.int() });
  const unguardedProjectOwner = projectProbe.parse(JSON.parse(command(join(programs, "project-quota-owner-probe"), [join(root, "workspace")])));
  assert.equal(unguardedProjectOwner.projectChanged, true); assert.equal(unguardedProjectOwner.fileProjectId, 0);
  const projectOwnerProbe = projectProbe.parse(JSON.parse(command(join(programs, "project-quota-owner-probe"), [join(root, "workspace"), "--guarded"])));
  assert.equal(projectOwnerProbe.projectChanged, false, JSON.stringify(projectOwnerProbe)); assert.equal(projectOwnerProbe.flagChanged, false);
  assert.equal(projectOwnerProbe.fileProjectId, projectOwnerProbe.originalProjectId, JSON.stringify(projectOwnerProbe));
  if (brokerMode) {
    const client = new JobWorkspaces({ socket, poolPath: pool, poolUuid, device, policyDigest: allocatedLease.policyDigest,
      executionGid: 1000, writableUid: 65536, writableGid: 65536 });
    const missingBrokerJob = randomUUID(), registryBeforeInspection = await readFile(join(state, "registry.json"));
    await assert.rejects(client.inspectBroker(missingBrokerJob));
    await assert.rejects(client.inspectBroker(jobId));
    assert.equal(await exists(join(pool, missingBrokerJob)), false);
    assert.equal(await exists(join(pool, ".brokers", jobId)), false);
    assert.deepEqual(await readFile(join(state, "registry.json")), registryBeforeInspection);
    const broker = await client.allocateBroker(jobId);
    assert.equal(broker.projectId, allocatedLease.projectId); assert.equal(broker.bytes, allocatedLease.bytes);
    assert.equal(broker.credentialUid, 2000); assert.equal(broker.credentialGid, 2000);
    assert.equal((await lstat(broker.root)).uid, 0); assert.equal((await lstat(broker.root)).mode & 0o7777, 0o700);
    for (const name of ["work", "home", "tmp", "output"]) {
      const metadata = await lstat(join(broker.root, name)); assert.equal(metadata.uid, 2000); assert.equal(metadata.gid, 2000); assert.equal(metadata.mode & 0o7777, 0o700);
    }
    assert.deepEqual(await client.allocateBroker(jobId), broker);
    assert.deepEqual(await client.inspectBroker(jobId), broker);
    assert.equal((await call(`/v1/broker-workspaces/${jobId}`, { credentialUid: 0, root: "/" })).status, 400);
    await rename(join(broker.root, "work"), join(broker.root, "work.saved"));
    try {
      await assert.rejects(client.allocateBroker(jobId)); assert.equal(await exists(join(broker.root, "work")), false);
      await assert.rejects(client.inspectBroker(jobId)); assert.equal(await exists(join(broker.root, "work")), false);
    } finally { await rename(join(broker.root, "work.saved"), join(broker.root, "work")); }
    publicBrokerMount = "/tmp/crew-broker-workspace-" + randomUUID(); await mkdir(publicBrokerMount, { mode: 0o755 });
    command("/bin/mount", ["--bind", join(broker.root, "work"), publicBrokerMount]); publicBrokerMounted = true;
    const writer = spawn(node, ["-e", `const fs=require('node:fs/promises');const file=${JSON.stringify(publicBrokerMount + "/quota-write")};(async()=>{let error=null;try{await fs.writeFile(file,Buffer.alloc(9*1024**2,7));}catch(value){error=value;}finally{await fs.unlink(file).catch(()=>{});}if(error?.errno!==-122)throw new Error('Expected kernel quota refusal: '+String(error));process.stdout.write(JSON.stringify({uid:process.getuid(),errno:error.errno}));})().catch(error=>{process.stderr.write(String(error));process.exitCode=1;})`],
      { uid: 2000, gid: 2000, env: {}, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", diagnostics = ""; writer.stdout?.on("data", bytes => { output += bytes.toString(); }); writer.stderr?.on("data", bytes => { diagnostics += bytes.toString(); });
    const [code] = await once(writer, "close"); assert.equal(code, 0, diagnostics);
    z.strictObject({ uid: z.literal(2000), errno: z.literal(-122) }).parse(JSON.parse(output));
    command("/bin/umount", [publicBrokerMount]); publicBrokerMounted = false; await rm(publicBrokerMount, { recursive: true }); publicBrokerMount = null;
    brokerEvidence = { lease: broker, sharedProjectAndBudget: true, exactPrivateRootAndCredentialOwnership: true,
      kernelBrokerWriteEDQUOT: true, clientUid: 2000, missingKnownViewRefused: true, repeatedAllocationSameLease: true, inputCannotSelectUidOrPath: true,
      readOnlyInspectionDidNotAllocate: true, readOnlyInspectionSameLease: true, readOnlyInspectionDidNotRepairMissingView: true };
  } else {
    assert.equal((await call(`/v1/broker-workspaces/${jobId}`, {})).status, 503);
  }
  const parent = prepareCandidateTree({ format: "sha1", entries: [] });
  const capture = { ...scope, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(), bindingRevision: 1,
    parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree, format: "sha1", tracked: [], newPaths: ["private"] };
  const observed = join(state,"observed"), pauseHelper = join(programs,"pause-helper");
  await writeFile(pauseHelper,`#!/bin/sh
set -eu
if [ "$1" = verify-candidates ];then
 ${helper} "$@" > ${state}/readback.json
 printf ready > ${observed}
 while :;do sleep 1;done
fi
exec ${helper} "$@"
`,{ mode: 0o555 });
  await stop(); await writeFile(configPath,JSON.stringify({ ...config, helper: pauseHelper }),{ mode: 0o600 }); const originalPid = await start();
  const pending = call("/v1/capture-candidate",capture).then(value => ({ lost: false, value }),() => ({ lost: true }));
  await until(() => exists(observed));
  const intent = JSON.parse(await readFile(join(state,"candidates.json"),"utf8")).jobs[0].attempts[0]; assert.equal(intent.phase.kind,"intent");
  let sealReturned = false;
  const pendingSeal = control({ action: "seal", scope }).finally(() => { sealReturned = true; }).catch(() => null);
  await delay(50); assert.equal(sealReturned,false,"Seal must wait for the active capture callback");
  await stop(); assert.equal((await pending).lost,true); await pendingSeal;
  await writeFile(source,"Later mutable workspace");
  await writeFile(configPath,JSON.stringify(config),{ mode: 0o600 }); const successorPid = await start(); assert.notEqual(successorPid,originalPid);
  const reconciled = await control({ action: "status", scope }); assert.equal(reconciled.status,200);
  const registry = candidateRegistry.parse(reconciled.body), attempt = registry.attempts[0];
  assert.equal(attempt.phase.kind,"completed",JSON.stringify({ attempt, beforeCrash: JSON.parse(await readFile(join(state,"readback.json"),"utf8")) }));
  assert.ok(attempt.phase.kind === "completed"); assert.equal(attempt.phase.settlement.noActiveCopy,true);
  assert.equal(attempt.phase.settlement.actor.pid,originalPid); assert.equal(attempt.phase.settlement.observedBy.pid,successorPid);
  const manifest = candidateManifest.parse(JSON.parse(await readFile(join(root,"candidates",`${capture.candidateId}.json`),"utf8")));
  assert.deepEqual(await readFile(join(root,"candidates/objects",manifest.entries[0].digest)),bytes);
  assert.equal((await lstat(source)).mode & 0o7777,0); assert.equal((await lstat(source)).uid,65536);
  assert.deepEqual((await call("/v1/capture-candidate",capture)).body,attempt);
  const client = new JobWorkspaces({ socket, poolPath: pool, poolUuid, device, policyDigest: allocatedLease.policyDigest,
    executionGid: 1000, writableUid: 65536, writableGid: 65536 });
  const candidates = new JobBrokerCandidates({ workspaces: client, configuration: { installationId: config.installationId, executionUid: 1000 } });
  const temporary = join(root, "candidates", `.candidate-${randomUUID()}`);
  await writeFile(temporary, "Owned unfinished write must remain", { mode: 0o600 });
  async function pinnedCandidateDescriptors() {
    const links = await Promise.allSettled((await readdir("/proc/self/fd")).map(fd => readlink(`/proc/self/fd/${fd}`)));
    return links.filter(result => result.status === "fulfilled" && (result.value === root || result.value.startsWith(root + "/candidates"))).length;
  }
  assert.equal(await pinnedCandidateDescriptors(), 0);
  const cancellation = new AbortController(), retained = await candidates.open(attempt.phase.receipt, cancellation.signal);
  const altered = retained.manifest; altered.entries[0].digest = "0".repeat(64);
  assert.deepEqual(retained.manifest, manifest, "Callers cannot change the selected manifest");
  const streamed: Buffer[] = []; for await (const chunk of retained.blobs()) streamed.push(chunk);
  assert.equal(streamed.length, 16); assert.deepEqual(Buffer.concat(streamed), bytes);
  const paused = retained.blobs(); assert.equal((await paused.next()).done, false);
  assert.equal(await pinnedCandidateDescriptors(), 4);
  const closing = retained.close(); assert.equal(retained.close(), closing); await closing;
  assert.equal(await pinnedCandidateDescriptors(), 0);
  assert.equal((await paused.next()).done, true); assert.throws(() => retained.blobs());
  const aborted = new AbortController(), reading = await candidates.open(attempt.phase.receipt, aborted.signal), reader = reading.blobs();
  assert.equal((await reader.next()).done, false); aborted.abort(); await assert.rejects(reader.next()); await reading.close();
  assert.equal(await pinnedCandidateDescriptors(), 0);
  const manifestPath = join(root, "candidates", `${capture.candidateId}.json`), blobPath = join(root, "candidates/objects", manifest.entries[0].digest);
  for (const path of [manifestPath, blobPath]) {
    await rename(path, `${path}.saved`);
    try {
      if (path === manifestPath) await assert.rejects(candidates.open(attempt.phase.receipt, new AbortController().signal));
      else {
        const missing = await candidates.open(attempt.phase.receipt, new AbortController().signal);
        try { await assert.rejects(async () => { for await (const _chunk of missing.blobs()) {} }); } finally { await missing.close(); }
      }
      assert.equal(await exists(path), false);
    } finally { await rename(`${path}.saved`, path); }
  }
  assert.equal(await readFile(temporary, "utf8"), "Owned unfinished write must remain"); await unlink(temporary);
  const brokerCandidateRead = { immutableOriginalBytes: true, noWriterCleanup: true, missingArtifactsHeld: true, cancelledReaderClosed: true, missingInspectionDidNotAllocate: true };
  const materializedSource = await candidates.open(attempt.phase.receipt, AbortSignal.timeout(30000));
  let materialization;
  try { materialization = await qualifyCandidateMaterialization({ source: materializedSource, receipt: attempt.phase.receipt, lease: allocatedLease, helper, node }); }
  finally { await materializedSource.close(); }
  const brokerDispatch = dispatchMode ? await qualifyBrokerDispatch(client.config, attempt.phase.receipt) : null;
  const checkoutStages = brokerMode ? await qualifyCheckoutStages({ client, lease: allocatedLease, scope: { ...scope, adoptionId: adoption.adoptionId }, state, helper, programs,
    async restart(replacement) { await stop(); await writeFile(configPath, JSON.stringify(replacement ? { ...config, helper: replacement } : config), { mode: 0o600 }); return start(); } }) : null;
  if (checkoutStages) {
    for (const event of ["crew.allocator.checkout_stage_prepared", "crew.allocator.checkout_stage_uncertain"]) {
      await until(async () => daemonDiagnostics.split("\n").some(line => line.includes(`"event":"${event}"`) && line.includes(`"jobId":"${jobId}"`)));
    }
  }
  const sealedJobId = randomUUID(), sealedScope = { jobId: sealedJobId, generation: 1 };
  assert.equal((await control({ action: "adopt", adoption: { jobId: sealedJobId, previousGeneration: 0, adoptionId: randomUUID() } })).status, 200);
  assert.equal((await control({ action: "seal", scope: sealedScope })).status, 200);
  const beforeLateCapture = await readFile(join(state, "registry.json")), beforeLateCaptures = await readFile(join(state, "candidates.json"));
  const late = await call("/v1/capture-candidate", { ...capture, ...sealedScope, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID() });
  assert.equal(late.status, 409);
  const lateSnapshotId = randomUUID();
  assert.deepEqual(await call(`/v1/workspaces/${sealedJobId}/snapshots/${lateSnapshotId}`, { generation: 1 }),
    { status: 503, body: { code: "allocator_recovery_required" } });
  assert.equal(await exists(join(state, `workspace-snapshot-${lateSnapshotId}.json`)), false);
  assert.deepEqual(await readFile(join(state, "registry.json")), beforeLateCapture, "A request arriving after seal cannot reserve quota");
  assert.deepEqual(await readFile(join(state, "candidates.json")), beforeLateCaptures);
  assert.equal(await exists(join(pool, sealedJobId)), false);
  assert.equal(await exists(join(state, "jobs", sealedJobId + ".json")), false);
  const projectReadback = JSON.parse(command(helper,["verify-candidates",pool,device,jobId,"1000000"])); assert.equal(projectReadback.projectQuota,true);
  assert.equal((await control({ action: "acknowledge", acknowledgment: { ...scope, candidateId: capture.candidateId, operationId: capture.operationId,
    attemptId: capture.attemptId, receiptDigest: canonicalDigest(attempt.phase.receipt) } })).status,200);
  assert.equal((await control({ action: "seal", scope })).status,200);
  assert.equal(candidateRegistry.parse((await control({ action: "adopt", adoption })).body).authority?.phase,"quiesced");
  assert.equal((await call("/v1/capture-candidate",{ ...capture, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID() })).status,409);
  const successorAdoption = { jobId, previousGeneration: 1, adoptionId: randomUUID() };
  assert.equal((await control({ action: "adopt", adoption: successorAdoption })).status,200);
  if (checkoutStages) {
    const journal = join(state, "jobs", jobId + ".json"), original = await readFile(journal);
    const savedStages = z.object({ checkouts: z.array(checkoutStageRecord) }).parse(JSON.parse(original.toString()));
    const stage = savedStages.checkouts.find(stage => stage.phase.kind === "ready"); assert.ok(stage); assert.ok(stage.phase.kind === "ready");
    const observer = { jobId, generation: 2, adoptionId: successorAdoption.adoptionId };
    const historical = await client.inspectCheckoutStage(stage.request, observer);
    assert.deepEqual(historical, { kind: "retained", request: stage.request, receipt: stage.phase.receipt });
    await assert.rejects(client.prepareCheckoutStage(stage.request));
    await assert.rejects(client.inspectCheckoutStage({ ...stage.request, generation: 2 }, observer));
    await assert.rejects(client.inspectCheckoutStage(stage.request, { ...observer, adoptionId: randomUUID() }));
    assert.deepEqual(await readFile(journal), original); assert.equal(await exists(join(root, checkoutStageName(stage.request.attemptId))), false);
  }
  const snapshotId = randomUUID(), activeSnapshot = await call(`/v1/workspaces/${jobId}/snapshots/${snapshotId}`, { generation: 2 });
  assert.equal(activeSnapshot.status, 200);
  const snapshot = z.object({ jobId: z.uuid(), generation: z.int(), captureId: z.uuid(), treeDigest: z.string().regex(/^[a-f0-9]{64}$/) }).parse(activeSnapshot.body);
  assert.equal(snapshot.jobId, jobId); assert.equal(snapshot.generation, 2); assert.equal(snapshot.captureId, snapshotId);
  const originalTarget = { ...scope, operationId: capture.operationId, attemptId: capture.attemptId, candidateId: capture.candidateId };
  const beforeOriginalRead = await readFile(join(state, "candidates.json"));
  const originalRead = await client.controlCandidates({ action: "inspect", target: originalTarget });
  assert.equal(originalRead.registry.authority?.generation, 2);
  assert.equal(originalRead.registry.attempts.find(value => value.attemptId === capture.attemptId)?.phase.kind, "retired");
  await assert.rejects(client.controlCandidates({ action: "inspect", target: { ...originalTarget, generation: 2 } }), /host_unqualified/);
  await assert.rejects(client.controlCandidates({ action: "inspect", target: { ...originalTarget, candidateId: randomUUID() } }), /host_unqualified/);
  assert.deepEqual(await readFile(join(state, "candidates.json")), beforeOriginalRead, "Historical inspection cannot alter the current authority or record");
  const originalAck = await client.controlCandidates({ action: "acknowledge", acknowledgment: { ...originalTarget, receiptDigest: canonicalDigest(attempt.phase.receipt) } });
  assert.equal(originalAck.registry.authority?.generation, 2);
  await writeFile(source,Buffer.alloc(6 * 1024 ** 2,0x71));
  const quotaBefore = JSON.parse(command(helper,["usage",pool,device,"1000000"])); assert.ok(quotaBefore.spaceBytes < 8 * 1024 ** 2);
  const capacity = await call("/v1/capture-candidate",{ ...capture, generation: 2, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID() });
  assert.equal(capacity.status,200);
  const capacityState = candidateRegistry.parse((await control({ action: "status", scope: { ...scope, generation: 2 } })).body);
  assert.equal(capacityState.attempts[1].phase.kind,"uncertain");
  assert.ok(constants.errno.EDQUOT > 0);
  const quotaError = new RegExp('"errno":' + String(-constants.errno.EDQUOT) + '[},]');
  try { await until(async () => quotaError.test(daemonDiagnostics)); }
  catch { throw new Error(`Expected actual retained-blob quota refusal: ${daemonDiagnostics}`); }
  const quotaAfter = JSON.parse(command(helper,["usage",pool,device,"1000000"])); assert.ok(quotaAfter.spaceBytes <= quotaAfter.hardBytes);
  await rename(join(state,"candidates.json"),join(state,"candidates.saved"));
  try {
    assert.equal((await control({ action: "status", scope: { ...scope, generation: 2 } })).status,503);
    await assert.rejects(provisioningClient.provisionCandidates(), /host_unqualified/);
    assert.equal(await exists(join(state, "candidates.json")), false, "Provisioning cannot replace a lost retained registry");
  }
  finally { await rename(join(state,"candidates.saved"),join(state,"candidates.json")); }
  evidence = { privilegedCandidateAllocator: "passed", scope: "actual-allocator-and-private-unix-api", node: process.versions.node,
    kernelPeerCredentials: true,sameGroupOtherUidDenied:true,identityHeaderSpoofDenied:true,
    productionSystemdDockerStack: "not_exercised", noNewPrivilegesAndProductionCapabilityBound: true, materialization,
    kernelProjectQuota: true, brokerEvidence, brokerCandidateRead, brokerDispatch, checkoutStages: checkoutStages ? { ...checkoutStages, historicalInspectionAfterAdoption: true } : null, unguardedProjectOwner, projectOwnerProbe, actualRetainedBlobEDQUOT: true, quotaWriteErrno: -constants.errno.EDQUOT,
    poolReserveUsesFilesystemView: true, projectAvailableBytes: String(jobFree.bavail * jobFree.bsize),
    poolAvailableBytes: String(poolFree.bavail * poolFree.bsize), projectReadback, quotaBefore, quotaAfter, quotaRefusesDuplicateRetainedBytes: true,
    sameBootDaemonDeathAndLostReplyRecovered: true, pendingSealWaitedForCallback: true, immutablePrivateZeroPermissionBytes: true,
    sourcePermissionsUnchanged: true, staleFirstDispatchRefused: true, sealedAdoptionCannotReactivate: true, missingRegistryHeld: true,
    candidateProvisioningStable: true, candidateProvisioningMissingMarkerHeld: true, lateCaptureDidNotAllocate: true, lateSnapshotDidNotAllocate: true, activeSnapshotGuarded: true,
    originalCaptureReadableAndAcknowledgedAfterAdoption: true, attempt };
  if(retainColdFixture) {
    const broker=brokerWorkspaceLease.parse(z.object({lease:brokerWorkspaceLease}).parse(brokerEvidence).lease);
    await writeFile(join(base,"cold.json"),JSON.stringify({config,jobId,workspace:allocatedLease,broker,
      privateDigest:createHash("sha256").update(await readFile(source)).digest("hex"),
      bootId:(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),stateInode:String((await lstat(state)).ino)}),{mode:0o600,flag:'wx'});
  }
} finally {
  if (publicBrokerMount) { if (publicBrokerMounted) command("/bin/umount", [publicBrokerMount]); await rm(publicBrokerMount, { recursive: true, force: true }); }
  await stop();
  if (mounted) command("/bin/umount",[pool]);
  if (loopAttached) command("/sbin/losetup",["-d","/dev/loop0"]);
  if(!retainColdFixture)await rm(base,{ recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ evidence, ownedDaemonReaped: true, ownedPoolUnmountedAndLoopDetached: true }) + "\n");
