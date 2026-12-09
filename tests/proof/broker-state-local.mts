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

assert.equal(process.platform,"linux"); assert.equal(process.versions.node,"24.22.3");
const arch = z.enum(["arm64","x64"]).parse(process.arch), imageId = arch === "arm64" ? "54dcf475-f250-58af-9aec-79b62dab0ad1" : "4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9";
await access("/dev/kvm",constants.R_OK | constants.W_OK);
const qemu = process.env.CREW_GONDOLIN_QEMU_PATH ?? (arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64");
if (isAbsolute(qemu)) process.env.PATH = dirname(qemu) + ":" + (process.env.PATH ?? "");
const image = await ensureImageSelector(imageId,arch === "arm64" ? "aarch64" : "x86_64"), directory = await mkdtemp(join(tmpdir(),"crew-broker-state-"));
const repository = new URL("../../",import.meta.url), prefix = "/opt/crew-broker-state";
const inputs: Array<{ path: string; digest: string }> = [], hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const { httpHooks } = createHttpHooks({ allowedHosts: [] });
let vm: VM | null = null, pid: number | null = null, birth: string | null = null;
async function observedBirth(target: number) {
  try { const text = await readFile(`/proc/${target}/stat`,"utf8"); return text.slice(text.lastIndexOf(")") + 2).split(" ")[19]; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
}
let evidence: unknown;
try {
  vm = await VM.create({ sandbox: { vmm: "qemu", qemuPath: qemu, accel: "kvm", cpu: "host", imagePath: image.assetDir, netEnabled: false, autoRestart: false },
    httpHooks, vfs: null, rootfs: { mode: "cow", size: "8G" }, tmpfs: {}, env: {}, cpus: 1, memory: "1G", startTimeoutMs: 60000 });
  await vm.start(); pid = z.int().positive().parse(vm.getHostPid()); birth = await observedBirth(pid); assert.ok(birth);
  assert.equal((await stat(`/proc/${pid}`)).uid,process.getuid?.());
  const activeVm = vm;
  const stagedPaths=new Set<string>();
  async function stage(path: string,bytes: Buffer) {
    stagedPaths.add(path);
    await activeVm.fs.mkdir(dirname(join(prefix,path)),{ recursive: true, mode: 0o755 }); await activeVm.fs.writeFile(join(prefix,path),bytes);
    inputs.push({ path, digest: hash(bytes) });
  }
  for (const path of ["src/service/job-broker-archive.ts", "src/service/job-broker-completion-contract.ts", "src/service/job-broker-artifact-contract.ts", "src/service/job-broker-artifacts.ts", "src/service/job-effect-contract.ts", "src/service/job-runtime-state.ts", "src/service/job-runtime-contract.ts", "src/service/job-runtime-refusal.ts", "src/service/job-runtime-checkout-contract.ts", "src/service/job-checkout-source-contract.ts", "src/service/job-checkout-contract.ts", "src/service/job-tools.ts", "src/service/job-egress-contract.ts", "src/service/job-tool-progress-protocol.ts", "src/service/job-candidate-lifecycle.ts", "src/service/canonical-json.ts", "src/service/job-broker-state.ts", "src/service/job-broker.ts", "src/service/job-broker-dispatch.ts", "src/service/job-broker-wire.ts", "src/service/job-broker-worker-contract.ts", "src/service/job-broker-program-contract.ts", "src/service/job-git-bundle-contract.ts", "src/service/job-broker-processes.ts", "src/service/job-workspace-contract.ts", "src/service/job-broker-facts.ts", "src/service/job-git-source-tree.ts", "src/service/job-broker-contract.ts", "src/service/job-broker-launch-contract.ts",
    "src/service/job-physical-start-contract.ts", "src/service/job-operation-contract.ts", "src/service/job-candidate-contract.ts", "src/service/job-candidate-tree.ts", "src/service/job-git-network.ts", "src/service/job-git-configuration.ts", "src/service/job-git-tree-paths.ts",
    "src/service/job-git-objects.ts", "src/service/job-github-contract.ts", "src/service/job-broker-credentials.ts", "src/service/job-broker-credential-contract.ts", "tests/proof/broker-credentials-guest.mts", "tests/proof/broker-archive-guest.mts", "tests/proof/restored-history-guest.mts", "tests/service/job-broker-history-fixture.ts", "tests/service/job-push-readback-fixture.ts", "tests/fixtures/job-broker-state.mts", "tests/fixtures/job-broker-archive.mts", "tests/proof/broker-state-guest.mts"])
    await stage(path, await readFile(new URL(path, repository)));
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
  const source = new URL("native/job-broker-service-launch.c",repository), binary = join(directory,"job-broker-service-launch");
  inputs.push({ path: "native/job-broker-service-launch.c", digest: hash(await readFile(source)) });
  inputs.push({ path: "native/job-broker-path.h", digest: hash(await readFile(new URL("native/job-broker-path.h", repository))) });
  execFileSync("cc",["-static","-std=c11","-O2","-Wall","-Wextra","-Werror","-Wl,-z,relro,-z,now",fileURLToPath(source),"-o",binary],{ timeout: 30000 });
  await stage("bin/job-broker-service-launch",await readFile(binary)); await stage("package.json",Buffer.from('{"type":"module","private":true}'));
  const permissions = await vm.exec(["/bin/chmod","0555",`${prefix}/bin/job-broker-service-launch`]); assert.equal(permissions.exitCode,0,permissions.stderr);
  const owners = await vm.exec(["/bin/chown", "-R", "0:0", prefix]); assert.equal(owners.exitCode, 0, owners.stderr);
  const token = randomUUID(); await vm.fs.writeFile("/run/crew-broker-state-owned-guest.json",JSON.stringify({ token, imageId }));
  const result = await vm.exec(["/usr/bin/node",`${prefix}/tests/proof/broker-state-guest.mts`,token],{ env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(60000) });
  assert.equal(result.exitCode,0,result.stderr);
  const verified = z.strictObject({ evidence: z.object({ rootBrokerState: z.literal("passed"), actualRootNativeLauncher: z.literal(true),
    actualKernelLock: z.literal(true), actualSigkillRecovery: z.literal(true), generationSealedOnOpen: z.literal(true),
    concurrentManagerRefused: z.literal(true), missingPermissionNeverReconstructed: z.literal(true),
    privateV2RevisionPersisted: z.literal(true), publicRegistryV1Unchanged: z.literal(true), legacyRegistryRefusedWithoutOverwrite: z.literal(true),
    boundedPendingWriteRecovery: z.literal(true), uncommittedRegistryNeverPromoted: z.literal(true), unsafePendingWritePreserved: z.literal(true),
    mutableProgramAndStateAncestorsRefused: z.literal(true), inheritedEnvironmentAndDescriptorCleared: z.literal(true),
    restoredHistory: z.strictObject({ actualRootProtectedFiles: z.literal(true), originalRuntimeUidDeniedAncestorAccess: z.literal(true),
      originalTargetsAndSourcePolicyPreserved: z.literal(true), sourceBytesInodesMetadataAndTemporariesUnchanged: z.literal(true),
      unrelatedSdkHardlinksAccepted: z.literal(true), sourceMissingNeverUsesCurrent: z.literal(true),
      wrongGenerationCorruptionHardlinksDirectorySwapAndManifestRefused: z.literal(true), aboveFloorRoutingIndependentOfSource: z.literal(true),
      boundedConcurrentReadDescriptorsClosed: z.literal(true), coordinatorAndPhysicalEvidence: z.literal("controlled_metadata_no_activation") }),
    archive: z.strictObject({ actualRootArchiveStorage: z.literal(true), actualSingletonKernelLock: z.literal(true), secondInProcessWriterRefused: z.literal(true),
      actualSigkillAfterReceiptBeforeAliases: z.literal(true), offlineExactPublicationReplay: z.literal(true),
      exactLookupAndIdempotentInodes: z.literal(true), ownedPartialTemporaryRebuilt: z.literal(true),
      missingMalformedAndNullReferencesHeld: z.literal(true), conflictingFinalNeverOverwritten: z.literal(true), unsafeTemporaryPreserved: z.literal(true),
      hotRegistryNeverEvictedByStorage: z.literal(true), noHistoryEnumeration: z.literal("static_source_check_required"),
      statePublication: z.strictObject({ durableOriginalTransitions: z.literal(true), exactAliasClosureBeforeEviction: z.literal(true),
        publishingFailureRetainedHot: z.literal(true), offlineResumeEvictedLast: z.literal(true), exactReplayReadOnly: z.literal(true), physicalAndSqlEvidence: z.literal("controlled") }),
      actualFreeByteAndInodeLimitsPreservedHotIntent: z.literal(true), ownedCapacityMountsRemoved: z.literal(true),
      archivePublicationDuringRegistryReplacement: z.literal(true),
      concurrentPublications: z.literal(64), concurrentRegistryCommits: z.int().positive().max(2048),
      concurrentRegistryWriter: z.literal("controlled_fixture_atomic_replacement"),
      stateHistory: z.strictObject({ actualRootOwnedArchive: z.literal(true), exactOfflineReplay: z.literal(true), readOnlyRevisionAndBytes: z.literal(true),
        permanentOriginalIds: z.literal(true), operationAndPhysicalNamespacesSeparate: z.literal(true), evictedPartialClosureHeld: z.literal(true),
        exactHotPublishingPartialClosureAllowed: z.literal(true), danglingReceiptHeld: z.literal(true), staleLaunchRefused: z.literal(true), hotLaunchIndependentOfBrokenArchive: z.literal(true),
        settlementStates: z.literal("all_five_read_only"), retirementAndSqlMetadata: z.literal("controlled"), evictionEnabled: z.literal(false) }),
      originalResourceAndSqlEvidence: z.literal("controlled_metadata_only"), originalRemovalEnabled: z.literal(false) }),
    credentials: z.strictObject({ selectedCredentialFiles: z.literal("passed"), selectedAccountOnly: z.literal(true), legacyAndCurrentGhFiles: z.literal(true),
      noAlternativeSourceFallback: z.literal(true), noSourceReadsForLocalRecipe: z.literal(true), actualOwnershipAndSymlinkChecks: z.literal(true),
      yamlAliasesAndDuplicateKeysRefused: z.literal(true), refusedGithubSources: z.int().min(12), sshFileMaterialOnly: z.literal(true),
      actualAuthenticatedSshTransfer: z.literal("not_exercised"), actualSqlGateOrOperatorCredentials: z.literal("not_exercised") }),
    sqlStartAndCredentialedWorker: z.literal("not_exercised"), processReceipts: z.literal("archive_metadata_controlled_no_sql_or_resource_removal") }),
    ownedProcessesReaped: z.literal(true), ownedStateRemoved: z.literal(true) }).parse(JSON.parse(result.stdout));
  const descriptors = await Promise.allSettled((await readdir(`/proc/${pid}/fd`)).map(fd => readlink(`/proc/${pid}/fd/${fd}`)));
  assert.ok(descriptors.some(result => result.status === "fulfilled" && result.value.includes("kvm-vm"))); assert.equal(await observedBirth(pid),birth);
  evidence = { currentHostBrokerStateVm: "passed", imageId, qemuPid: pid, qemuBirth: birth, actualKvmDescriptorObserved: true, ...verified, inputs };
} finally {
  await vm?.close();
  if (pid) { for (let count = 0; count < 100 && await observedBirth(pid) === birth; count++) await delay(10); assert.notEqual(await observedBirth(pid),birth); }
  await rm(directory,{ recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ evidence, ownedVmReaped: true }) + "\n");
