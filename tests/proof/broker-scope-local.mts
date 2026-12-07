import { stageServiceImports, createProofPackageStager } from "./service-imports.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, constants, mkdtemp, readFile, readdir, readlink, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ensureImageSelector, VM, createHttpHooks } from "@earendil-works/gondolin";
import { z } from "zod";
import { stageBrokerPrograms } from "./broker-programs-local.mts";
import { brokerTarget } from "../../src/service/job-broker-contract.ts";

assert.equal(process.platform,"linux"); assert.equal(process.versions.node,"24.22.3");
const arch = z.enum(["arm64","x64"]).parse(process.arch), imageId = arch === "arm64" ? "54dcf475-f250-58af-9aec-79b62dab0ad1" : "4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9";
await access("/dev/kvm",constants.R_OK | constants.W_OK);
const qemu = process.env.CREW_GONDOLIN_QEMU_PATH ?? (arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64");
if (isAbsolute(qemu)) process.env.PATH = dirname(qemu) + ":" + (process.env.PATH ?? "");
const image = await ensureImageSelector(imageId,arch === "arm64" ? "aarch64" : "x86_64"), directory = await mkdtemp(join(tmpdir(),"crew-broker-scope-"));
const repository = new URL("../../",import.meta.url), prefix = "/opt/crew-broker-scope";
const inputs: Array<{ path: string; digest: string }> = [], hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
for (const path of ["tests/proof/broker-scope-local.mts", "tests/proof/broker-programs-local.mts"]) inputs.push({ path, digest: hash(await readFile(new URL(path, repository))) });
const { httpHooks } = createHttpHooks({ allowedHosts: [] });
let vm: VM | null = null, pid: number | null = null, birth: string | null = null;
async function observedBirth(target: number) {
  try { const text = await readFile(`/proc/${target}/stat`,"utf8"); return text.slice(text.lastIndexOf(")") + 2).split(" ")[19]; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
}
let evidence: unknown;
try {
  vm = await VM.create({ sandbox: { vmm: "qemu", qemuPath: qemu, accel: "kvm", cpu: "host", imagePath: image.assetDir, netEnabled: false, autoRestart: false },
    httpHooks, vfs: null, rootfs: { mode: "cow", size: "8G" }, tmpfs: {}, env: {}, cpus: 2, memory: "1G", startTimeoutMs: 60000 });
  await vm.start(); pid = z.int().positive().parse(vm.getHostPid()); birth = await observedBirth(pid); assert.ok(birth);
  const hostPrograms = await stageBrokerPrograms(vm);
  assert.equal((await stat(`/proc/${pid}`)).uid,process.getuid?.());
  const activeVm = vm;
  const stagedPaths=new Set<string>();
  async function stage(path: string,bytes: Buffer) {
    stagedPaths.add(path);
    await activeVm.fs.mkdir(dirname(join(prefix,path)),{ recursive: true, mode: 0o755 }); await activeVm.fs.writeFile(join(prefix,path),bytes);
    inputs.push({ path, digest: hash(bytes) });
  }
  for (const path of ["src/service/job-broker-archive.ts", "src/service/job-broker-completion-contract.ts", "src/service/job-broker-artifact-contract.ts", "src/service/job-broker-artifacts.ts", "src/service/job-effect-contract.ts", "src/service/job-runtime-state.ts", "src/service/job-runtime-contract.ts", "src/service/job-runtime-refusal.ts", "src/service/job-runtime-checkout-contract.ts", "src/service/job-checkout-source-contract.ts", "src/service/job-checkout-contract.ts", "src/service/job-tools.ts", "src/service/job-egress-contract.ts", "src/service/job-tool-progress-protocol.ts", "src/service/job-candidate-lifecycle.ts", "src/service/job-broker-launch-contract.ts", "src/service/job-broker-processes.ts", "src/service/job-broker-facts.ts", "src/service/job-broker-contract.ts", "src/service/job-broker-state.ts", "src/service/job-broker.ts", "src/service/job-broker-dispatch.ts", "src/service/job-broker-program-contract.ts", "tests/fixtures/job-broker-state.mts",
    "src/service/job-operation-contract.ts", "src/service/job-workspace-contract.ts", "src/service/job-candidate-contract.ts", "src/service/job-candidate-tree.ts", "src/service/job-physical-start-contract.ts", "src/service/job-git-network.ts", "src/service/job-git-objects.ts",
    "src/service/job-github-contract.ts", "src/service/job-github.ts", "src/service/job-broker-worker.ts", "src/service/job-push-read-worker.ts", "src/service/job-broker-worker-contract.ts", "src/service/job-broker-wire.ts",
    "src/service/job-broker-credential-contract.ts", "src/service/job-broker-credentials.ts", "src/service/job-broker-git.ts", "src/service/job-git-source-tree.ts", "src/service/job-git-configuration.ts", "src/service/job-git-tree-paths.ts", "src/service/job-git-bundle-contract.ts",
    "src/service/canonical-json.ts", "src/service/job-broker-removal.ts", "tests/proof/broker-read-removal-guest.mts", "tests/proof/broker-original-preparation-guest.mts", "tests/proof/broker-original-archive-guest.mts", "tests/proof/broker-inventory-bound-guest.mts", "tests/proof/broker-read-removal-lifetime-child.mts", "tests/proof/broker-ssh-guest.mts", "tests/proof/broker-worker-guest.mts", "tests/proof/broker-push-read-worker-guest.mts", "tests/proof/broker-worker-driver.mts", "tests/proof/broker-scope-guest.mts", "tests/proof/broker-scope-child.mjs", "tests/proof/broker-parent-child.mjs", "tests/proof/broker-resource-child.mjs", "tests/proof/broker-resource-entry.cjs"]) await stage(path,await readFile(new URL(path,repository)));
  inputs.push({ path: "packaging/coding-tools/quota-guard.h", digest: hash(await readFile(new URL("packaging/coding-tools/quota-guard.h", repository))) });
  async function dependency(local: URL,destination: string) {
    for (const entry of await readdir(local,{ withFileTypes: true })) {
      if (entry.isDirectory()) await dependency(new URL(`${entry.name}/`,local),`${destination}/${entry.name}`);
      else if (entry.isFile()) await stage(`${destination}/${entry.name}`,await readFile(new URL(entry.name,local)));
      else throw new Error("Fixture dependency must contain only directories and files");
    }
  }
  inputs.push(await stageServiceImports({repository,paths:[...stagedPaths],stage,stagePackage:createProofPackageStager({repository,stage})}));
  await dependency(new URL("node_modules/zod/",repository),"node_modules/zod");
  await dependency(new URL("node_modules/yaml/",repository),"node_modules/yaml");
  await dependency(new URL("packages/client/dist/", repository), "node_modules/@birbcrew/client/dist");
  await stage("node_modules/@birbcrew/client/package.json", await readFile(new URL("packages/client/package.json", repository)));
  const source = new URL("native/job-broker-launch.c",repository), binary = join(directory,"job-broker-launch");
  inputs.push({ path: "native/job-broker-launch.c", digest: hash(await readFile(source)) });
  inputs.push({ path: "native/job-broker-path.h", digest: hash(await readFile(new URL("native/job-broker-path.h", repository))) });
  execFileSync("cc",["-static","-std=c11","-O2","-Wall","-Wextra","-Werror","-Wl,-z,relro,-z,now",fileURLToPath(source),"-o",binary],{ timeout: 30000 });
  inputs.push({ path: "native/job-broker-views.h", digest: hash(await readFile(new URL("native/job-broker-views.h", repository))) });
  const workspaceSource = new URL("native/job-workspace.c", repository), workspaceBinary = join(directory, "job-workspace");
  inputs.push({ path: "native/job-workspace.c", digest: hash(await readFile(workspaceSource)) });
  execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(workspaceSource), "-o", workspaceBinary], { timeout: 30000 });
  await stage("bin/job-workspace", await readFile(workspaceBinary));
  const serviceSource = new URL("native/job-broker-service-launch.c", repository), serviceBinary = join(directory, "job-broker-service-launch");
  inputs.push({ path: "native/job-broker-service-launch.c", digest: hash(await readFile(serviceSource)) });
  execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(serviceSource), "-o", serviceBinary], { timeout: 30000 });
  await stage("bin/job-broker-service-launch", await readFile(serviceBinary));
  for (const [sourceName, destination] of [["job-git-credential", "bin/job-git-credential"], ["job-git-push-guard", "hooks/pre-push"]]) {
    const source = new URL(`native/${sourceName}.c`, repository), target = join(directory, sourceName);
    inputs.push({ path: `native/${sourceName}.c`, digest: hash(await readFile(source)) });
    execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(source), "-o", target], { timeout: 30000 });
    await stage(destination, await readFile(target));
  }
  const resourceSource = new URL("tests/proof/broker-resource-probe.c", repository), resourceBinary = join(directory, "broker-resource-probe");
  inputs.push({ path: "tests/proof/broker-resource-probe.c", digest: hash(await readFile(resourceSource)) });
  execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(resourceSource), "-o", resourceBinary], { timeout: 30000 });
  await stage("bin/broker-resource-probe", await readFile(resourceBinary));
  await stage("bin/job-broker-launch",await readFile(binary)); await stage("package.json",Buffer.from('{"type":"module","private":true}'));
  const permissions = await vm.exec(["/bin/chmod","0555",`${prefix}/bin/job-workspace`, `${prefix}/bin/job-broker-launch`, `${prefix}/bin/job-broker-service-launch`, `${prefix}/bin/broker-resource-probe`, `${prefix}/bin/job-git-credential`, `${prefix}/hooks/pre-push`]); assert.equal(permissions.exitCode,0,permissions.stderr);
  const owners = await vm.exec(["/bin/chown", "-R", "0:0", prefix]); assert.equal(owners.exitCode, 0, owners.stderr);
  const token = randomUUID(); await vm.fs.writeFile("/run/crew-broker-scope-owned-guest.json",JSON.stringify({ token, imageId }));
  const result = await vm.exec(["/usr/bin/node",`${prefix}/tests/proof/broker-scope-guest.mts`,token],{ env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(240000) });
  assert.equal(result.exitCode,0,result.stderr);
  const verified = z.object({ evidence: z.object({ brokerProcessScope: z.literal("passed"), scope: z.literal("native-launch-gate-and-whole-cgroup-only"),
    sqlAndCredentialedGitBroker: z.literal("not_exercised"),
    boundedInventory: z.strictObject({ exactKernelScopeCount: z.literal(4096), allNamedInodesCaptured: z.literal(true),
      overflowRefusedWithoutPrefix: z.literal(true), overflowObjectPreserved: z.literal(true), allDescriptorsClosed: z.literal(true), journalOwnershipQualified: z.literal(false) }),
    gateWithheldDidNotExecute: z.literal(true), incorrectAndExpiredGateRefused: z.literal(true),
    replaceableProgramAncestorRefused: z.literal(true), duplicateAttemptRefused: z.literal(true),
    outsideSameUidMigrationPositiveControl: z.literal(true), writableAncestorRefused: z.literal(true), protectedAncestorMigrationDenied: z.literal(true), outsideSameUidProcHidden: z.literal(true),
    realHandleIndependentlyObserved: z.literal(true), productionScopeDeathReceipt: z.literal(true), liveAndWrongScopeDeathRefused: z.literal(true), lostReadyScopeTerminatedWithoutFakeHandle: z.literal(true),
    missingControllerPolicyRefused: z.literal(true), fixedResourcePolicy: z.literal(true), inheritedOomExemptionCleared: z.literal(true), resourceEvidence: z.array(z.object({ mode: z.enum(["pids", "cpu", "memory"]) }).passthrough()).length(3), actualPidsLimit: z.literal(true), actualCpuThrottling: z.literal(true), actualMemoryOomGroupKill: z.literal(true),
    allCapabilitiesDropped: z.literal(true), readonlyCgroupMount: z.literal(true), pidNamespaceInit: z.literal(true),
    actualDetachedDoubleForkTerminated: z.literal(true), fullScopeEmpty: z.literal(true), unrelatedSameUidProcessSurvived: z.literal(true),
    privateQuotaViews: z.literal(true), readonlyHost: z.literal(true), actualSharedQuotaEDQUOT: z.literal(true), otherJobDenied: z.literal(true),
    maskedHostCredentials: z.literal(true), attemptPrivateHomeTmpOutput: z.literal(true), readOnlyWorkMutationDenied: z.literal(true), forgedViewOrQuotaRefused: z.literal(true),
    nativeHardDeadline: z.literal(true), forgedDeadlineRefused: z.literal(true),
    managerDeathKilledNativeScope: z.literal(true), wrongParentRefusedBeforeScope: z.literal(true),
    retainedRegistryAndActualScopes: z.literal(true), failedCleanupStillTerminatesOtherAttempts: z.literal(true), absentLaunchRemainsHeld: z.literal(true), emptyPreReadyScopeRemainsHeld: z.literal(true), orphanScopeRefusesAdoption: z.literal(true),
    worker: z.object({ privateWorker: z.literal("passed"), actualNativeGatedWorkers: z.literal(28), actualDeathReceipts: z.literal(28),
      separateReadOnlyWorkers: z.literal(12), readOnlyRepositoryUnchanged: z.literal(true), readWorkerReceipts: z.array(z.object({}).passthrough()).length(12),
      readerPhysicalRemovals: z.array(z.object({ actualPrivateDataRemoved: z.literal(true), exactEmptyCgroupRemoved: z.literal(true),
        sameDeviceBindRefused: z.literal(true), symlinkReplacementRefused: z.literal(true), rawFilenameBytesRemoved: z.literal(true),
        outsideHardlinkAndSymlinkTargetsPreserved: z.literal(true), descriptorsClosed: z.literal(true), repeatedAbsenceVerified: z.literal(true),
        authority: z.literal("controlled_not_sql"), originalAndSharedWorkPreserved: z.literal(true), managerDeathDuringUnlinkResumed: z.literal(true),
        replacedParentRefusedOnResume: z.literal(true), neverLaunchedVerifiedWithoutDeletion: z.literal(true), neverLaunchedUnexpectedDataPreserved: z.literal(true),
        nativeSingletonLockRefusedConcurrentManager: z.literal(true), productionReadAbsenceProof: z.literal(true), negativeProofFileRoundtrip: z.literal(true),
        changedNeverLaunchedPinsRefused: z.literal(true), neverLaunchedAllNamedRecreationsRefused: z.literal(true), productionNegativeProofCertification: z.literal(true) })).length(2),
      originalPreparations: z.array(z.strictObject({ format: z.enum(["sha1", "sha256"]), actualOriginalHandleAndWholeDeath: z.literal(true), exactRetiredAckBinding: z.literal(true), freshPlanDeath: z.literal(true),
        existingPathsNotCertifiedAbsent: z.literal(true), existingPathsPreservedBeforeRemoval: z.literal(true), allDescriptorsClosed: z.literal(true),
        selectorRetainedWholeDeath: z.literal(true), actualOwnedOriginalPrivateRemoval: z.literal(true), fixturePlanAndCertificateDurable: z.literal(true),
        recreatedPrivateObjectsRefusedAndPreserved: z.literal(true), entireSharedWorkAndGitRetained: z.literal(true), retainedMetadataCannotReplaceAbsenceProof: z.literal(true),
        sqlAndAcknowledgmentAuthority: z.literal("controlled"), productionOriginalRemovalEnabled: z.literal(false) })).length(2).refine(values => new Set(values.map(value => value.format)).size === 2),
      archivedOriginals: z.array(z.strictObject({ format: z.enum(["sha1", "sha256"]), target: brokerTarget,
        actualRootArchiveAndPrivateRemoval: z.literal(true), durableRemovingBeforeUnlink: z.literal(true),
        unpublishedAbsenceHeldForSourceAndControl: z.literal(true), archivedSelectorFreshAbsenceAllPurposes: z.literal(true),
        recreatedPrivateObjectsRefusedAndPreserved: z.literal(true), actualHistoricalSourceBytesAfterRemoval: z.literal(true),
        exactReplayReadOnly: z.literal(true), entireSharedWorkAndGitRetained: z.literal(true), allDescriptorsClosed: z.literal(true),
        sqlAndAcknowledgmentAuthority: z.literal("controlled"), productionRetirementOwnerQualified: z.literal(false) })).length(2).refine(values => new Set(values.map(value => value.format)).size === 2),
      postReceiveMutationBarriers: z.literal(2), receivePackInvocations: z.literal(6), noOpReceivePacksCounted: z.literal(true), refusedReceivePacksCounted: z.literal(true), readbacksSentNoReceivePack: z.literal(true),
      exactFrozenBytesModesAndCommit: z.literal(true), corruptBlobRefusedBeforeCommit: z.literal(true), immutableBundleBytes: z.literal(true),
      actualAuthenticatedSsh: z.literal(true), onlySelectedKeyInMemoryAgent: z.literal(true), mismatchedRemoteTipRefused: z.literal(true),
      actualPersistedGateHandoffs: z.literal(16), actualRetainedCompletions: z.literal(12), actualArchivedOriginalCompletions: z.literal(2), failedWorkerDeathRetained: z.literal(4), startReceipts: z.literal("controlled_not_sql_claims"),
      candidateMetadata: z.literal("controlled"), sqlStartAndGitHubNetwork: z.literal("not_exercised") }),
    noCredentialsBeforeGate: z.literal(true), inheritedEnvironmentCleared: z.literal(true) }).passthrough(), ownedProcessesReaped: z.literal(true),
    ownedCgroupsRemoved: z.literal(true), ownedCgroupMountRemoved: z.literal(true), ownedPoolMountRemoved: z.literal(true), ownedLoopRemoved: z.literal(true) }).parse(JSON.parse(result.stdout));
  const descriptors = await Promise.allSettled((await readdir(`/proc/${pid}/fd`)).map(fd => readlink(`/proc/${pid}/fd/${fd}`)));
  assert.ok(descriptors.some(result => result.status === "fulfilled" && result.value.includes("kvm-vm"))); assert.equal(await observedBirth(pid),birth);
  evidence = { currentHostBrokerScopeVm: "passed", imageId, qemuPid: pid, qemuBirth: birth, actualKvmDescriptorObserved: true, ...verified, inputs, hostPrograms };
} finally {
  await vm?.close();
  if (pid) { for (let count = 0; count < 100 && await observedBirth(pid) === birth; count++) await delay(10); assert.notEqual(await observedBirth(pid),birth); }
  await rm(directory,{ recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ evidence, ownedVmReaped: true }) + "\n");
