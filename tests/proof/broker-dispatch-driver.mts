import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";
import { JobBroker } from "../../src/service/job-broker.ts";
import { BrokerState, BrokerStateRefused } from "../../src/service/job-broker-state.ts";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobWorkspaces, workspaceClientConfiguration } from "../../src/service/job-workspace-client.ts";
import { JobBrokerCredentials } from "../../src/service/job-broker-credentials.ts";
import { JobBrokerCandidates } from "../../src/service/job-broker-candidates.ts";
import { brokerDispatchConfiguration } from "../../src/service/job-broker-dispatch.ts";
import { brokerIntent, brokerTarget, brokerPrepared } from "../../src/service/job-broker-contract.ts";
import { candidateReceipt } from "../../src/service/job-candidate-contract.ts";
import { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

assert.equal(process.getuid?.(), 0); assert.equal(process.argv[2], "--config");
assert.equal(process.argv[1], "/opt/crew-candidate-allocator/tests/proof/broker-dispatch-driver.mts");
const sql = z.object({ connectionString: z.string(), installationId: z.uuid(), instanceId: z.uuid(), ownerId: z.string(), jobId: z.uuid(), generation: z.literal(1), operationId: z.uuid(), attemptId: z.uuid() });
const config = z.strictObject({ sql, directory: z.string(), executionUid: z.literal(1000), credentialsFile: z.string(), workspaces: workspaceClientConfiguration,
  dispatch: brokerDispatchConfiguration, lease: brokerWorkspaceLease, candidate: candidateReceipt }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const state = await BrokerState.create({ directory: config.directory, installationId: config.sql.installationId, instanceId: config.sql.instanceId,
  policyDigest: canonicalDigest(config.dispatch), lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD) });
const processes = await BrokerProcesses.open({ cgroupRoot: config.dispatch.cgroupRoot, credentialUid: config.dispatch.credentialUid });
const pool = new Pool({ connectionString: config.sql.connectionString, application_name: "crew-broker-start-fixture", max: 4, connectionTimeoutMillis: 5000, query_timeout: 10000 });
const workspaces = new JobWorkspaces(config.workspaces);
const broker = new JobBroker({ state, processes, starts: new JobPhysicalStarts(pool), workspaces,
  credentials: new JobBrokerCredentials({ credentialUid: 2000, github: { kind: "gh_hosts_file", path: config.credentialsFile, ownerUid: 1000, account: "fixture" }, ssh: null }),
  candidates: new JobBrokerCandidates({ workspaces, configuration: { installationId: config.sql.installationId, executionUid: config.executionUid } }), configuration: config.dispatch });
async function until(check: () => Promise<boolean>) {
  for (let tries = 0; ; tries++) {
    try { if (await check()) return; } catch (error) { if (!(error instanceof BrokerStateRefused && error.code === "broker_recovery_required")) throw error; }
    assert.ok(tries < 1000, "Owned dispatcher deadline"); await delay(10);
  }
}
async function candidateDescriptors() {
  const links = await Promise.allSettled((await readdir("/proc/self/fd")).map(fd => readlink(`/proc/self/fd/${fd}`)));
  return links.filter(link => link.status === "fulfilled" && (link.value === join(config.workspaces.poolPath, config.sql.jobId) || link.value.includes("/candidates"))).length;
}
function intent(commit: boolean, original = false) {
  const author = { name: "Owned dispatch fixture", email: "fixture@example.invalid", unixSeconds: 1700000000 };
  const prepared = brokerPrepared.parse({ version: 1, backend: "broker", kind: commit ? "commit_candidate" : "read_github_issue", descriptorDigest: "e".repeat(64),
    bindingRevision: 1, authorizationDigest: "f".repeat(64), workspaceLeaseDigest: canonicalDigest(config.lease), recipe: commit ? {
      kind: "commit", candidate: config.candidate, plan: { format: config.candidate.gitTree.format, tree: config.candidate.gitTree, parent: null, author, committer: author, message: "Must remain gated" } } : {
      kind: "read_issue", plan: { repository: { host: "github.com", owner: "fixture", name: "repository" }, number: 1 } } });
  return brokerIntent.parse({
    ownerId: config.sql.ownerId, jobId: config.sql.jobId, generation: 1, operationId: original ? config.sql.operationId : randomUUID(), attemptId: original ? config.sql.attemptId : randomUUID(),
    backend: "broker", inputDigest: "a".repeat(64), preparedDigest: canonicalDigest(prepared), prepared });
}
let evidence: unknown;
try {
  await broker.preflight(); await broker.adopt({ jobId: config.sql.jobId, previousGeneration: 0, adoptionId: randomUUID() });
  const before = await lstat(config.credentialsFile, { bigint: true });
  for (const value of [intent(true, true), intent(false)]) {
    assert.equal((await broker.dispatch(value)).phase.kind, "intent");
    await until(async () => !(await broker.inventory()).inflight.length);
    const saved = await broker.status(brokerTarget.strip().parse(value));
    assert.ok(saved.phase.kind === "uncertain" && saved.phase.death && saved.phase.launch.kind === "gated");
  }
  const blocked = intent(true), target = brokerTarget.strip().parse(blocked), barrier = await pool.connect();
  try {
    await barrier.query("BEGIN"); await barrier.query("SELECT 1 FROM birbcrew_ts.coding_jobs WHERE job_id=$1 FOR UPDATE", [config.sql.jobId]);
    await broker.dispatch(blocked);
    await until(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%claim_job_physical_start%' LIMIT 1")).rowCount === 1);
    assert.equal((await broker.dispatch(blocked)).phase.kind, "gated");
    assert.equal((await broker.inventory()).registry.attempts.length, 3); assert.equal(await candidateDescriptors(), 3);
    let settled = false;
    const stopping = broker.terminate({ jobId: config.sql.jobId, generation: 1 }).finally(() => { settled = true; });
    await until(async () => !(await processes.inventory()).some(scope => scope.populated || scope.pids.length));
    await delay(50); assert.equal(settled, false, "Empty cgroups cannot stand in for the manager's blocked SQL and open source descriptors");
    assert.equal(await candidateDescriptors(), 3);
    await barrier.query("ROLLBACK"); await stopping;
    assert.equal(await candidateDescriptors(), 0);
  } finally { await barrier.query("ROLLBACK"); barrier.release(); }
  await broker.quiesce({ jobId: config.sql.jobId, generation: 1 });
  const coverage = await broker.inventory(); assert.equal(coverage.inflight.length, 0);
  assert.equal(coverage.registry.jobs[0].phase, "quiesced");
  for (const attempt of coverage.registry.attempts) {
    assert.ok(attempt.phase.kind === "uncertain" && attempt.phase.death);
    await assert.rejects(lstat(join(config.lease.root, "output", attempt.attemptId, "result.json")), { code: "ENOENT" });
  }
  await assert.rejects(lstat(join(config.lease.root, "work/repository")), { code: "ENOENT" });
  assert.equal((await lstat(config.credentialsFile, { bigint: true })).atimeNs, before.atimeNs);
  evidence = { productionDispatch: "passed", actualSqlClaimRefused: true, gatedNativeScopes: 3, selectedCredentialNeverRead: true,
    noWorkerRepositoryOrResult: true, duplicateDidNotLaunch: true, stopWaitedForActualSqlAndCandidateDescriptors: true,
    sourceDescriptorsClosed: true, allThreeScopesPhysicallyDead: true, newBrokerCatalogTools: "not_enabled" };
} finally { await pool.end(); await processes.close(); }
process.stdout.write(JSON.stringify(evidence) + "\n");
