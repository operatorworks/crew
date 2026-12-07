import { stageBrokerPrograms } from "./broker-programs-local.mts";
import { stageServiceImports } from "./service-imports.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, constants, mkdtemp, readFile, readdir, readlink, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { ensureImageSelector, VM, createHttpHooks } from "@earendil-works/gondolin";
import { z } from "zod";
import { brokerDispatchDatabase } from "./broker-dispatch-fixture.mts";
import { watchProofJobCount } from "./broker-watch-proof-contract.ts";

assert.equal(process.platform,"linux"); assert.equal(process.versions.node,"24.22.3");
const arch = z.enum(["arm64","x64"]).parse(process.arch), imageId = arch === "arm64" ? "54dcf475-f250-58af-9aec-79b62dab0ad1" : "4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9";
await access("/dev/kvm",constants.R_OK | constants.W_OK);
const qemu = process.env.CREW_GONDOLIN_QEMU_PATH ?? (arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64");
if (isAbsolute(qemu)) process.env.PATH = dirname(qemu) + ":" + (process.env.PATH ?? "");
const image = await ensureImageSelector(imageId,arch === "arm64" ? "aarch64" : "x86_64"), directory = await mkdtemp(join(tmpdir(),"crew-candidate-allocator-"));
const repository = new URL("../../",import.meta.url), prefix = "/opt/crew-candidate-allocator";
const inputs: Array<{ path: string; digest: string }> = [];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
for (const path of ["tests/proof/candidate-allocator-local.mts", "tests/proof/broker-dispatch-fixture.mts", "tests/proof/broker-refused-journal.mts", "tests/proof/broker-qualified-history.mts", "tests/proof/broker-positive-journal.mts", "tests/proof/broker-programs-local.mts", "tests/proof/broker-fetch-seed.mts", "tests/proof/broker-github-witness.mts", "src/service/job-checkout-source.ts", "src/service/job-checkout-source-contract.ts", "tests/proof/checkout-source-guards.mts"]) inputs.push({ path, digest: hash(await readFile(new URL(path, repository))) });
const { httpHooks } = createHttpHooks({ allowedHosts: [] });
let vm: VM | null = null, pid: number | null = null, birth: string | null = null;
async function observedBirth(target: number) {
  try { const text = await readFile(`/proc/${target}/stat`,"utf8"); return text.slice(text.lastIndexOf(")") + 2).split(" ")[19]; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
}
let evidence: unknown;
let sqlFixture: Awaited<ReturnType<typeof brokerDispatchDatabase>> | null = null;
const publicationMode=process.argv.includes("--publication-stop") ? "stop" : process.argv.includes("--publication-workflow") ? "workflow" : process.argv.includes("--publication-draft") ? "draft" : process.argv.includes("--publication-reply") ? "reply" : process.argv.includes("--publication-controller") ? "controller" : process.argv.includes("--publication-cold") ? "cold" : process.argv.includes("--publication-renewal") ? "resume" : null;
const watchMode=process.argv.includes("--broker-watch");
const dispatchMode = process.argv.includes("--broker-dispatch") || publicationMode!==null || watchMode;
try {
  if (dispatchMode) sqlFixture = await brokerDispatchDatabase({publication:publicationMode??undefined,watch:watchMode});
  if(publicationMode || watchMode)for(const path of execFileSync("git",["ls-files","-z","src/service","tests/service","tests/proof","packages/client/src","package.json","package-lock.json"],
    {cwd:fileURLToPath(repository),encoding:"utf8",env:{PATH:process.env.PATH??""}}).split("\0").filter(Boolean))
    inputs.push({path,digest:hash(await readFile(new URL(path,repository)))});
  vm = await VM.create({ sandbox: { vmm: "qemu", qemuPath: qemu, accel: "kvm", cpu: "host", imagePath: image.assetDir, netEnabled: dispatchMode, autoRestart: false },
    ...(sqlFixture ? { tcp: { hosts: sqlFixture.mapping }, dns: { mode: "synthetic", syntheticHostMapping: "per-host" } } : {}),
    httpHooks, vfs: null, rootfs: { mode: "cow", size: "8G" }, tmpfs: {}, env: {}, cpus: 1, memory: "2G", startTimeoutMs: 60000 });
  await vm.start(); pid = z.int().positive().parse(vm.getHostPid()); birth = await observedBirth(pid); assert.ok(birth);
  if(publicationMode || watchMode)process.stderr.write(JSON.stringify({event:"owned_publication_vm_started",pid,birth})+"\n");
  assert.equal((await stat(`/proc/${pid}`)).uid,process.getuid?.());
  const activeVm = vm;
  const hostPrograms = sqlFixture ? await stageBrokerPrograms(vm, "pinned") : [];
  const stagedPaths = new Set<string>();
  async function stage(path: string,bytes: Buffer) {
    await activeVm.fs.mkdir(dirname(join(prefix,path)),{ recursive: true, mode: 0o755 });
    await activeVm.fs.writeFile(join(prefix,path),bytes); stagedPaths.add(path); inputs.push({ path, digest: hash(bytes) });
  }
  async function source(path: string) { await stage(path,await readFile(new URL(path,repository))); }
  const libraries = execFileSync("ldd",["/usr/sbin/blkid"],{ encoding: "utf8", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }, timeout: 5000 })
    .split("\n").map(line => line.split("=>").at(-1)?.trim().split(/\s+/)[0]).filter(path => path?.startsWith("/lib/") || path?.startsWith("/usr/lib/"));
  for (const path of ["/usr/sbin/blkid",...libraries]) {
    assert.ok(path); const bytes = await readFile(path);
    await vm.fs.mkdir(dirname(path),{ recursive: true, mode: 0o755 }); await vm.fs.writeFile(path,bytes);
    const permissions = await vm.exec(["/bin/chmod","0555",path]); assert.equal(permissions.exitCode,0,permissions.stderr);
    inputs.push({ path: `guest-runtime:${path}`, digest: hash(bytes) });
  }
  for (const name of ["job-physical-start.ts", "job-tool-catalog.ts", "job-checkout-stage-contract.ts", "job-checkout-contract.ts", "job-git-source-tree.ts", "job-git-configuration.ts", "job-git-tree-paths.ts", "job-git-bundle-contract.ts", "job-physical-start-contract.ts", "job-workspace-allocation.ts","job-workspace-service.ts","job-workspace-client.ts","job-workspace-contract.ts","job-workspace-snapshot.ts","job-workspace-snapshot-contract.ts",
    "job-runtime-refusal.ts","job-operation-contract.ts","job-candidate-contract.ts","job-candidate-lifecycle.ts","job-candidate-storage.ts","job-candidate-materialization.ts","job-candidates.ts","job-broker-candidates.ts",
    "job-candidate-tree.ts","job-git-objects.ts","job-tools.ts","job-egress-contract.ts","job-tool-progress-protocol.ts","canonical-json.ts"]) await source(`src/service/${name}`);
  await source("tests/proof/candidate-allocator-guest.mts");
  await source("tests/proof/candidate-materialization-guest.mts");
  await source("tests/proof/checkout-stage-guest.mts");
  await source("tests/proof/candidate-allocator-server.mts");
  await source("tests/proof/broker-dispatch-guest.mts");
  await source("tests/proof/broker-watch-proof-contract.ts");
  if(watchMode){await source("tests/proof/broker-watch-driver.mts");await source("tests/proof/broker-watch-fault-child.mts");}
  await source("tests/proof/broker-gh-transport-guest.mts");
  await source("tests/proof/broker-ssh-guest.mts");
  await source("tests/proof/broker-resolver-guest.mts");
  inputs.push({ path: "packaging/coding-tools/quota-guard.h", digest: hash(await readFile(new URL("packaging/coding-tools/quota-guard.h", repository))) });
  async function dependency(local: URL,destination: string) {
    for (const entry of await readdir(local,{ withFileTypes: true })) {
      if (entry.isDirectory()) await dependency(new URL(`${entry.name}/`,local),`${destination}/${entry.name}`);
      else if (entry.isFile()) await stage(`${destination}/${entry.name}`,await readFile(new URL(entry.name,local)));
      else throw new Error("Fixture dependency must contain only directories and files");
    }
  }
  await dependency(new URL("node_modules/zod/",repository),"node_modules/zod");
  if (sqlFixture) {
    const checkoutContext = join(directory, "checkout-context");
    const stagedCheckout = z.strictObject({ inputs: z.array(z.strictObject({ path: z.string(), digest: z.string().regex(/^[a-f0-9]{64}$/) })) }).parse(JSON.parse(
      execFileSync(process.execPath, [fileURLToPath(new URL("scripts/stage-checkout-worker.mjs", repository)), checkoutContext], { encoding: "utf8", timeout: 30000, maxBuffer: 4 * 1024 ** 2 })));
    inputs.push(...stagedCheckout.inputs);
    async function checkoutPayload(local: string, target: string) {
      await activeVm.fs.mkdir(target, { recursive: true, mode: 0o755 });
      for (const entry of await readdir(local, { withFileTypes: true })) {
        if (entry.isDirectory()) await checkoutPayload(join(local, entry.name), join(target, entry.name));
        else { assert.ok(entry.isFile()); await activeVm.fs.writeFile(join(target, entry.name), await readFile(join(local, entry.name))); }
      }
    }
    await checkoutPayload(checkoutContext, "/opt/crew-checkout");
    const readable = await vm.exec(["/bin/chmod", "-R", "a+rX,go-w", "/opt/crew-checkout"]); assert.equal(readable.exitCode, 0, readable.stderr);
    const checkoutLauncher = join(directory, "crew-checkout-launch");
    execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(new URL("packaging/coding-tools/checkout-launch.c", repository)), "-o", checkoutLauncher], { timeout: 30000 });
    inputs.push({ path: "packaging/coding-tools/checkout-launch.c", digest: hash(await readFile(new URL("packaging/coding-tools/checkout-launch.c", repository))) });
    await vm.fs.mkdir("/usr/local/bin", { recursive: true, mode: 0o755 }); await vm.fs.writeFile("/usr/local/bin/crew-checkout-launch", await readFile(checkoutLauncher));
    const checkoutExecutable = await vm.exec(["/bin/sh", "-ec", "cp /usr/bin/node /usr/local/bin/node; chmod 0555 /usr/local/bin/node /usr/local/bin/crew-checkout-launch"]); assert.equal(checkoutExecutable.exitCode, 0, checkoutExecutable.stderr);
    for (const name of ["job-commit-parent.ts", "job-commit-source.ts", "job-commit-contract.ts", "job-qualification-result-contract.ts", "job-runtime-phase-contract.ts", "job-qualification-contract.ts", "job-qualification-worker-contract.ts", "job-qualification-report.ts", "job-candidate-materialization.ts", "job-runtime-qualification-contract.ts", "job-runtime-state.ts", "job-runtime-contract.ts", "job-runtime-checkout-contract.ts", "job-checkout-contract.ts", "job-checkout-import.ts", "job-checkout-install.ts", "job-broker-completion-contract.ts", "job-checkout-source-contract.ts", "job-broker-artifact-contract.ts", "job-broker-artifacts.ts", "job-effect-contract.ts", "job-broker.ts", "job-broker-dispatch.ts", "job-broker-state.ts", "job-broker-processes.ts", "job-broker-facts.ts", "job-broker-contract.ts", "job-broker-launch-contract.ts", "job-broker-worker-contract.ts", "job-broker-wire.ts",
      "job-broker-program-contract.ts", "job-broker-api-contract.ts", "job-broker-client.ts", "job-broker-configuration.ts", "job-broker-service.ts", "job-broker-http.ts", "job-broker-initialize.ts",
      "job-candidate-stream.ts", "job-freeze-contract.ts", "job-candidate-source-contract.ts", "job-effects.ts", "job-effects-contract.ts", "job-runtime-api-contract.ts", "job-egress-coverage.ts", "job-operation-preparation.ts",
      "job-broker-worker.ts", "job-push-read-worker.ts", "job-watch-worker.ts", "job-broker-git.ts", "job-git-source-tree.ts", "job-github.ts", "job-broker-credentials.ts", "job-broker-credential-contract.ts", "job-git-network.ts", "job-git-bundle-contract.ts", "job-github-contract.ts", "job-physical-start.ts", "job-physical-start-contract.ts", "job-tool-catalog.ts"])
      await source(`src/service/${name}`);
    await source("tests/proof/broker-dispatch-driver.mts");
    await source("tests/proof/broker-publication-driver.mts");
    await source("tests/proof/broker-publication-proof-contract.ts");
    if(publicationMode) {
      await source("tests/proof/broker-publication-root-guest.mts");
      await source("tests/proof/broker-publication-hold-worker.mjs");
    }
    await source("tests/service/job-push-readback-fixture.ts");
    await source("tests/proof/broker-artifacts-guest.mts");
    await source("tests/proof/checkout-import-guest.mts");
    await source("tests/proof/checkout-import-child.mts");
    await source("tests/proof/checkout-install-guest.mts");
    await source("tests/proof/checkout-install-child.mts");
    await dependency(new URL("node_modules/yaml/", repository), "node_modules/yaml");
    const seen = new Set<string>();
    async function packageFiles(name: string, require = createRequire(import.meta.url)) {
      if (seen.has(name)) return; seen.add(name);
      const schema = z.object({ name: z.string(), dependencies: z.record(z.string(), z.string()).optional() });
      let directory = dirname(require.resolve(name)), metadata: z.infer<typeof schema> | null = null;
      for (;;) {
        try { const value = schema.parse(JSON.parse(await readFile(join(directory, "package.json"), "utf8"))); if (value.name === name) { metadata = value; break; } }
        catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
        assert.notEqual(directory, "/", "Resolved dependency must have its own manifest"); directory = dirname(directory);
      }
      const manifest = join(directory, "package.json"); assert.ok(metadata);
      await dependency(new URL("./", pathToFileURL(manifest)), "node_modules/" + name);
      for (const child of Object.keys(metadata.dependencies ?? {})) await packageFiles(child, createRequire(manifest));
    }
    await packageFiles("pg");
    await vm.fs.writeFile("/run/crew-broker-dispatch-owned.json", JSON.stringify(sqlFixture.configuration));
    await vm.fs.writeFile("/run/crew-fetch-owned.bundle", sqlFixture.qualificationPrograms.seedBundle);
    await vm.fs.writeFile("/usr/bin/gh",sqlFixture.qualificationPrograms.gh);
    inputs.push({path:"qualified-gh-2.106.0",digest:hash(sqlFixture.qualificationPrograms.gh)});
    await vm.fs.mkdir("/usr/local/share/ca-certificates",{recursive:true,mode:0o755});
    await vm.fs.writeFile("/usr/local/share/ca-certificates/crew-owned-proof.crt",sqlFixture.qualificationPrograms.certificate);
    const trust=await vm.exec(["/bin/sh","-ec","chmod 0555 /usr/bin/gh; update-ca-certificates"]);
    assert.equal(trust.exitCode,0,trust.stderr);
    const caOwnership=await vm.exec(["/bin/sh","-ec","chown -R -h 0:0 /etc/ssl/certs /usr/local/share/ca-certificates; chmod -R go-w /etc/ssl/certs /usr/local/share/ca-certificates"]);
    assert.equal(caOwnership.exitCode,0,caOwnership.stderr);
    for(const entry of await readdir(new URL("src/service/",repository))) if(entry.endsWith(".ts")) inputs.push({path:`src/service/${entry}`,digest:hash(await readFile(new URL(`src/service/${entry}`,repository)))});
    for(const entry of await readdir(new URL("src/service/sql/",repository))) if(entry.endsWith(".sql")) inputs.push({path:`src/service/sql/${entry}`,digest:hash(await readFile(new URL(`src/service/sql/${entry}`,repository)))});
  }
  await stage("node_modules/@birbcrew/client/package.json",await readFile(new URL("packages/client/package.json",repository)));
  for (const entry of await readdir(new URL("packages/client/dist/",repository))) if (entry.endsWith(".js")) {
    await stage(`node_modules/@birbcrew/client/dist/${entry}`,await readFile(new URL(`packages/client/dist/${entry}`,repository)));
  }
  for (const [path,name] of [["tests/proof/checkout-import-launch.c","checkout-import-launch"],["native/job-workspace.c","job-workspace"],["native/job-peer-credentials.c","job-peer-credentials"],["tests/proof/candidate-allocator-capabilities.c","capabilities"],["tests/proof/project-quota-owner-probe.c","project-quota-owner-probe"]]) {
    const bytes = await readFile(new URL(path,repository)); inputs.push({ path, digest: hash(bytes) });
    const binary = join(directory,name);
    execFileSync("cc",["-static","-std=c11","-O2","-Wall","-Wextra","-Werror","-Wl,-z,relro,-z,now",fileURLToPath(new URL(path,repository)),"-o",binary],{ timeout: 30000 });
    const destination=name==="job-peer-credentials"?".proof/bin/job-peer-credentials":`bin/${name}`;
    await stage(destination,await readFile(binary));
    if(name==="job-peer-credentials"){
      const mode=await vm.exec(["/bin/chmod","0555",join(prefix,destination)]);assert.equal(mode.exitCode,0,mode.stderr);
    }
  }
  if (sqlFixture) {
    for (const path of ["native/job-broker-path.h", "native/job-broker-views.h"]) inputs.push({ path, digest: hash(await readFile(new URL(path, repository))) });
    const resolverSource = "tests/proof/broker-resolver-probe.c", resolverBinary = join(directory, "broker-resolver-probe");
    inputs.push({ path: resolverSource, digest: hash(await readFile(new URL(resolverSource, repository))) });
    execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(new URL(resolverSource, repository)), "-o", resolverBinary], { timeout: 30000 });
    await stage("bin/broker-resolver-probe", await readFile(resolverBinary));
    const resolverMode = await vm.exec(["/bin/chmod", "0555", prefix + "/bin/broker-resolver-probe"]); assert.equal(resolverMode.exitCode, 0, resolverMode.stderr);
    for (const [name, destination] of [["job-broker-launch", "bin/job-broker-launch"], ["job-broker-service-launch", "bin/job-broker-service-launch"], ["job-git-credential", "bin/job-git-credential"], ["job-git-push-guard", "hooks/pre-push"]]) {
      const path = `native/${name}.c`; inputs.push({ path, digest: hash(await readFile(new URL(path, repository))) });
      const binary = join(directory, name); execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(new URL(path, repository)), "-o", binary], { timeout: 30000 });
      await stage(destination, await readFile(binary));
      const mode = await vm.exec(["/bin/chmod", "0555", join(prefix, destination)]); assert.equal(mode.exitCode, 0, mode.stderr);
    }
  }
  inputs.push(await stageServiceImports({repository,paths:[...stagedPaths],stage}));
  await stage("package.json",Buffer.from('{"type":"module","private":true}'));
  const permissions = await vm.exec(["/bin/chmod","0555",`${prefix}/bin/checkout-import-launch`, `${prefix}/bin/job-workspace`,`${prefix}/bin/capabilities`,`${prefix}/bin/project-quota-owner-probe`]); assert.equal(permissions.exitCode,0,permissions.stderr);
  const result = await vm.exec(["/usr/bin/node",`${prefix}/tests/proof/candidate-allocator-guest.mts`],{ env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(120000) });
  assert.equal(result.exitCode,0,result.stderr);
  const verified = z.object({ evidence: z.object({ privilegedCandidateAllocator: z.literal("passed"), scope: z.literal("actual-allocator-and-private-unix-api"),
    kernelPeerCredentials:z.literal(true),sameGroupOtherUidDenied:z.literal(true),identityHeaderSpoofDenied:z.literal(true),
    productionSystemdDockerStack: z.literal("not_exercised"), noNewPrivilegesAndProductionCapabilityBound: z.literal(true),
    kernelProjectQuota: z.literal(true), actualRetainedBlobEDQUOT: z.literal(true), poolReserveUsesFilesystemView: z.literal(true), quotaRefusesDuplicateRetainedBytes: z.literal(true), sameBootDaemonDeathAndLostReplyRecovered: z.literal(true),
    pendingSealWaitedForCallback: z.literal(true), immutablePrivateZeroPermissionBytes: z.literal(true), sourcePermissionsUnchanged: z.literal(true),
    staleFirstDispatchRefused: z.literal(true), sealedAdoptionCannotReactivate: z.literal(true), missingRegistryHeld: z.literal(true),
    brokerCandidateRead: z.object({ immutableOriginalBytes: z.literal(true), noWriterCleanup: z.literal(true), missingArtifactsHeld: z.literal(true), cancelledReaderClosed: z.literal(true), missingInspectionDidNotAllocate: z.literal(true) }) }).passthrough(),
    ownedDaemonReaped: z.literal(true), ownedPoolUnmountedAndLoopDetached: z.literal(true) }).parse(JSON.parse(result.stdout));
  if(sqlFixture) {
    const tlsProbe=await vm.exec(["/usr/bin/env","-i",`${prefix}/bin/node`,"--disable-sigusr1","--use-system-ca","--input-type=module","-e",`import tls from 'node:tls';await new Promise((resolve,reject)=>{const socket=tls.connect({host:'api.github.com',port:443,servername:'api.github.com'},()=>{socket.end();resolve();});const timer=setTimeout(()=>socket.destroy(new Error('owned TLS probe deadline')),10000);socket.once('error',reject);socket.once('close',()=>clearTimeout(timer));});process.stdout.write('owned TLS trust passed\\n');`],{signal:AbortSignal.timeout(15000)});
    assert.equal(tlsProbe.exitCode,0,tlsProbe.stderr);
    const workerImport=await vm.exec([`${prefix}/bin/node`,"--use-system-ca","--input-type=module","-e",`await import(${JSON.stringify(prefix+"/src/service/job-broker-worker.ts")})`]);
    assert.equal(workerImport.exitCode,0,workerImport.stderr);
  }
  // The extra Native/SQL journey has its own window alongside the existing
  // physical broker window; ordinary dispatch keeps its original deadline.
  const brokerResult = await vm.exec(["/usr/bin/node", `${prefix}/tests/proof/candidate-allocator-guest.mts`, "--broker-workspaces", ...(sqlFixture ? ["--broker-dispatch"] : [])], { env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(120000+(watchMode?watchProofJobCount*120000:publicationMode?120000:0)) });
  assert.equal(brokerResult.exitCode, 0, brokerResult.stderr);
  const brokerVerified = z.strictObject({ evidence: z.object({ privilegedCandidateAllocator: z.literal("passed"),
    brokerEvidence: z.object({ sharedProjectAndBudget: z.literal(true), exactPrivateRootAndCredentialOwnership: z.literal(true),
      kernelBrokerWriteEDQUOT: z.literal(true), clientUid: z.literal(2000), missingKnownViewRefused: z.literal(true), repeatedAllocationSameLease: z.literal(true), inputCannotSelectUidOrPath: z.literal(true) }).passthrough(), checkoutStages: z.strictObject({ actualPrivateAllocatorStage: z.literal(true), lostReplyAndRestartRetainedOriginalReceipt: z.literal(true), missingV3HistoryHeld: z.literal(true), staleOrChangedRequestRefused: z.literal(true), occupiedStagePreserved: z.literal(true), intentNeverRecreated: z.literal(true), pendingSealWaitedForStageIO: z.literal(true), actualAllocatorKilledBeforeMutation: z.literal(true), sealedPreparationHasNoSideEffects: z.literal(true), historicalInspectionAfterSeal: z.literal(true), historicalInspectionAfterAdoption: z.literal(true) }) }).passthrough(),
    ownedDaemonReaped: z.literal(true), ownedPoolUnmountedAndLoopDetached: z.literal(true) }).parse(JSON.parse(brokerResult.stdout));
  const descriptors = await Promise.allSettled((await readdir(`/proc/${pid}/fd`)).map(fd => readlink(`/proc/${pid}/fd/${fd}`)));
  assert.ok(descriptors.some(result => result.status === "fulfilled" && result.value.includes("kvm-vm")));
  assert.equal(await observedBirth(pid),birth);
  evidence = { hostPrograms, currentHostAllocatorVm: "passed", imageId, qemuPid: pid, qemuBirth: birth, actualKvmDescriptorObserved: true, ...verified, brokerWorkspaceProof: brokerVerified,
    ...(sqlFixture ? { actualSqlProof: await sqlFixture.verify() } : {}), inputs };
} finally {
  await vm?.close();
  if (pid) { for (let count = 0; count < 100 && await observedBirth(pid) === birth; count++) await delay(10); assert.notEqual(await observedBirth(pid),birth); }
  if((publicationMode || watchMode) && pid)process.stderr.write(JSON.stringify({event:"owned_publication_vm_reaped",pid,birth})+"\n");
  await rm(directory,{ recursive: true, force: true });
  await sqlFixture?.close();
}
process.stdout.write(JSON.stringify({ evidence, ownedVmReaped: true }) + "\n");
