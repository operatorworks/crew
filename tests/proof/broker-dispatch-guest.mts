import { randomUUID } from "node:crypto";
import { qualifyPublicationAuthority } from "./broker-publication-driver.mts";
import { publicationProofEndpoint } from "./broker-publication-proof-contract.ts";
import { watchProofEndpoint,watchProofResult } from "./broker-watch-proof-contract.ts";
import { brokerSshReceiver } from "./broker-ssh-guest.mts";
import { gitObjectId } from "../../src/service/job-git-objects.ts";
import { qualifyPublicResolver } from "./broker-resolver-guest.mts";
import { githubCliTransport } from "./broker-gh-transport-guest.mts";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, chown, lstat, mkdir, readFile, readdir, rm, rmdir, statfs, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { JobWorkspaces } from "../../src/service/job-workspace-client.ts";
import type { candidateReceipt } from "../../src/service/job-candidate-contract.ts";
import type { workspaceClientConfiguration } from "../../src/service/job-workspace-client.ts";

export async function qualifyBrokerDispatch(workspaces: z.infer<typeof workspaceClientConfiguration>, candidate: z.infer<typeof candidateReceipt>) {
  assert.equal(process.getuid?.(), 0);
  const base = "/var/lib/crew-candidate-allocator-proof", prefix = "/opt/crew-candidate-allocator";
  const cgroups = "/sys/fs/cgroup", cgroupRoot = join(cgroups, "crew-broker-dispatch-fixture");
  assert.notEqual((await statfs(cgroups)).type, 0x63677270);
  const sql = z.object({ connectionString: z.string(), installationId: z.uuid(), instanceId: z.uuid(), syntheticGithubToken:z.string().regex(/^[A-Za-z0-9_-]{20,512}$/),publication:publicationProofEndpoint.optional(),watch:watchProofEndpoint.optional() }).passthrough().parse(JSON.parse(await readFile("/run/crew-broker-dispatch-owned.json", "utf8")));
  if(sql.publication)return {publicationAuthority:await qualifyPublicationAuthority({endpoint:sql.publication,workspaces})};
  const state = join(base, "broker-state"), credentialsFile = join(base, "selected-hosts.yml"), path = join(base, "broker-config.json");
  const command = (file: string, args: string[]) => execFileSync(file, args, { env: {}, encoding: "utf8", timeout: 10000 });
  await mkdir(state, { mode: 0o700 });
  await writeFile(credentialsFile, `github.com:\n  user: fixture\n  oauth_token: ${sql.syntheticGithubToken}\n`, { mode: 0o600 });
  await chown(credentialsFile, 1000, 1000); await utimes(credentialsFile, 1, new Date());
  for (const directory of ["/", "/usr", "/usr/bin", "/usr/local", "/usr/local/share", "/usr/local/share/ca-certificates", "/etc", "/etc/ssl", "/etc/ssl/certs", "/run", "/var", "/var/lib", "/opt", prefix, prefix + "/bin", prefix + "/tests", prefix + "/tests/proof", prefix + "/src", prefix + "/src/service", prefix + "/hooks"]) {
    await chown(directory, 0, 0); await chmod(directory, 0o755);
  }
  await chown("/etc/resolv.conf",0,0);await chmod("/etc/resolv.conf",0o644);
  await chown("/usr/bin/gh",0,0);await chmod("/usr/bin/gh",0o555);
  await qualifyPublicResolver(prefix);
  await githubCliTransport();
  const client = new JobWorkspaces(workspaces), lease = await client.allocateBroker(candidate.jobId);
  const fixtureConfig = { sql, directory: state, executionUid: 1000, credentialsFile, workspaces, lease, candidate,
    dispatch: { cgroupRoot, credentialUid: 2000, credentialGid: 2000, launcher: prefix + "/bin/job-broker-launch", node: prefix + "/bin/node",
      worker: prefix + "/src/service/job-broker-worker.ts", readWorker: prefix + "/src/service/job-push-read-worker.ts", watchWorker: prefix + "/src/service/job-watch-worker.ts", programs: { credentialHelper: prefix + "/bin/job-git-credential", hooksDirectory: prefix + "/hooks" } } };
  command("/bin/mount", ["-t", "cgroup2", "none", cgroups]);
  let child: ReturnType<typeof spawn> | null = null, closed: Promise<unknown[]> | null = null, receiver: Awaited<ReturnType<typeof brokerSshReceiver>> | null = null;
  try {
    await writeFile(join(cgroups, "cgroup.subtree_control"), "+cpu +memory +pids");
    await mkdir(cgroupRoot, { mode: 0o700 }); await writeFile(join(cgroupRoot, "cgroup.subtree_control"), "+cpu +memory +pids");
    await mkdir("/var/lib/crew-broker-scope-proof", {mode:0o755});
    receiver = await brokerSshReceiver();
    await utimes(receiver.credentialSource.identityFile,1,new Date());
    await utimes(receiver.credentialSource.knownHostsFile,1,new Date());
    await receiver.seed("sha1", await readFile("/run/crew-fetch-owned.bundle"), gitObjectId.parse(sql.seedCommit));
    await writeFile(path, JSON.stringify({...fixtureConfig,ssh:receiver.credentialSource}), {mode:0o600});
    const initializedConfig = join(base, "initialize-config.json");
    const serviceConfig = { version: 1, installationId: sql.installationId, instanceId: sql.instanceId, directory: state, databaseUrl: sql.connectionString,
      executionUid: 1000, workspaces, credentials: { credentialUid: 2000, github: { kind: "gh_hosts_file", path: credentialsFile, ownerUid: 1000, account: "fixture" }, ssh: receiver.credentialSource },
      dispatch: { cgroupRoot, credentialUid: 2000, credentialGid: 2000, launcher: prefix + "/bin/job-broker-launch", node: prefix + "/bin/node",
        worker: prefix + "/src/service/job-broker-worker.ts", readWorker: prefix + "/src/service/job-push-read-worker.ts", watchWorker: prefix + "/src/service/job-watch-worker.ts", programs: { credentialHelper: prefix + "/bin/job-git-credential", hooksDirectory: prefix + "/hooks" } },
      api: { socket: "/var/lib/crew-broker-api-proof/broker.sock", clientGid: 4000 } };
    if(sql.watch){
      await writeFile(path,JSON.stringify({base:serviceConfig,endpoint:sql.watch}),{mode:0o600});
      child=spawn(prefix+"/bin/node",[prefix+"/tests/proof/broker-watch-driver.mts","--config",path],{env:{},stdio:["ignore","pipe","pipe"]});
      closed=once(child,"close");let out="",err="";
      child.stdout?.on("data",value=>{out+=value.toString();assert.ok(Buffer.byteLength(out)<32768);});
      child.stderr?.on("data",value=>{err+=value.toString();assert.ok(Buffer.byteLength(err)<65536);});
      await closed;assert.equal(child.exitCode,0,err);
      return {watchAuthority:watchProofResult.parse(JSON.parse(out))};
    }
    async function initialize(value: unknown) {
      await writeFile(initializedConfig, JSON.stringify(value), { mode: 0o600 });
      const child = spawn(prefix + "/bin/job-broker-service-launch", [state, prefix + "/bin/node", prefix + "/src/service/job-broker-initialize.ts", initializedConfig], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = ""; child.stdout.on("data", bytes => { out += bytes.toString(); }); child.stderr.on("data", bytes => { err += bytes.toString(); });
      await once(child, "close"); return { code: child.exitCode, out, err };
    }
    const refused = await initialize({ ...serviceConfig, workspaces: { ...workspaces, device: String((await lstat(state)).dev) } });
    assert.equal(refused.code, 1); assert.match(refused.err, /initialization_refused/); assert.deepEqual(await readdir(state), []);
    const prematureHistory = await initialize({ ...serviceConfig, history: { restoreOperationId: randomUUID(), brokerRootId: "broker", runtimeRootId: "runtime" } });
    assert.equal(prematureHistory.code, 1); assert.match(prematureHistory.err, /initialization_refused/);
    assert.deepEqual(await readdir(state), [], "A history selector cannot partially initialize an unimported target");
    const provisioned = await initialize(serviceConfig); assert.equal(provisioned.code, 0, provisioned.err);
    z.object({ event: z.literal("crew.broker.initialized") }).parse(JSON.parse(provisioned.out));
    assert.deepEqual((await readdir(state)).sort(), ["broker-instance.json", "broker.json","watch-instance.json","watch.json"]);
    const repeated = await initialize(serviceConfig); assert.equal(repeated.code, 1); assert.match(repeated.err, /initialization_refused/);
    await rm(initializedConfig);
    // Each service owns its archive for its process lifetime. A real process
    // exit, rather than reopening in one PID, releases the singleton flock.
    await writeFile(path, JSON.stringify({ ...fixtureConfig, ssh: receiver.credentialSource, shutdownOnly: true }), { mode: 0o600 });
    child = spawn(prefix + "/bin/job-broker-service-launch", [state, prefix + "/bin/node", prefix + "/tests/proof/broker-dispatch-driver.mts", path], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
    closed = once(child, "close"); let shutdownOutput = "", shutdownError = "";
    child.stdout?.on("data", bytes => { shutdownOutput += bytes.toString(); assert.ok(Buffer.byteLength(shutdownOutput) < 32768); });
    child.stderr?.on("data", bytes => { shutdownError += bytes.toString(); assert.ok(Buffer.byteLength(shutdownError) < 65536); });
    await closed; assert.equal(child.exitCode, 0, shutdownError);
    assert.deepEqual(JSON.parse(shutdownOutput), { gracefulMultiJobShutdown: true });
    await writeFile(path, JSON.stringify({ ...fixtureConfig, ssh: receiver.credentialSource }), { mode: 0o600 });
    child = spawn(prefix + "/bin/job-broker-service-launch", [state, prefix + "/bin/node", prefix + "/tests/proof/broker-dispatch-driver.mts", path], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
    closed = once(child, "close"); let stdout = "", stderr = "";
    child.stdout?.on("data", bytes => { stdout += bytes.toString(); assert.ok(Buffer.byteLength(stdout) < 32768); });
    child.stderr?.on("data", bytes => { stderr += bytes.toString(); assert.ok(Buffer.byteLength(stderr) < 65536); });
    await closed; assert.equal(child.exitCode, 0, stderr);
    const verified = z.strictObject({ productionDispatch: z.literal("passed"), actualSqlClaimRefused: z.literal(true), gatedNativeScopes: z.literal(3), deniedRequestsDidNotReadCredential: z.literal(true),
      readApiRefusedMissingPermission: z.literal(true), readStatusDidNotLaunch: z.literal(true), actualPreparedReadTargets: z.literal(3), refusedReadsDidNotSpendSqlNonce: z.literal(true),
      actualPreparedQualifiedCommit: z.literal(true), upstreamProducerHistory: z.literal("controlled"), originalCaptureSqlAuthorized: z.literal(false),
      sqlInspectionBeforeAllocation: z.literal(true), spentSqlTargetDidNotLaunch: z.literal(true), pendingInspectionDuplicateJoined: z.literal(true), stopJoinedPendingInspection: z.literal(true),
      pendingSqlInspectionsBounded: z.literal(4),
      mixedOriginalAndRecoveryWorkerCapacity: z.literal(4), mixedCapacityCheckedBeforeSql: z.literal(true), mixedOverflowRefusedBothKinds: z.literal(true),
      ordinaryCapacitySharedByHttpAndDirect: z.literal(true), ordinaryDuplicateWaitersBounded: z.literal(32),
      ordinaryOverflowBeforeReadProof: z.literal(true), stopReachedControlUnderOrdinarySaturation: z.literal(true),
      candidateStream: z.strictObject({ actualRootRetainedBytes: z.literal(true), unprivilegedClientUid: z.literal(4000), missingCandidateRefused: z.literal(true), cancelledReadJoined: z.literal(true), sealedReadRefused: z.literal(true), malformedResponsesRejectedWithoutRetry: z.literal(true) }),
      deniedRequestsMadeNoWorkerResult: z.literal(true), duplicateDidNotLaunch: z.literal(true), stopWaitedForActualSqlAndCandidateDescriptors: z.literal(true),
      sourceDescriptorsClosed: z.literal(true), allThreeScopesPhysicallyDead: z.literal(true), originalCloseReceiptsRetained: z.literal(true), newBrokerCatalogTools: z.literal("read_github_issue,fetch_repository,read_publication_state"),
      historyCurrentRoutingThroughAuthenticatedSocket: z.literal(true),
      actualPrivateUnixApi: z.literal(true), configurationPrivacyEnforced: z.literal(true), wrongEpochRejectedBeforeMutation: z.literal(true),
      ordinaryControlGroupClientWorked: z.literal(true), credentialUidSocketAccessDenied: z.literal(true), activeSocketNeverReplaced: z.literal(true), lostReplyDidNotRetry: z.literal(true),
      journalOutsideWorkspaceQuota: z.literal(true), shutdownHeldWithoutKillingOrphan: z.literal(true),
      actualFacadeBrokerAndAllocator: z.literal(true), facadeGatedNativeScopes: z.literal(1), facadeRuntimeCoverage: z.literal("controlled"),
      gracefulMultiJobShutdown: z.literal(true), workspacePreparationIdentityBound: z.literal(true), sealedWorkspacePreparationDidNotAllocate: z.literal(true),
      workspacePreparationStopWaitedForAllocation: z.literal(true),actualPositiveSqlBrokerRead:z.literal(true),actualPositiveSqlBrokerFetch:z.literal(true), sqlCheckoutSourceSelected:z.literal(true), unsettledAndForeignFetchSourcesRefused:z.literal(true),
      artifactProof: z.strictObject({ completedProducerReadAfterAck: z.literal(true), historicalProducerReadUnderCurrentFence: z.literal(true), actualBundleAndSourceStream: z.literal(true), actualConfigurationStream: z.literal(true), tamperedOrLinkedArtifactsRefused: z.literal(true), malformedResponsesRejectedWithoutRetry: z.literal(true), consumerCancellationClosed: z.literal(true), stopWaitedForActualArtifactDescriptors: z.literal(true), duplicateAdoptionPreservedRead: z.literal(true), staleStopDidNotSealCurrentGeneration: z.literal(true), checkoutImport: z.strictObject({ independentImportUnderQuota: z.literal(true), helperUid: z.literal(65534), actualReadOnlyInputs: z.literal(true), rootCanaryUnavailable: z.literal(true), exactSourceAndHistoryRetained: z.literal(true), packagedFixedHelper: z.literal(true), unknownInputFieldRefusedBeforeWriting: z.literal(true), arbitraryLauncherArgumentRefused: z.literal(true), allocatorCreatedQuotaStage: z.literal(true), inheritedProjectVerifiedByKernel: z.literal(true), installation: z.strictObject({ controllerUid: z.literal(1000), writableUid: z.literal(65536), workspaceMode: z.literal("0700"), controllerCannotReadWorkspace: z.literal(true), sameParentAtomicInstallation: z.literal(true), actualControllerKilledAfterRename: z.literal(true), lostAcknowledgmentAdopted: z.literal(true), actualControllerKilledBeforeRename: z.literal(true), noPermitReissued: z.literal(true), dirtyWorkspacePreserved: z.literal(true), fixtureOwnershipRemap: z.literal(true) }) }) }),realPinnedGhAndTls:z.literal(true),positiveCompletionCommittedBeforeAck:z.literal(true) }).parse(JSON.parse(stdout));
    return { ...verified, publicResolverReadOnlyAndRuntimeMasked: true, unsafeResolverSourcesRefused: true, explicitNativeInitialization: true, repeatedInitializationRefused: true };
  } finally {
    child?.kill("SIGKILL"); if (closed) await closed;
    for (const name of await readdir(cgroupRoot)) if (name.startsWith("crew-attempt-")) {
      const scope = join(cgroupRoot, name); await writeFile(join(scope, "cgroup.kill"), "1");
      for (let tries = 0; ; tries++) {
        if (!(await readFile(join(scope, "cgroup.procs"), "utf8")).trim() && /^populated 0$/m.test(await readFile(join(scope, "cgroup.events"), "utf8"))) break;
        assert.ok(tries < 500); await delay(10);
      }
      await rmdir(scope);
    }
    await receiver?.close();
    await rmdir(cgroupRoot); command("/bin/umount", [cgroups]); await rm(credentialsFile); await rm(path); await rm(state, { recursive: true });
  }
}
