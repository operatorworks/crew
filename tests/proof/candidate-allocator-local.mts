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

assert.equal(process.platform,"linux"); assert.equal(process.versions.node,"24.22.3");
const arch = z.enum(["arm64","x64"]).parse(process.arch), imageId = arch === "arm64" ? "54dcf475-f250-58af-9aec-79b62dab0ad1" : "4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9";
await access("/dev/kvm",constants.R_OK | constants.W_OK);
const qemu = process.env.CREW_GONDOLIN_QEMU_PATH ?? (arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64");
if (isAbsolute(qemu)) process.env.PATH = dirname(qemu) + ":" + (process.env.PATH ?? "");
const image = await ensureImageSelector(imageId,arch === "arm64" ? "aarch64" : "x86_64"), directory = await mkdtemp(join(tmpdir(),"crew-candidate-allocator-"));
const repository = new URL("../../",import.meta.url), prefix = "/opt/crew-candidate-allocator";
const inputs: Array<{ path: string; digest: string }> = [];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
for (const path of ["tests/proof/candidate-allocator-local.mts", "tests/proof/broker-dispatch-fixture.mts"]) inputs.push({ path, digest: hash(await readFile(new URL(path, repository))) });
const { httpHooks } = createHttpHooks({ allowedHosts: [] });
let vm: VM | null = null, pid: number | null = null, birth: string | null = null;
async function observedBirth(target: number) {
  try { const text = await readFile(`/proc/${target}/stat`,"utf8"); return text.slice(text.lastIndexOf(")") + 2).split(" ")[19]; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
}
let evidence: unknown;
let sqlFixture: Awaited<ReturnType<typeof brokerDispatchDatabase>> | null = null;
const dispatchMode = process.argv.includes("--broker-dispatch");
try {
  if (dispatchMode) sqlFixture = await brokerDispatchDatabase();
  vm = await VM.create({ sandbox: { vmm: "qemu", qemuPath: qemu, accel: "kvm", cpu: "host", imagePath: image.assetDir, netEnabled: dispatchMode, autoRestart: false },
    ...(sqlFixture ? { tcp: { hosts: sqlFixture.mapping }, dns: { mode: "synthetic", syntheticHostMapping: "per-host" } } : {}),
    httpHooks, vfs: null, rootfs: { mode: "cow", size: "8G" }, tmpfs: {}, env: {}, cpus: 1, memory: "2G", startTimeoutMs: 60000 });
  await vm.start(); pid = z.int().positive().parse(vm.getHostPid()); birth = await observedBirth(pid); assert.ok(birth);
  assert.equal((await stat(`/proc/${pid}`)).uid,process.getuid?.());
  const activeVm = vm;
  async function stage(path: string,bytes: Buffer) {
    await activeVm.fs.mkdir(dirname(join(prefix,path)),{ recursive: true, mode: 0o755 });
    await activeVm.fs.writeFile(join(prefix,path),bytes); inputs.push({ path, digest: hash(bytes) });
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
  for (const name of ["job-workspace-allocation.ts","job-workspace-service.ts","job-workspace-client.ts","job-workspace-contract.ts","job-workspace-snapshot.ts","job-workspace-snapshot-contract.ts",
    "job-runtime-state.ts","job-operation-contract.ts","job-candidate-contract.ts","job-candidate-lifecycle.ts","job-candidate-storage.ts","job-candidates.ts","job-broker-candidates.ts",
    "job-candidate-tree.ts","job-git-objects.ts","job-tools.ts","job-egress-contract.ts","job-tool-progress-protocol.ts","canonical-json.ts"]) await source(`src/service/${name}`);
  await source("tests/proof/candidate-allocator-guest.mts");
  await source("tests/proof/candidate-allocator-server.mts");
  await source("tests/proof/broker-dispatch-guest.mts");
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
    for (const name of ["job-broker.ts", "job-broker-dispatch.ts", "job-broker-state.ts", "job-broker-processes.ts", "job-broker-facts.ts", "job-broker-contract.ts", "job-broker-launch-contract.ts", "job-broker-worker-contract.ts", "job-broker-wire.ts",
      "job-broker-program-contract.ts", "job-broker-api-contract.ts", "job-broker-client.ts", "job-broker-configuration.ts", "job-broker-service.ts", "job-broker-initialize.ts",
      "job-effects.ts", "job-effects-contract.ts", "job-runtime-api-contract.ts", "job-egress-coverage.ts", "job-operation-preparation.ts",
      "job-broker-worker.ts", "job-broker-credentials.ts", "job-broker-credential-contract.ts", "job-git-network.ts", "job-git-bundle-contract.ts", "job-github-contract.ts", "job-physical-start.ts", "job-physical-start-contract.ts", "job-tool-catalog.ts"])
      await source(`src/service/${name}`);
    await source("tests/proof/broker-dispatch-driver.mts");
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
  }
  await stage("node_modules/@birbcrew/client/package.json",await readFile(new URL("packages/client/package.json",repository)));
  for (const entry of await readdir(new URL("packages/client/dist/",repository))) if (entry.endsWith(".js")) {
    await stage(`node_modules/@birbcrew/client/dist/${entry}`,await readFile(new URL(`packages/client/dist/${entry}`,repository)));
  }
  for (const [path,name] of [["native/job-workspace.c","job-workspace"],["tests/proof/candidate-allocator-capabilities.c","capabilities"],["tests/proof/project-quota-owner-probe.c","project-quota-owner-probe"]]) {
    const bytes = await readFile(new URL(path,repository)); inputs.push({ path, digest: hash(bytes) });
    const binary = join(directory,name);
    execFileSync("cc",["-static","-std=c11","-O2","-Wall","-Wextra","-Werror","-Wl,-z,relro,-z,now",fileURLToPath(new URL(path,repository)),"-o",binary],{ timeout: 30000 });
    await stage(`bin/${name}`,await readFile(binary));
  }
  if (sqlFixture) {
    for (const path of ["native/job-broker-path.h", "native/job-broker-views.h"]) inputs.push({ path, digest: hash(await readFile(new URL(path, repository))) });
    for (const [name, destination] of [["job-broker-launch", "bin/job-broker-launch"], ["job-broker-service-launch", "bin/job-broker-service-launch"], ["job-git-credential", "bin/job-git-credential"], ["job-git-push-guard", "hooks/pre-push"]]) {
      const path = `native/${name}.c`; inputs.push({ path, digest: hash(await readFile(new URL(path, repository))) });
      const binary = join(directory, name); execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fileURLToPath(new URL(path, repository)), "-o", binary], { timeout: 30000 });
      await stage(destination, await readFile(binary));
      const mode = await vm.exec(["/bin/chmod", "0555", join(prefix, destination)]); assert.equal(mode.exitCode, 0, mode.stderr);
    }
  }
  await stage("package.json",Buffer.from('{"type":"module","private":true}'));
  const permissions = await vm.exec(["/bin/chmod","0555",`${prefix}/bin/job-workspace`,`${prefix}/bin/capabilities`,`${prefix}/bin/project-quota-owner-probe`]); assert.equal(permissions.exitCode,0,permissions.stderr);
  const result = await vm.exec(["/usr/bin/node",`${prefix}/tests/proof/candidate-allocator-guest.mts`],{ env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(120000) });
  assert.equal(result.exitCode,0,result.stderr);
  const verified = z.object({ evidence: z.object({ privilegedCandidateAllocator: z.literal("passed"), scope: z.literal("actual-allocator-and-private-unix-api"),
    productionSystemdDockerStack: z.literal("not_exercised"), noNewPrivilegesAndProductionCapabilityBound: z.literal(true),
    kernelProjectQuota: z.literal(true), actualRetainedBlobEDQUOT: z.literal(true), poolReserveUsesFilesystemView: z.literal(true), quotaRefusesDuplicateRetainedBytes: z.literal(true), sameBootDaemonDeathAndLostReplyRecovered: z.literal(true),
    pendingSealWaitedForCallback: z.literal(true), immutablePrivateZeroPermissionBytes: z.literal(true), sourcePermissionsUnchanged: z.literal(true),
    staleFirstDispatchRefused: z.literal(true), sealedAdoptionCannotReactivate: z.literal(true), missingRegistryHeld: z.literal(true),
    brokerCandidateRead: z.object({ immutableOriginalBytes: z.literal(true), noWriterCleanup: z.literal(true), missingArtifactsHeld: z.literal(true), cancelledReaderClosed: z.literal(true), missingInspectionDidNotAllocate: z.literal(true) }) }).passthrough(),
    ownedDaemonReaped: z.literal(true), ownedPoolUnmountedAndLoopDetached: z.literal(true) }).parse(JSON.parse(result.stdout));
  const brokerResult = await vm.exec(["/usr/bin/node", `${prefix}/tests/proof/candidate-allocator-guest.mts`, "--broker-workspaces", ...(sqlFixture ? ["--broker-dispatch"] : [])], { env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(120000) });
  assert.equal(brokerResult.exitCode, 0, brokerResult.stderr);
  const brokerVerified = z.strictObject({ evidence: z.object({ privilegedCandidateAllocator: z.literal("passed"),
    brokerEvidence: z.object({ sharedProjectAndBudget: z.literal(true), exactPrivateRootAndCredentialOwnership: z.literal(true),
      kernelBrokerWriteEDQUOT: z.literal(true), clientUid: z.literal(2000), missingKnownViewRefused: z.literal(true), repeatedAllocationSameLease: z.literal(true), inputCannotSelectUidOrPath: z.literal(true) }).passthrough() }).passthrough(),
    ownedDaemonReaped: z.literal(true), ownedPoolUnmountedAndLoopDetached: z.literal(true) }).parse(JSON.parse(brokerResult.stdout));
  const descriptors = await Promise.allSettled((await readdir(`/proc/${pid}/fd`)).map(fd => readlink(`/proc/${pid}/fd/${fd}`)));
  assert.ok(descriptors.some(result => result.status === "fulfilled" && result.value.includes("kvm-vm")));
  assert.equal(await observedBirth(pid),birth);
  evidence = { currentHostAllocatorVm: "passed", imageId, qemuPid: pid, qemuBirth: birth, actualKvmDescriptorObserved: true, ...verified, brokerWorkspaceProof: brokerVerified,
    ...(sqlFixture ? { actualSqlProof: await sqlFixture.verify() } : {}), inputs };
} finally {
  await vm?.close();
  if (pid) { for (let count = 0; count < 100 && await observedBirth(pid) === birth; count++) await delay(10); assert.notEqual(await observedBirth(pid),birth); }
  await rm(directory,{ recursive: true, force: true });
  await sqlFixture?.close();
}
process.stdout.write(JSON.stringify({ evidence, ownedVmReaped: true }) + "\n");
