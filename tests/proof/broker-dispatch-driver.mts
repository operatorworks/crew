import { sourceOperationTarget } from "../../src/service/job-operation-observation-contract.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, chown, lstat, mkdir, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";
import { JobBrokerClient, BrokerClientRefused } from "../../src/service/job-broker-client.ts";
import { openJobBroker, readJobBrokerConfiguration, jobBrokerServer } from "../../src/service/job-broker-service.ts";
import { JobWorkspaces, workspaceClientConfiguration } from "../../src/service/job-workspace-client.ts";
import { JobEffects } from "../../src/service/job-effects.ts";
import { runtimeCoverage } from "../../src/service/job-runtime-api-contract.ts";
import { runtimeAdoption } from "../../src/service/job-runtime-state.ts";
import { brokerDispatchConfiguration } from "../../src/service/job-broker-program-contract.ts";
import { brokerIntent, brokerTarget, brokerPrepared } from "../../src/service/job-broker-contract.ts";
import { candidateReceipt } from "../../src/service/job-candidate-contract.ts";
import { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerApiRequest } from "../../src/service/job-broker-api-contract.ts";
import { brokerCallPolicy } from "../../src/service/job-broker-calls.ts";
import { brokerLaunchReceipt } from "../../src/service/job-broker-launch-contract.ts";
import { qualifyBrokerArtifacts } from "./broker-artifacts-guest.mts";
import { checkoutSourceSelection } from "../../src/service/job-checkout-source-contract.ts";
import { candidateSourceBytes } from "../../src/service/job-candidate-stream.ts";
import { syntheticPushReadback } from "../service/job-push-readback-fixture.ts";
import { pushReadPermission, pushReadPermissionTarget } from "../../src/service/job-publication-readback-contract.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";

assert.equal(process.getuid?.(), 0); assert.equal(process.argv[2], "--config");
assert.equal(process.argv[1], "/opt/crew-candidate-allocator/tests/proof/broker-dispatch-driver.mts");
const positiveScope=z.strictObject({jobId:z.uuid(),generation:z.literal(1),adoptionId:z.uuid(),endpoint:z.url(),token:z.string().min(1)});
const journalEndpoint = positiveScope.omit({ generation: true, adoptionId: true });
const sql = z.object({ connectionString: z.string(), installationId: z.uuid(), instanceId: z.uuid(), ownerId: z.string(), jobId: z.uuid(), generation: z.literal(1), adoptionId:z.uuid(), refused:positiveScope,facade:positiveScope,positive:journalEndpoint,positiveFetch:journalEndpoint,
  diagnostic:z.strictObject({ownerId:z.string(),jobId:z.uuid(),generation:z.literal(1),operationId:z.uuid(),attemptId:z.uuid()}) });
const sshSource=z.strictObject({kind:z.literal("ssh_files"),identityFile:z.string(),knownHostsFile:z.string(),ownerUid:z.literal(1000)});
const config = z.strictObject({ sql, ssh:sshSource, directory: z.string(), executionUid: z.literal(1000), credentialsFile: z.string(), workspaces: workspaceClientConfiguration, shutdownOnly: z.literal(true).optional(),
  dispatch: brokerDispatchConfiguration, lease: brokerWorkspaceLease, candidate: candidateReceipt }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const servicePath = join(dirname(config.directory), "broker-service-config.json"), socketParent = "/var/lib/crew-broker-api-proof";
await mkdir(socketParent, { mode: 0o700, recursive: true });
await writeFile(servicePath, JSON.stringify({ version: 1, installationId: config.sql.installationId, instanceId: config.sql.instanceId,
  directory: config.directory, databaseUrl: config.sql.connectionString, executionUid: config.executionUid, workspaces: config.workspaces,
  credentials: { credentialUid: 2000, github: { kind: "gh_hosts_file", path: config.credentialsFile, ownerUid: 1000, account: "fixture" }, ssh: config.ssh },
  dispatch: config.dispatch, api: { socket: socketParent + "/broker.sock", clientGid: 4000 } }), { mode: 0o600 });
await chmod(servicePath, 0o640); await assert.rejects(readJobBrokerConfiguration(servicePath), /broker_recovery_required/); await chmod(servicePath, 0o600);
const serviceConfig = await readJobBrokerConfiguration(servicePath);
// Exercise graceful shutdown with multiple adopted jobs and the actual locked
// registry. Inventory must not race another cleanup owned by the same shutdown.
const opened = await openJobBroker(serviceConfig);
if (config.shutdownOnly) {
  const cleanupJobs: string[] = [];
  for (let i = 0; i < 8; i++) {
    const jobId = randomUUID(); cleanupJobs.push(jobId);
    await opened.broker.adopt({ jobId, previousGeneration: 0, adoptionId: randomUUID() });
  }
  await opened.close();
  assert.ok((await opened.state.snapshot()).jobs.every(job => cleanupJobs.includes(job.jobId) && job.phase === "quiescing"));
  process.stdout.write('{"gracefulMultiJobShutdown":true}\n'); process.exit(0);
}
const server = await jobBrokerServer(opened.broker, opened.api, [4000]), broker = new JobBrokerClient(opened.api);
const pool = new Pool({ connectionString: config.sql.connectionString, application_name: "crew-broker-start-fixture", max: 4, connectionTimeoutMillis: 5000, query_timeout: 10000 });
const allocator = new JobWorkspaces(config.workspaces);
async function until(check: () => Promise<boolean>) {
  for (let tries = 0; ; tries++) {
    try { if (await check()) return; } catch (error) { if (!(error instanceof BrokerClientRefused && error.code === "broker_recovery_required")) throw error; }
    assert.ok(tries < 1000, "Owned dispatcher deadline"); await delay(10);
  }
}
async function candidateDescriptors() {
  const links = await Promise.allSettled((await readdir("/proc/self/fd")).map(fd => readlink(`/proc/self/fd/${fd}`)));
  return links.filter(link => link.status === "fulfilled" && (link.value === join(config.workspaces.poolPath, config.sql.jobId) || link.value.includes("/candidates"))).length;
}
async function refusedJournal(scope: z.infer<typeof positiveScope>, action: string, value: object) {
  const response = await fetch(scope.endpoint, { method: "POST", headers: { Authorization: `Bearer ${scope.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...value }), signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200); return response.json();
}
function intent(commit: boolean) {
  const author = { name: "Owned dispatch fixture", email: "fixture@example.invalid", unixSeconds: 1700000000 };
  const prepared = brokerPrepared.parse({ version: 1, backend: "broker", kind: commit ? "commit_candidate" : "read_github_issue", descriptorDigest: "e".repeat(64),
    bindingRevision: 1, authorizationDigest: "f".repeat(64), workspaceLeaseDigest: canonicalDigest(config.lease), recipe: commit ? {
      kind: "commit", candidate: config.candidate, plan: { format: config.candidate.gitTree.format, tree: config.candidate.gitTree, parent: null, author, committer: author, message: "Must remain gated" } } : {
      kind: "read_issue", plan: { repository: { host: "github.com", owner: "fixture", name: "repository" }, number: 1 } } });
  return brokerIntent.parse({
    ownerId: config.sql.ownerId, jobId: config.sql.jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(),
    backend: "broker", inputDigest: "a".repeat(64), preparedDigest: canonicalDigest(prepared), prepared });
}
let evidence: unknown;
let stopPromise: Promise<void> | null = null;
const stopTransport = () => stopPromise ??= server.stop();
let orphan: ReturnType<typeof spawn> | null = null, orphanClosed: Promise<unknown[]> | null = null, shutdownHeld = false;
try {
  await assert.rejects(jobBrokerServer(opened.broker, opened.api), /broker_busy/);
  const original = await opened.state.snapshot(), alien = new JobBrokerClient({ ...opened.api, identity: { ...opened.api.identity, instanceId: randomUUID() } });
  const historyTarget = sourceOperationTarget.parse({ backend: "runtime", input: { version: "legacy_runtime", ownerId: "owned-fixture",
    jobId: config.sql.jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), inputDigest: "a".repeat(64) } });
  assert.deepEqual(await broker.history.operation(historyTarget), { kind: "current" });
  await assert.rejects(alien.history.operation(historyTarget), error => error instanceof BrokerClientRefused && error.code === "broker_conflict");
  await assert.rejects(alien.adopt({ jobId: randomUUID(), previousGeneration: 0, adoptionId: randomUUID() }), error => error instanceof BrokerClientRefused && error.code === "broker_conflict");
  assert.deepEqual(await opened.state.snapshot(), original, "A wrong service epoch must be rejected before changing authority");
  const adoptionId = config.sql.adoptionId, adopted = await broker.adopt({ jobId: config.sql.jobId, previousGeneration: 0, adoptionId }); assert.equal(adopted.generation, 1);
  const before = await lstat(config.credentialsFile, { bigint: true });
  const sshBefore=await Promise.all([config.ssh.identityFile,config.ssh.knownHostsFile].map(path=>lstat(path,{bigint:true})));
  async function sshSourcesUnloaded() {
    const now=await Promise.all([config.ssh.identityFile,config.ssh.knownHostsFile].map(path=>lstat(path,{bigint:true})));
    assert.deepEqual(now.map(info=>info.atimeNs),sshBefore.map(info=>info.atimeNs));
  }
  // A syntactically valid permission is insufficient. Both actual Unix API
  // calls must refuse an identifier absent from SQL/Root, without a child.
  const missingPermission = syntheticPushReadback().permission;
  const missingTarget = pushReadPermissionTarget(missingPermission);
  const beforeMissing = await broker.inventory();
  await assert.rejects(broker.readDispatch(missingPermission), BrokerClientRefused);
  await assert.rejects(broker.readStatus(missingTarget), BrokerClientRefused);
  await assert.rejects(broker.readRetire(missingTarget), BrokerClientRefused);
  await assert.rejects(broker.inspectPublicationScope(missingPermission.original), BrokerClientRefused);
  await until(async () => !(await broker.inventory()).remoteReads?.length);
  const afterMissing = await broker.inventory();
  assert.deepEqual(afterMissing.registry, beforeMissing.registry);
  assert.deepEqual(afterMissing.scopes, beforeMissing.scopes);
  assert.deepEqual(afterMissing.readRetirements, beforeMissing.readRetirements, "A missing target cannot manufacture pending physical cleanup");
  await sshSourcesUnloaded();
  assert.equal((await lstat(config.credentialsFile, { bigint: true })).atimeNs, before.atimeNs);
  const workspace = await broker.prepareWorkspace({ jobId: config.sql.jobId, generation: 1, adoptionId });
  assert.equal(workspace.workspaceLeaseDigest, canonicalDigest(config.lease));
  assert.deepEqual(workspace.identity, opened.api.identity);
  const repeatedWorkspace = await broker.prepareWorkspace({ jobId: config.sql.jobId, generation: 1, adoptionId });
  assert.equal(repeatedWorkspace.workspaceLeaseDigest, workspace.workspaceLeaseDigest);
  async function refusedBeforeAllocation(value: z.infer<typeof brokerIntent>) {
    const before = await broker.inventory(), descriptors = await candidateDescriptors();
    await assert.rejects(broker.dispatch(value), BrokerClientRefused);
    await until(async () => !(await broker.inventory()).inflight.length);
    const after = await broker.inventory();
    assert.deepEqual(after.registry, before.registry); assert.deepEqual(after.scopes, before.scopes);
    assert.equal(await candidateDescriptors(), descriptors);
    for (const parent of ["home", "tmp", "output"]) await assert.rejects(lstat(join(config.lease.root, parent, value.attemptId)), { code: "ENOENT" });
  }
  await refusedBeforeAllocation(intent(false));
  await broker.adopt({jobId:config.sql.diagnostic.jobId,previousGeneration:0,adoptionId:randomUUID()});
  const runtimeOnly = brokerIntent.parse({...intent(false),...config.sql.diagnostic});
  await refusedBeforeAllocation(runtimeOnly);
  const candidateRead = { version: 1, expectedIdentity: opened.api.identity, scope: { jobId: config.sql.jobId, generation: 1, adoptionId }, candidate: config.candidate };
  const candidateStream = await role(4000, `import assert from 'node:assert/strict';import{createHash}from'node:crypto';
    import{JobBrokerClient}from'/opt/crew-candidate-allocator/src/service/job-broker-client.ts';
    const client=new JobBrokerClient(${JSON.stringify(opened.api)}),read=${JSON.stringify(candidateRead)};
    const result=await client.withCandidate(read,AbortSignal.timeout(10000),async source=>{
      assert.equal(source.manifest.entries.length,1);const hash=createHash('sha256');let bytes=0;
      for await(const chunk of source.blobs()){bytes+=chunk.byteLength;hash.update(chunk);}
      assert.equal(hash.digest('hex'),source.manifest.entries[0].digest);assert.equal(bytes,read.candidate.bytes);
      return{uid:process.getuid(),bytes,immutableOriginalBytes:true};});process.stdout.write(JSON.stringify(result));`);
  assert.equal(candidateStream.uid,4000);assert.equal(candidateStream.bytes,config.candidate.bytes);assert.equal(candidateStream.immutableOriginalBytes,true);
  assert.ok(config.candidate.bytes <= 1024 ** 2);
  const { wire, manifest } = await broker.withCandidate(candidateRead,AbortSignal.timeout(10000),async source=>{
    const chunks:Uint8Array[]=[];for await(const bytes of candidateSourceBytes(source,AbortSignal.timeout(10000)))chunks.push(bytes);
    return { wire: Buffer.concat(chunks), manifest: source.manifest };
  });
  const badSocket = join(socketParent,"candidate-malformed.sock"), modes = ["identity","receipt","missing_marker","wrong_marker","length","truncated"];
  let badMode = "", badRequests = 0;
  const malformed = createServer(async(request,response)=>{
    badRequests++;response.on("error",()=>{});for await(const _ of request){};
    response.writeHead(200,{"content-type":"application/vnd.crew.candidate.v1",trailer:"x-crew-candidate-verified",connection:"close",
      "x-crew-broker-identity":badMode==="identity"?"0".repeat(64):canonicalDigest(opened.api.identity),
      "x-crew-candidate-receipt":badMode==="receipt"?"0".repeat(64):canonicalDigest(config.candidate)});
    if(badMode!=="missing_marker")response.addTrailers({"x-crew-candidate-verified":badMode==="wrong_marker"?"0".repeat(64):canonicalDigest(config.candidate)});
    const body=Buffer.from(wire);if(badMode==="length")body.writeUInt32BE(32*1024**2+1);
    response.end(badMode==="truncated"?body.subarray(0,-1):body);
  });
  await new Promise<void>(resolve=>malformed.listen(badSocket,resolve));await chown(badSocket,0,4000);await chmod(badSocket,0o660);
  try {
    const peer=new JobBrokerClient({...opened.api,socket:badSocket});
    for(badMode of modes)await assert.rejects(peer.withCandidate(candidateRead,AbortSignal.timeout(10000),async source=>{for await(const _ of source.blobs()){};}),badMode);
    assert.equal(badRequests,modes.length,"A malformed candidate reply cannot cause a retry");
  }finally{await new Promise<void>(resolve=>malformed.close(()=>resolve()));await rm(badSocket,{force:true});}
  await until(async () => !(await broker.inventory()).artifactReads.length && await candidateDescriptors() === 0);
  await assert.rejects(broker.withCandidate({ ...candidateRead, candidate: { ...config.candidate, candidateId: randomUUID() } },AbortSignal.timeout(10000),async source=>{
    for await(const _ of source.blobs()){};
  }));
  const cancellation = new AbortController();
  await assert.rejects(broker.withCandidate(candidateRead,cancellation.signal,async source=>{
    for await(const _ of source.blobs()){cancellation.abort();break;}
  }));
  await until(async () => !(await broker.inventory()).artifactReads.length && await candidateDescriptors() === 0);
  const sealedResourceJob = randomUUID(), sealedResourceAdoption = randomUUID();
  await broker.adopt({ jobId: sealedResourceJob, previousGeneration: 0, adoptionId: sealedResourceAdoption });
  await broker.terminate({ jobId: sealedResourceJob, generation: 1 });
  await assert.rejects(broker.prepareWorkspace({ jobId: sealedResourceJob, generation: 1, adoptionId: sealedResourceAdoption }), /broker_recovery_required/);
  await assert.rejects(new JobWorkspaces(config.workspaces).inspectForBroker(sealedResourceJob, config.executionUid));
  assert.equal((await lstat(config.credentialsFile, { bigint: true })).atimeNs, before.atimeNs);
  const pendingJob = randomUUID(), pendingAdoption = randomUUID(), pendingScope = { jobId: pendingJob, generation: 1, adoptionId: pendingAdoption };
  await broker.adopt({ jobId: pendingJob, previousGeneration: 0, adoptionId: pendingAdoption });
  const allocationEntered = Promise.withResolvers<void>(), allocationReady = Promise.withResolvers<void>();
  const originalAllocate = JobWorkspaces.prototype.allocateBroker;
  let allocationCalls = 0;
  JobWorkspaces.prototype.allocateBroker = async function(this: JobWorkspaces, jobId: string) {
    if (jobId === pendingJob) { allocationCalls++; allocationEntered.resolve(); await allocationReady.promise; }
    return originalAllocate.call(this, jobId);
  };
  const pendingPreparation = broker.prepareWorkspace(pendingScope), pendingOutcome = Promise.allSettled([pendingPreparation]);
  let pendingStop: Promise<unknown> | undefined;
  try {
    await allocationEntered.promise;
    assert.deepEqual((await broker.inventory()).preparations, [pendingScope]);
    const repeated = broker.prepareWorkspace(pendingScope); const repeatedOutcome = Promise.allSettled([repeated]);
    let stopped = false; pendingStop = broker.terminate({ jobId: pendingJob, generation: 1 }).then(value => { stopped = true; return value; });
    await until(async () => (await opened.state.snapshot()).jobs.find(job => job.jobId === pendingJob)?.phase === "quiescing");
    assert.equal(stopped, false); assert.equal(allocationCalls, 1);
    allocationReady.resolve(); await repeatedOutcome;
    assert.equal((await pendingOutcome)[0].status, "rejected"); await pendingStop;
    assert.equal((await broker.inventory()).preparations.length, 0);
  } finally { allocationReady.resolve(); await Promise.allSettled([pendingOutcome, pendingStop]); JobWorkspaces.prototype.allocateBroker = originalAllocate; }
  const originalIntent = brokerIntent.parse(await refusedJournal(config.sql.refused, "reserve", { ordinal: 1, preparation: workspace }));
  assert.deepEqual(await refusedJournal(config.sql.refused, "reserve", { ordinal: 1, preparation: workspace }), originalIntent);
  const starts = new JobPhysicalStarts(pool);
  for (const ordinal of [1, 2]) {
    const value = ordinal === 1 ? originalIntent : brokerIntent.parse(await refusedJournal(config.sql.refused, "reserve", { ordinal, preparation: workspace }));
    assert.deepEqual(await starts.inspect(brokerTarget.strip().parse(value)), { kind: "unclaimed" });
    assert.equal((await broker.dispatch(value)).phase.kind, "intent");
    await until(async () => !(await broker.inventory()).inflight.length);
    const saved = await broker.status(brokerTarget.strip().parse(value));
    assert.ok(saved.phase.kind === "uncertain" && saved.phase.death && saved.phase.launch.kind === "gated");
    await assert.rejects(broker.acknowledge({ ...brokerTarget.strip().parse(value), resultDigest: "0".repeat(64) }), error => error instanceof BrokerClientRefused && error.code === "broker_recovery_required");
    assert.deepEqual(await starts.inspect(brokerTarget.strip().parse(value)), { kind: "unclaimed" });
    assert.deepEqual(await refusedJournal(config.sql.refused, "cancel", { target: brokerTarget.strip().parse(value) }), { cancelled: true });
  }
  const proxyPath = socketParent + "/lost-reply.sock"; let forwarded = 0;
  const proxy = createServer(async (request, response) => {
    forwarded++; const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const call = brokerApiRequest.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); assert.equal(call.action, "dispatch");
    if (call.action !== "dispatch") throw new Error("Owned proxy accepts only the original dispatch");
    assert.deepEqual(call.input, originalIntent); await broker.dispatch(call.input); response.destroy();
  });
  await new Promise<void>(resolve => proxy.listen(proxyPath, resolve)); await chown(proxyPath, 0, 4000); await chmod(proxyPath, 0o660);
  try {
    const before = await opened.state.snapshot(), lost = new JobBrokerClient({ ...opened.api, socket: proxyPath });
    await assert.rejects(lost.dispatch(originalIntent), error => error instanceof BrokerClientRefused && error.code === "broker_recovery_required");
    assert.equal(forwarded, 1); await until(async () => !(await broker.inventory()).inflight.length);
    assert.deepEqual(await opened.state.snapshot(), before, "Lost transport replies cannot create another attempt or rewrite its receipt");
  } finally { await new Promise<void>(resolve => proxy.close(() => resolve())); await rm(proxyPath, { force: true }); }
  const actualCandidate = (await allocator.controlCandidates({ action: "status", scope: { jobId: config.sql.jobId, generation: 1 } })).registry.attempts.find(attempt => attempt.attemptId === config.candidate.attemptId);
  assert.ok(actualCandidate);
  const workspaceMetadata = await lstat(join(config.workspaces.poolPath, config.sql.jobId, "workspace"), { bigint: true });
  const history = { manifest, recovered: actualCandidate, workspace: { device: String(workspaceMetadata.dev),
    identity: { inode: String(workspaceMetadata.ino), birthtimeNs: String(workspaceMetadata.birthtimeNs) } } };
  const blocked = brokerIntent.parse(await refusedJournal(config.sql.refused, "prepare_commit", { history }));
  assert.deepEqual(await refusedJournal(config.sql.refused, "prepare_commit", { history }), blocked);
  const target = brokerTarget.strip().parse(blocked), barrier = await pool.connect();
  assert.equal(blocked.prepared.version, 2);
  assert.deepEqual(await starts.inspect(target), { kind: "unclaimed" });
  const spentIntent = brokerIntent.parse(await refusedJournal(config.sql.refused, "spent_intent", {}));
  assert.equal((await starts.inspect(brokerTarget.strip().parse(spentIntent))).kind, "spent");
  await refusedBeforeAllocation(spentIntent);
  try {
    await barrier.query("BEGIN"); await barrier.query("SELECT 1 FROM birbcrew_ts.coding_jobs WHERE job_id=$1 FOR UPDATE", [config.sql.jobId]);
    await broker.dispatch(blocked);
    await until(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%claim_job_physical_start%' LIMIT 1")).rowCount === 1);
    assert.equal((await broker.dispatch(blocked)).phase.kind, "gated");
    assert.equal((await broker.inventory()).registry.attempts.length, 3); assert.equal(await candidateDescriptors(), 3);
    let settled = false;
    const stopping = broker.terminate({ jobId: config.sql.jobId, generation: 1 }).finally(() => { settled = true; });
    await until(async () => !(await broker.inventory()).scopes.some(scope => scope.populated || scope.pids.length));
    await delay(50); assert.equal(settled, false, "Empty cgroups cannot stand in for the manager's blocked SQL and open source descriptors");
    assert.equal(await candidateDescriptors(), 3);
    await barrier.query("ROLLBACK"); await stopping;
    assert.equal(await candidateDescriptors(), 0);
  } finally { await barrier.query("ROLLBACK"); barrier.release(); }
  assert.deepEqual(await starts.inspect(target), { kind: "unclaimed" });
  assert.deepEqual(await refusedJournal(config.sql.refused, "cancel", { target }), { cancelled: true });
  await broker.quiesce({ jobId: config.sql.jobId, generation: 1 });
  await assert.rejects(broker.withCandidate(candidateRead,AbortSignal.timeout(10000),async source=>{for await(const _ of source.blobs()){};}));
  const coverage = await broker.inventory(); assert.equal(coverage.inflight.length, 0);
  assert.equal(coverage.registry.jobs.find(job => job.jobId === config.sql.jobId)?.phase, "quiesced");
  for (const attempt of coverage.registry.attempts) {
    assert.ok(attempt.phase.kind === "uncertain" && attempt.phase.death);
    assert.ok(attempt.phase.closeObservation, "Actual native supervisor close must be retained through Stop");
    assert.ok(attempt.phase.closeObservation.kind === "signal" || attempt.phase.closeObservation.code !== 0);
    await assert.rejects(lstat(join(config.lease.root, "output", attempt.attemptId, "result.json")), { code: "ENOENT" });
  }
  await assert.rejects(lstat(join(config.lease.root, "work/repository")), { code: "ENOENT" });
  assert.equal((await lstat(config.credentialsFile, { bigint: true })).atimeNs, before.atimeNs);
  async function role(uid: number, code: string) {
    const child = spawn(config.dispatch.node, ["--input-type=module", "-e", code], { uid, gid: uid, env: {}, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.on("data", bytes => { stdout += bytes.toString(); }); child.stderr.on("data", bytes => { stderr += bytes.toString(); });
    await once(child, "close"); assert.equal(child.exitCode, 0, stderr); return JSON.parse(stdout);
  }
  const ordinary = await role(4000, `import {JobBrokerClient} from '/opt/crew-candidate-allocator/src/service/job-broker-client.ts';const client=new JobBrokerClient(${JSON.stringify(opened.api)});const coverage=await client.inventory();process.stdout.write(JSON.stringify({uid:process.getuid(),attempts:coverage.registry.attempts.length,phase:coverage.registry.jobs.find(job=>job.jobId===${JSON.stringify(config.sql.jobId)}).phase}));`);
  assert.deepEqual(ordinary, { uid: 4000, attempts: 3, phase: "quiesced" });
  const denied = await role(2000, `import {createConnection} from 'node:net';const socket=createConnection(${JSON.stringify(opened.api.socket)});socket.once('connect',()=>{socket.destroy();process.exitCode=1;});socket.once('error',error=>process.stdout.write(JSON.stringify({uid:process.getuid(),code:error.code})));`);
  assert.deepEqual(denied, { uid: 2000, code: "EACCES" });
  // The runtime metadata in this composition is controlled. Broker IPC,
  // allocator IPC, the SQL denial and the native broker scope are actual.
  const originalAllocator = await allocator.controlCandidates({ action: "status", scope: { jobId: config.sql.jobId, generation: 1 } });
  const facadeJob = config.sql.facade.jobId, facadeScope = { jobId: facadeJob, generation: 1 };
  const controlledRuntime = runtimeCoverage.parse({ registry: { version: 2, installationId: config.sql.installationId, policyDigest: "8".repeat(64),
    jobs: [], attempts: [], network: null }, containers: [], orphanedContainerIds: [], changedContainerIds: [], network: { proxies: [], networks: [], unverifiedResources: [] } });
  const unusedRuntime = async () => { throw new Error("This Root composition does not dispatch a Docker runtime"); };
  const effects = new JobEffects({ installationId: config.sql.installationId, runtimePolicyDigest: controlledRuntime.registry.policyDigest,
    broker: opened.api.identity, allocator: originalAllocator.identity }, { broker, allocator, runtime: {
      async inventory() { return structuredClone(controlledRuntime); },
      async adopt(input) {
        const value = runtimeAdoption.parse(input); controlledRuntime.registry.jobs = [{ jobId: value.jobId, generation: value.previousGeneration + 1, adoptionId: value.adoptionId, phase: "active" }]; return value.previousGeneration + 1;
      },
      async terminate() { controlledRuntime.registry.jobs[0].phase = "quiescing"; return []; },
      async quiesce() { controlledRuntime.registry.jobs[0].phase = "quiesced"; },
      dispatchQualification: unusedRuntime, dispatchCheckout: unusedRuntime, dispatch: unusedRuntime, status: unusedRuntime, acknowledge: unusedRuntime, captureWorkspace: unusedRuntime,
    } });
  await effects.adopt({ jobId: facadeJob, previousGeneration: 0, adoptionId: config.sql.facade.adoptionId });
  const facadePreparation = await broker.prepareWorkspace({ ...facadeScope, adoptionId: config.sql.facade.adoptionId });
  const facadeIntent = brokerIntent.parse(await refusedJournal(config.sql.facade, "reserve", { ordinal: 1, preparation: facadePreparation }));
  const facadeTarget = brokerTarget.strip().parse(facadeIntent);
  assert.deepEqual(await starts.inspect(facadeTarget), { kind: "unclaimed" });
  assert.equal((await effects.dispatch({ backend: "broker", input: facadeIntent })).attempt.phase.kind, "intent");
  await until(async () => {
    const observation = await effects.status({ backend: "broker", input: facadeTarget });
    return observation.backend === "broker" && observation.attempt.phase.kind === "uncertain" && !!observation.attempt.phase.death;
  });
  const facadeCleanup = await effects.quiesce(facadeScope); assert.equal(facadeCleanup.kind, "quiesced");
  const actualFacadeAttempt = facadeCleanup.coverage.broker.registry.attempts.find(attempt => attempt.attemptId === facadeIntent.attemptId);
  assert.ok(actualFacadeAttempt?.phase.kind === "uncertain" && actualFacadeAttempt.phase.death);
  assert.deepEqual(await starts.inspect(facadeTarget), { kind: "unclaimed" });
  assert.deepEqual(await refusedJournal(config.sql.facade, "cancel", { target: facadeTarget }), { cancelled: true });
  assert.deepEqual(await refusedJournal(config.sql.facade, "release", { effects: facadeCleanup }), { released: true });
  assert.equal(facadeCleanup.coverage.allocator.registry.authority?.phase, "quiesced");
  await assert.rejects(effects.dispatch({ backend: "broker", input: facadeIntent }), /effects_recovery_required/);
  assert.equal((await lstat(config.credentialsFile, { bigint: true })).atimeNs, before.atimeNs);
  let artifactProof: Awaited<ReturnType<typeof qualifyBrokerArtifacts>> | null = null;
  async function positiveOperation(endpoint:z.infer<typeof journalEndpoint>, expectedKind:"read_issue"|"fetch") {
  const report=(stage:string)=>process.stderr.write(JSON.stringify({event:"owned_positive_step",kind:expectedKind,stage})+"\n");
  async function journal(action:string,value:object) {
    const response=await fetch(endpoint.endpoint,{method:"POST",headers:{Authorization:`Bearer ${endpoint.token}`,"Content-Type":"application/json"},body:JSON.stringify({action,...value}),signal:AbortSignal.timeout(15000)});
    assert.equal(response.status,200);return response.json();
  }
  const positive = positiveScope.parse({ ...endpoint, ...z.strictObject({ generation: z.literal(1), adoptionId: z.uuid() }).parse(await journal("acquire", {})) });
  report("adopt");
  await effects.adopt({ jobId: positive.jobId, previousGeneration: 0, adoptionId: positive.adoptionId });
  report("prepare_workspace");
  const actualPreparation=await broker.prepareWorkspace({jobId:positive.jobId,generation:1,adoptionId:positive.adoptionId});
  report("prepare_sql");
  const positiveIntent=brokerIntent.parse(await journal("prepare",{preparation:actualPreparation}));
  assert.equal(canonicalDigest(await journal("prepare",{preparation:actualPreparation})),canonicalDigest(positiveIntent));
  const positiveTarget=brokerTarget.strip().parse(positiveIntent);
  report("dispatch");
  await broker.dispatch(positiveIntent);await broker.dispatch(positiveIntent);
  await until(async()=>{const attempt=await broker.status(positiveTarget);if(attempt.phase.kind==="uncertain") {
    process.stderr.write(JSON.stringify({event:"owned_positive_read_uncertain",launch:attempt.phase.launch.kind,death:!!attempt.phase.death,credentialRead:(await lstat(config.credentialsFile,{bigint:true})).atimeNs!==before.atimeNs,
      sqlClaimed:(await pool.query("SELECT physical_start_nonce IS NOT NULL AS claimed FROM birbcrew_ts.job_operations WHERE operation_id=$1",[attempt.operationId])).rows[0]?.claimed})+"\n");
    throw new Error("Positive broker read became uncertain");
  }return attempt.phase.kind==="completed";});
  const positiveCompleted=await broker.status(positiveTarget);assert.equal(positiveCompleted.phase.kind,"completed");
  if(positiveCompleted.phase.kind!=="completed")throw new Error("Missing completed broker read");
  assert.equal("closeObservation" in positiveCompleted.phase, false, "Ordinary completed evidence keeps its historical shape");
  assert.equal(positiveCompleted.phase.result.isError,false);assert.equal(positiveCompleted.phase.worker?.facts.kind,expectedKind);
  const sourceRequest = { jobId: positive.jobId, fetchOperationId: positiveIntent.operationId }, refusedSource = { kind: "refused", code: "checkout_source_unproven" };
  if (expectedKind === "fetch") assert.deepEqual(await journal("checkout_source", sourceRequest), refusedSource);
  report("complete_sql");
  const committed=z.strictObject({committed:z.literal(true),resultDigest:z.string().regex(/^[a-f0-9]{64}$/)}).parse(await journal("complete",{attempt:positiveCompleted}));
  assert.equal(committed.resultDigest,canonicalDigest(positiveCompleted.phase.result));
  assert.deepEqual(await journal("complete",{attempt:positiveCompleted}),committed);
  if (expectedKind === "fetch") assert.deepEqual(await journal("checkout_source", sourceRequest), refusedSource);
  report("acknowledge");
  const positiveRetired=await broker.acknowledge({...positiveTarget,resultDigest:committed.resultDigest});
  assert.equal(positiveRetired.phase.kind,"retired");
  assert.deepEqual(await journal("acknowledge",{attempt:positiveRetired}),{acknowledged:true});
  assert.deepEqual(await journal("acknowledge",{attempt:positiveRetired}),{acknowledged:true});
  assert.equal((await broker.inventory()).registry.attempts.filter(attempt=>attempt.jobId===positive.jobId).length,1);
  if (expectedKind === "fetch") {
    report("artifact_stream");
    const sourceReply = z.strictObject({ kind: z.literal("prepared"), source: checkoutSourceSelection }).parse(await journal("checkout_source", sourceRequest));
    assert.deepEqual(await journal("checkout_source", sourceRequest), sourceReply);
    assert.deepEqual(await journal("checkout_source", { ...sourceRequest, jobId: config.sql.positive.jobId }), refusedSource);
    assert.deepEqual(await journal("checkout_source", { ...sourceRequest, fetchOperationId: randomUUID() }), refusedSource);
    assert.deepEqual(await journal("checkout_guards", { fetchOperationId: positiveIntent.operationId }), {
      foreignOwnerAndGenerationRefused: true, ownerPauseRefused: true, changedBrokerEpochRefused: true,
      actualOwnerApprovedBindingInvalidatedSource: true, rollbackRetainedExactOriginalSource: true });
    assert.deepEqual(sourceReply.source.read.expectedIdentity, opened.api.identity);
    report("publication_read");
    const publicationIntent=brokerIntent.parse(await journal("prepare_publication_read",{}));
    assert.ok(publicationIntent.prepared.version === 4 && publicationIntent.prepared.kind === "read_publication_state");
    assert.deepEqual(brokerIntent.parse(await journal("prepare_publication_read",{})),publicationIntent);
    const publicationTarget=brokerTarget.strip().parse(publicationIntent);
    await broker.dispatch(publicationIntent);await broker.dispatch(publicationIntent);
    await until(async()=>{
      const attempt=await broker.status(publicationTarget);
      if(attempt.phase.kind === "uncertain") throw new Error("Actual publication read became uncertain");
      return attempt.phase.kind === "completed";
    });
    const publicationCompleted=await broker.status(publicationTarget);
    assert.ok(publicationCompleted.phase.kind === "completed" && publicationCompleted.phase.worker?.facts.kind === "read_publication");
    assert.equal(publicationCompleted.phase.result.isError,false);
    assert.equal(publicationCompleted.phase.worker.facts.publication.kind,"unpublished");
    assert.equal(publicationCompleted.phase.worker.facts.observation.head.commit,null);
    assert.ok(publicationCompleted.phase.death.observedProcesses.length<=128);
    const publicationCommitted=z.strictObject({committed:z.literal(true),resultDigest:z.string().regex(/^[a-f0-9]{64}$/)}).parse(
      await journal("complete_publication_read",{attempt:publicationCompleted}));
    assert.deepEqual(await journal("complete_publication_read",{attempt:publicationCompleted}),publicationCommitted);
    const publicationRetired=await broker.acknowledge({...publicationTarget,resultDigest:publicationCommitted.resultDigest});
    assert.equal(publicationRetired.phase.kind,"retired");
    assert.deepEqual(await journal("acknowledge_publication_read",{attempt:publicationRetired}),{acknowledged:true});
    assert.deepEqual(await journal("acknowledge_publication_read",{attempt:publicationRetired}),{acknowledged:true});
    assert.equal((await broker.inventory()).registry.attempts.filter(attempt=>attempt.jobId===positive.jobId).length,2);
    artifactProof = await qualifyBrokerArtifacts({ client: broker, direct: opened.broker, workspaces: allocator,
      read: sourceReply.source.read });
    return;
  }
  // Both kinds share the same four-worker reservation before SQL inspection.
  // Actual Root API calls wait on an owned table lock; no child or credential
  // access is permitted while those independent inspections are blocked.
  const mixedBarrier = await pool.connect(), mixedBefore = await broker.inventory();
  let mixed: Promise<PromiseSettledResult<unknown>[]> | undefined, duplicateMixed: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await mixedBarrier.query("BEGIN"); await mixedBarrier.query("LOCK TABLE birbcrew_ts.job_operations IN ACCESS EXCLUSIVE MODE");
    const originals = Array.from({length: 2}, () => brokerIntent.parse({...positiveIntent, operationId: randomUUID(), attemptId: randomUUID()}));
    const retainedJobs = [...new Map(mixedBefore.registry.attempts.filter(attempt => !attempt.reads?.length)
      .map(attempt => [attempt.jobId, attempt])).values()].slice(0, 3); assert.equal(retainedJobs.length, 3);
    const readerPermissions = retainedJobs.map(attempt => pushReadPermission.parse({ ...missingPermission, probeId: randomUUID(),
      original: brokerTarget.strip().parse(attempt), plan: { ...missingPermission.plan, jobId: attempt.jobId, operationId: attempt.operationId } }));
    const readers = readerPermissions.slice(0, 2);
    mixed = Promise.allSettled([...originals.map(value => broker.dispatch(value)), ...readers.map(value => broker.readDispatch(value))]);
    const inspections = async () => (await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'
        AND (query LIKE '%inspect_job_physical_start%' OR query LIKE '%inspect_job_push_read%')`)).rows[0].n;
    await until(async () => await inspections() === 4);
    duplicateMixed = Promise.allSettled([broker.dispatch(originals[0]), broker.readDispatch(readers[0])]);
    await assert.rejects(broker.dispatch({...originals[0], operationId: randomUUID(), attemptId: randomUUID()}),
      error => error instanceof BrokerClientRefused && error.code === "broker_busy");
    await assert.rejects(broker.readDispatch(readerPermissions[2]),
      error => error instanceof BrokerClientRefused && error.code === "broker_busy");
    assert.equal(await inspections(), 4, "Mixed duplicates and a fifth worker cannot add SQL admission queries");
    const coverage = await broker.inventory(); assert.deepEqual(coverage.registry, mixedBefore.registry); assert.deepEqual(coverage.scopes, mixedBefore.scopes);
    assert.equal(coverage.inflight.length, 2); assert.equal(coverage.remoteReads?.length, 2); assert.equal(await candidateDescriptors(), 0);
  } finally {
    await mixedBarrier.query("ROLLBACK"); mixedBarrier.release();
    if (mixed) assert.ok((await mixed).every(value => value.status === "rejected"));
    if (duplicateMixed) assert.ok((await duplicateMixed).every(value => value.status === "rejected"));
  }
  await until(async () => { const coverage = await broker.inventory(); return !coverage.inflight.length && !coverage.remoteReads?.length; });
  report("terminate");
  // A real SQL table lock holds inspection before reservation. The duplicate
  // joins that same admission, and Stop cannot finish until its query settles.
  const barrier = await pool.connect(), pendingIntent = brokerIntent.parse({...positiveIntent, operationId:randomUUID(),attemptId:randomUUID()});
  const beforePending = await broker.inventory();
  let stopping: Promise<unknown> | undefined;
  try {
    await barrier.query("BEGIN"); await barrier.query("LOCK TABLE birbcrew_ts.job_operations IN ACCESS EXCLUSIVE MODE");
    const pendingIntents = [pendingIntent,...Array.from({length:3},()=>brokerIntent.parse({...pendingIntent,operationId:randomUUID(),attemptId:randomUUID()}))];
    const first = Promise.allSettled(pendingIntents.map(value=>broker.dispatch(value)));
    await until(async () => (await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%inspect_job_physical_start%'")).rows[0].n === 4);
    const second = Promise.allSettled([broker.dispatch(pendingIntent)]);
    await assert.rejects(broker.dispatch({...pendingIntent,operationId:randomUUID(),attemptId:randomUUID()}),error=>error instanceof BrokerClientRefused && error.code==="broker_busy");
    await assert.rejects(broker.dispatch({...pendingIntent,inputDigest:"0".repeat(64)}),error=>error instanceof BrokerClientRefused && error.code==="broker_conflict");
    await delay(50);
    const pending = await broker.inventory(); assert.deepEqual(pending.registry,beforePending.registry);assert.deepEqual(pending.scopes,beforePending.scopes);
    assert.equal(pending.inflight.length,4);assert.equal(await candidateDescriptors(),0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%inspect_job_physical_start%'")).rows[0].n,4,"A duplicate and an over-capacity request cannot create another SQL inspection");
    // One HTTP duplicate and31 direct duplicates share the same ordinary budget.
    const directWaiters = Promise.allSettled(Array.from({ length: brokerCallPolicy.ordinary - 1 }, () => opened.broker.dispatch(pendingIntent)));
    await assert.rejects(opened.broker.inventory(), { message: "broker_busy" });
    await assert.rejects(opened.broker.status(brokerTarget.strip().parse(pendingIntent)), { message: "broker_busy" });
    await assert.rejects(opened.broker.readDispatch(missingPermission), { message: "broker_busy" });
    await assert.rejects(broker.inventory(), error => error instanceof BrokerClientRefused && error.code === "broker_busy");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%inspect_job_physical_start%'")).rows[0].n,4);
    let stopped=false;stopping=broker.terminate({jobId:positive.jobId,generation:1}).then(()=>{stopped=true;});
    await until(async ()=>(await opened.state.snapshot()).jobs.find(job=>job.jobId===positive.jobId)?.phase==="quiescing");
    assert.equal(stopped,false);assert.deepEqual((await opened.state.snapshot()).attempts,beforePending.registry.attempts);
    await barrier.query("ROLLBACK");
    assert.ok((await first).every(result=>result.status==="rejected"));assert.equal((await second)[0].status,"rejected");
    assert.ok((await directWaiters).every(result=>result.status==="rejected")); await stopping;
    assert.deepEqual((await broker.inventory()).registry.attempts,beforePending.registry.attempts);
  } finally {await barrier.query("ROLLBACK");barrier.release();await stopping;}
  const cleanup = await effects.quiesce({jobId:positive.jobId,generation:1});
  assert.deepEqual(await journal("release", { effects: cleanup }), { released: true });
  }
  await positiveOperation(config.sql.positive,"read_issue");
  await sshSourcesUnloaded();
  await positiveOperation(config.sql.positiveFetch,"fetch");
  const orphanId = randomUUID(), nonce = "a".repeat(64), orphanScope = join(config.dispatch.cgroupRoot, "crew-attempt-" + orphanId);
  orphan = spawn(config.dispatch.launcher, [config.dispatch.cgroupRoot, orphanId, "2000", "2000", config.dispatch.node, config.dispatch.worker, nonce,
    config.lease.root, String(config.lease.projectId), config.lease.rootInode, "mutation", String(process.pid)], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
  orphanClosed = once(orphan, "close"); orphan.stderr?.resume(); assert.ok(orphan.stdout);
  const lines = createInterface({ input: orphan.stdout })[Symbol.asyncIterator](), first = await lines.next(); assert.equal(first.done, false);
  const observed = brokerLaunchReceipt.parse(JSON.parse(first.value)); assert.equal(observed.pid, orphan.pid);
  assert.ok((await readFile(join(orphanScope, "cgroup.procs"), "utf8")).trim().split("\n").includes(String(orphan.pid)));
  assert.equal((await broker.inventory()).orphanedScopes[0]?.attemptId, orphanId);
  await stopTransport();
  const closing = opened.close(); assert.equal(opened.close(), closing);
  await assert.rejects(closing, /broker_recovery_required/); shutdownHeld = true;
  assert.ok((await readFile(join(orphanScope, "cgroup.procs"), "utf8")).trim().split("\n").includes(String(orphan.pid)), "Shutdown cannot kill a scope absent from this component's retained authority");
  await assert.rejects(opened.broker.dispatch(intent(false)), /broker_recovery_required/);
  orphan.stdin?.destroy(); orphan.kill("SIGKILL"); await orphanClosed;
  evidence = { productionDispatch: "passed", actualSqlClaimRefused: true, gatedNativeScopes: 3, deniedRequestsDidNotReadCredential: true,
    readApiRefusedMissingPermission: true, readStatusDidNotLaunch: true, actualPreparedReadTargets: 3, refusedReadsDidNotSpendSqlNonce: true,
    actualPreparedQualifiedCommit: true, upstreamProducerHistory: "controlled", originalCaptureSqlAuthorized: false,
    sqlInspectionBeforeAllocation: true, spentSqlTargetDidNotLaunch: true, pendingInspectionDuplicateJoined: true, stopJoinedPendingInspection: true, pendingSqlInspectionsBounded: 4,
    mixedOriginalAndRecoveryWorkerCapacity: 4, mixedCapacityCheckedBeforeSql: true, mixedOverflowRefusedBothKinds: true,
    ordinaryCapacitySharedByHttpAndDirect: true, ordinaryDuplicateWaitersBounded: brokerCallPolicy.ordinary,
    ordinaryOverflowBeforeReadProof: true, stopReachedControlUnderOrdinarySaturation: true,
    deniedRequestsMadeNoWorkerResult: true, duplicateDidNotLaunch: true, stopWaitedForActualSqlAndCandidateDescriptors: true,
    sourceDescriptorsClosed: true, allThreeScopesPhysicallyDead: true, originalCloseReceiptsRetained: true, newBrokerCatalogTools: "read_github_issue,fetch_repository,read_publication_state",
    candidateStream: { actualRootRetainedBytes: true, unprivilegedClientUid: candidateStream.uid, missingCandidateRefused: true, cancelledReadJoined: true, sealedReadRefused: true, malformedResponsesRejectedWithoutRetry: true },
    historyCurrentRoutingThroughAuthenticatedSocket: true,
    actualPrivateUnixApi: true, configurationPrivacyEnforced: true, wrongEpochRejectedBeforeMutation: true, ordinaryControlGroupClientWorked: true, credentialUidSocketAccessDenied: true,
    activeSocketNeverReplaced: true, lostReplyDidNotRetry: true, journalOutsideWorkspaceQuota: true, shutdownHeldWithoutKillingOrphan: true,
    actualFacadeBrokerAndAllocator: true, facadeGatedNativeScopes: 1, facadeRuntimeCoverage: "controlled", gracefulMultiJobShutdown: true,
    workspacePreparationIdentityBound: true, sealedWorkspacePreparationDidNotAllocate: true, workspacePreparationStopWaitedForAllocation: true, actualPositiveSqlBrokerRead:true,actualPositiveSqlBrokerFetch:true, sqlCheckoutSourceSelected:true, unsettledAndForeignFetchSourcesRefused:true, realPinnedGhAndTls:true, positiveCompletionCommittedBeforeAck:true, artifactProof };
} catch(error) {
  process.stderr.write(JSON.stringify({event:"owned_dispatch_proof_failed",message:error instanceof Error?error.message.slice(0,1024):"unknown",stack:error instanceof Error?error.stack?.slice(0,4096):null})+"\n");
  throw error;
} finally {
  const results = await Promise.allSettled([opened.broker.shutdown(), stopTransport(), pool.end(), (async () => { if (orphan) { orphan.stdin?.destroy(); orphan.kill("SIGKILL"); if (orphanClosed) await orphanClosed; } })()]);
  const closed = await Promise.allSettled([opened.close()]);
  if (closed[0].status === "rejected" && !shutdownHeld) throw closed[0].reason;
  for (const [index, result] of results.entries()) if (result.status === "rejected" && !(index === 0 && shutdownHeld)) throw result.reason;
  await rm(socketParent, { recursive: true }); await rm(servicePath);
}
process.stdout.write(JSON.stringify(evidence) + "\n");
