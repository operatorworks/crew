import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm, stat, access, constants, readdir, readlink } from "node:fs/promises";
import { dirname, join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { VM, createHttpHooks, ensureImageSelector, loadAssetManifest } from "@earendil-works/gondolin";
import { z } from "zod";
import { codingToolRequest, codingToolOutcome } from "../../src/service/job-tools.ts";
import { lastCommandProgress } from "../../src/service/job-tool-progress-protocol.ts";

assert.equal(process.platform, "linux");
const architecture = z.enum(["arm64", "x64"]).parse(process.arch);
await access("/dev/kvm", constants.R_OK | constants.W_OK);
const qemuName = architecture === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
const qemu = process.env.CREW_GONDOLIN_QEMU_PATH ?? qemuName;
if (isAbsolute(qemu)) process.env.PATH = dirname(qemu) + ":" + (process.env.PATH ?? "");
const qemuVersion = execFileSync(qemu, ["--version"], { encoding: "utf8", timeout: 5000 }).split("\n")[0];
const builds = { arm64: "54dcf475-f250-58af-9aec-79b62dab0ad1", x64: "4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9" };
const image = await ensureImageSelector(builds[architecture], architecture === "arm64" ? "aarch64" : "x86_64");
const manifest = loadAssetManifest(image.assetDir);
assert.ok(manifest); assert.ok(manifest.buildId); assert.ok(manifest.checksums);
assert.equal(manifest.buildId, builds[architecture]);
const directory = await mkdtemp(join(tmpdir(), "crew-local-vm-"));
const source = await readFile(new URL("../../packaging/coding-tools/tool.mjs", import.meta.url), "utf8");
const dockerfile = await readFile(new URL("../../packaging/coding-tools/Dockerfile", import.meta.url), "utf8");
const entrypointLine = /^ENTRYPOINT (.+)$/m.exec(dockerfile); assert.ok(entrypointLine);
const entrypoint = z.array(z.string()).min(2).parse(JSON.parse(entrypointLine[1]));
assert.equal(entrypoint[0], "/usr/local/bin/crew-tool-launch"); assert.equal(entrypoint[1], "/usr/local/bin/node"); assert.equal(entrypoint.at(-1), "/opt/crew-tool.mjs");
const launcherSource = new URL("../../packaging/coding-tools/tool-launch.c", import.meta.url), quotaHeader = new URL("../../packaging/coding-tools/quota-guard.h", import.meta.url);
const launcher = join(directory, "crew-tool-launch");
execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wl,-z,relro,-z,now", launcherSource.pathname, "-o", launcher], { timeout: 30000 });
const launcherBytes = await readFile(launcher), syscallSource = new URL("tests/proof/quota-guard-syscalls.c", new URL("../../", import.meta.url));
const syscallProbe = join(directory, "quota-guard-probe");
execFileSync("cc", ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", syscallSource.pathname, "-o", syscallProbe], { timeout: 30000 });
const syscallBytes = await readFile(syscallProbe);
const hostCanary = join(directory, "host-only"), canary = randomUUID(); await writeFile(hostCanary, canary, { mode: 0o600 });
const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
const owned: Array<{ vm: VM; pid: number; birth: string }> = [];
const accelerationReceipt = z.strictObject({ pid: z.int().positive(), birth: z.string().regex(/^[0-9]+$/),
  executable: z.string().endsWith(`/${qemuName}`), vmDescriptor: z.string().refine(value => value.startsWith("anon_inode:") && value.includes("kvm-vm")) });
const accelerationReceipts: z.infer<typeof accelerationReceipt>[] = [];
const checks: string[] = [];
async function birth(pid: number) {
  try {
    const record = await readFile(`/proc/${pid}/stat`, "utf8");
    return z.string().regex(/^\d+$/).parse(record.slice(record.lastIndexOf(")") + 2).split(" ")[19]);
  } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
}
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
async function create() {
  const { httpHooks } = createHttpHooks({ allowedHosts: [] });
  const vm = await VM.create({ sandbox: { vmm: "qemu", qemuPath: qemu, accel: "kvm", cpu: "host",
    imagePath: image.assetDir, netEnabled: false, autoRestart: false }, httpHooks, vfs: null, env: {}, cpus: 1, memory: "512M", startTimeoutMs: 60_000 });
  try {
    await vm.start();
    const pid = z.int().positive().parse(vm.getHostPid()), started = await birth(pid); assert.ok(started);
    assert.equal((await stat(`/proc/${pid}`)).uid, process.getuid?.());
    owned.push({ vm, pid, birth: started });
    await vm.fs.mkdir("/workspace", { mode: 0o700, recursive: true });
    await vm.fs.writeFile("/opt/crew-tool.mjs", source);
    await vm.fs.writeFile("/opt/crew-quota-probe", syscallBytes);
    assert.equal((await vm.exec(["/bin/chmod", "0555", "/opt/crew-quota-probe"])).exitCode, 0);
    await vm.fs.mkdir("/usr/local/bin", { recursive: true });
    await vm.fs.writeFile("/usr/local/bin/crew-tool-launch", launcherBytes);
    assert.equal((await vm.exec(["/bin/cp", "/usr/bin/node", "/usr/local/bin/node"])).exitCode, 0);
    assert.equal((await vm.exec(["/bin/chmod", "0555", "/usr/local/bin/crew-tool-launch", "/usr/local/bin/node"])).exitCode, 0);
    const setup = await vm.exec(["/bin/sh", "-c", "chown 65534:65534 /workspace; chmod 0444 /opt/crew-tool.mjs"]); assert.equal(setup.exitCode, 0);
    // Observe the running guest after actual I/O, rather than sampling a
    // launcher/exec transition's command line immediately after start().
    assert.equal(await birth(pid),started);
    const descriptors = await Promise.allSettled((await readdir(`/proc/${pid}/fd`)).map(fd => readlink(`/proc/${pid}/fd/${fd}`)));
    const targets: string[] = [];
    for (const result of descriptors) {
      if (result.status === "fulfilled") targets.push(result.value);
      else if (!(result.reason instanceof Error && "code" in result.reason && result.reason.code === "ENOENT")) throw result.reason;
    }
    accelerationReceipts.push(accelerationReceipt.parse({ pid, birth: started, executable: await readlink(`/proc/${pid}/exe`),
      vmDescriptor: targets.find(value => value.startsWith("anon_inode:") && value.includes("kvm-vm")) }));
    return vm;
  } catch (error) { await vm.close(); throw error; }
}
async function invokeTool(vm: VM, input: unknown) {
  // The production tool reads a root-owned, read-only input. Repository code
  // runs as nobody, with no host mount, network, or inherited host environment.
  await vm.fs.writeFile("/run/crew-input.json", JSON.stringify(input));
  assert.equal((await vm.exec(["/bin/chmod", "0444", "/run/crew-input.json"])).exitCode, 0);
  const launch = entrypoint.map(quote).join(" ");
  const result = await vm.exec(["/bin/su", "-s", "/bin/sh", "nobody", "-c", launch], {
    env: { CREW_JOB_TOOL_RUNNER: "1", HOME: "/tmp", NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(20_000) });
  const output: unknown = JSON.parse(result.stdout);
  assert.ok(Buffer.byteLength(result.stdout) <= 32 * 1024);
  return { output, exitCode: result.exitCode, progress: lastCommandProgress(result.stderr), stderr: result.stderr };
}
async function tool(vm: VM, input: unknown) {
  const request = codingToolRequest.parse(input), result = await invokeTool(vm, request);
  return { output: result.output, progress: result.progress, ...codingToolOutcome(result.output, request.kind, result.exitCode) };
}
async function close(vm: VM) {
  const receipt = owned.find(item => item.vm === vm); assert.ok(receipt);
  await vm.close();
  for (let count = 0; count < 100 && await birth(receipt.pid) === receipt.birth; count++) await delay(10);
  assert.notEqual(await birth(receipt.pid), receipt.birth, "The original QEMU process must be gone before declaring the guest stopped");
}
async function workspaceCapture(vm: VM) {
  const repository = new URL("../../", import.meta.url), prefix = "/opt/crew-capture";
  const files: Array<{ local: URL; path: string }> = [];
  for (const name of ["job-checkout-stage-contract.ts", "job-checkout-contract.ts", "job-git-source-tree.ts", "job-git-bundle-contract.ts", "job-physical-start-contract.ts", "job-workspace-snapshot.ts", "job-workspace-snapshot-contract.ts", "job-workspace-client.ts", "job-workspace-contract.ts", "job-runtime-refusal.ts",
    "canonical-json.ts", "job-tools.ts", "job-egress-contract.ts", "job-tool-progress-protocol.ts", "job-candidate-contract.ts",
    "job-candidate-storage.ts", "job-candidates.ts", "job-candidate-tree.ts", "job-git-objects.ts", "job-operation-contract.ts", "job-candidate-lifecycle.ts"]) {
    files.push({ local: new URL(`src/service/${name}`, repository), path: `src/service/${name}` });
  }
  files.push({ local: new URL("tests/proof/workspace-snapshot-guest.mts", repository), path: "tests/proof/workspace-snapshot-guest.mts" });
  files.push({ local: new URL("tests/proof/candidate-capture-guest.mts", repository), path: "tests/proof/candidate-capture-guest.mts" });
  async function dependency(directory: URL, destination: string) {
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (file.isDirectory()) await dependency(new URL(file.name + "/", directory), `${destination}/${file.name}`);
      else if (file.name.endsWith(".js") || file.name === "package.json") files.push({ local: new URL(file.name, directory), path: `${destination}/${file.name}` });
    }
  }
  await dependency(new URL("node_modules/zod/", repository), "node_modules/zod");
  await dependency(new URL("packages/client/dist/", repository), "node_modules/@birbcrew/client/dist");
  files.push({ local: new URL("packages/client/package.json", repository), path: "node_modules/@birbcrew/client/package.json" });
  const sourceDigests: Array<{ path: string; digest: string }> = [];
  for (const file of files) {
    const contents = await readFile(file.local);
    await vm.fs.mkdir(dirname(`${prefix}/${file.path}`), { recursive: true });
    await vm.fs.writeFile(`${prefix}/${file.path}`, contents);
    if (!file.path.startsWith("node_modules/")) sourceDigests.push({ path: file.path, digest: createHash("sha256").update(contents).digest("hex") });
  }
  await vm.fs.writeFile(`${prefix}/package.json`, '{"type":"module"}');
  const result = await vm.exec(["/usr/bin/node", `${prefix}/tests/proof/workspace-snapshot-guest.mts`], { env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(30000) });
  assert.equal(result.exitCode, 0, result.stderr);
  const receipt = z.object({ rootWorkspaceCapture: z.literal("passed"), node: z.string(), serviceAccountReadDenied: z.literal(true),
    exactPrivateContentAndModes: z.literal(true), zeroPermissionFileCapturedWithoutMutation: z.literal(true), durableReplay: z.literal(true) })
    .parse(JSON.parse(result.stdout));
  checks.push("production workspace traversal reads private tool-owned files as the allocator, preserves modes, refuses aliases and replays its retained capture");
  const candidateResult = await vm.exec(["/usr/bin/node", `${prefix}/tests/proof/candidate-capture-guest.mts`], { env: { NODE_OPTIONS: "", NODE_PATH: "" }, signal: AbortSignal.timeout(30000) });
  assert.equal(candidateResult.exitCode,0,candidateResult.stderr);
  const candidateBytes = z.object({ privilegedCandidateBytes: z.literal("passed"), scope: z.literal("allocator-library-only"), node: z.string(),
    serviceAccountReadDenied: z.literal(true), privateAndZeroPermissionBytesRetained: z.literal(true), sourcePermissionsUnchanged: z.literal(true),
    unselectedDependenciesExcluded: z.literal(true), safeLinksOnly: z.literal(true), durableReplay: z.literal(true), kernelProjectQuota: z.literal("not_exercised"),
    manifestDigest: z.string().regex(/^[a-f0-9]{64}$/), treeDigest: z.string().regex(/^[a-f0-9]{64}$/) }).parse(JSON.parse(candidateResult.stdout));
  checks.push("privileged candidate library retains selected private/zero-permission bytes without permission changes; project quota and production supervisor remain separate qualifications");
  return { ...receipt, candidateBytes, sourceDigests };
}
const evidence = await (async () => { try {
  const first = await create(), second = await create();
  const quotaGuard = await tool(first, { kind: "command", purpose: "test", command: "/opt/crew-quota-probe" });
  assert.equal(quotaGuard.isError, false);
  const quotaOutput = z.object({ stdout: z.object({ text: z.string() }) }).parse(quotaGuard.output);
  z.strictObject({ project: z.literal(1), flags: z.literal(1), compat: z.literal(1), inspection: z.literal(9) }).parse(JSON.parse(quotaOutput.stdout.text));
  checks.push("quota metadata mutation is denied in actual command descendants while inspection remains available");
  const workspaceCaptureReceipt = await workspaceCapture(first);
  const text = "\ufeff  Preserve e\u0301 exactly.\n\tsecond line\n";
  const created = await tool(first, { kind: "write", path: "exact.txt", text, expectedDigest: null }); assert.equal(created.isError, false);
  const read = z.object({ text: z.string(), digest: z.string() }).parse((await tool(first, { kind: "read", path: "exact.txt" })).output);
  assert.equal(read.text, text);
  assert.equal((await tool(first, { kind: "patch", path: "exact.txt", oldText: "second", newText: "patched", expectedDigest: read.digest })).isError, false);
  assert.equal((await tool(first, { kind: "write", path: "exact.txt", text: "stale", expectedDigest: read.digest })).isError, true);
  assert.equal((await tool(second, { kind: "read", path: "exact.txt" })).isError, true);
  assert.equal((await tool(first, { kind: "list" })).isError, false);
  assert.equal((await tool(first, { kind: "search", text: "patched" })).isError, false);
  checks.push("exact UTF-8, guarded edits, stale write refusal, isolated sibling workspace, list and search");
  const nullText = "\ufeff\u0000 e\u0301 é 🪶\r\n";
  assert.equal((await tool(first, { kind: "write", path: "null.txt", text: nullText, expectedDigest: null })).isError, false);
  assert.equal(z.object({ text: z.string() }).parse((await tool(first, { kind: "read", path: "null.txt" })).output).text, nullText);
  // Bypass host validation to exercise the actual container boundary too.
  for (const request of [{ kind: "write", path: "invalid-unicode-write", text: "bad\ud800", expectedDigest: null },
    { kind: "command", command: "printf changed > invalid-unicode-command; \ud800", purpose: "test" }]) {
    const refused = await invokeTool(first, request);
    assert.equal(refused.exitCode, 1); assert.deepEqual(refused.output, { kind: "failed", code: "invalid_input" });
  }
  for (const path of ["invalid-unicode-write", "invalid-unicode-command"]) assert.equal((await tool(first, { kind: "read", path })).isError, true);
  assert.equal((await tool(first, { kind: "write", path: "alias-\ufffd.txt", text: "Must not alias malformed paths", expectedDigest: null })).isError, false);
  const invalidPath = await invokeTool(first, { kind: "read", path: "alias-\ud800.txt" });
  assert.equal(invalidPath.exitCode, 1); assert.deepEqual(invalidPath.output, { kind: "failed", code: "invalid_path" });
  checks.push("valid NUL/Unicode file bytes survive; malformed Unicode cannot change a file, execute a command, or alias a path");
  const streaming = await invokeTool(first, { kind: "command", purpose: "test", command: "printf progress-start; sleep 1; printf progress-end; printf diagnostic >&2" });
  assert.equal(streaming.exitCode, 0);
  const reports = streaming.stderr.split("\n").filter(Boolean).map(line => lastCommandProgress(line + "\n"));
  assert.ok(reports.length >= 2); assert.equal(reports[0]?.stdout.text, "progress-start");
  assert.equal(streaming.progress?.stdout.text, "progress-startprogress-end"); assert.equal(streaming.progress?.stderr.text, "diagnostic");
  assert.equal(z.object({ stdout: z.object({ text: z.string() }) }).parse(streaming.output).stdout.text, "progress-startprogress-end");
  checks.push("bounded command progress precedes the unchanged final stdout result; stderr remains display data");
  const isolated = await tool(first, { kind: "command", purpose: "test", command: `test ! -e ${quote(hostCanary)} && test -z "$OPENCODE_GO_API_KEY" && test -z "$GH_TOKEN" && test -z "$SSH_AUTH_SOCK" && test ! -e /var/run/docker.sock && printf isolated` });
  assert.equal(isolated.isError, false); checks.push("synthetic host canary, credentials and Docker socket absent");
  const inspector = `const http=require('node:http');setTimeout(()=>{const request=http.get('http://127.0.0.1:9229/json/list',response=>{response.resume();process.exit(42)});request.on('error',error=>{if(error.code!=='ECONNREFUSED')process.exit(43);process.stdout.write('inspector_denied');process.exit(37)});request.setTimeout(1500,()=>process.exit(44))},100)`;
  const denied = await tool(first, { kind: "command", purpose: "test", command: `kill -USR1 "$PPID" || exit 45; node -e ${quote(inspector)}` });
  const commandResult = z.object({ exitCode: z.number(), stdout: z.object({ text: z.string() }) }).parse(denied.output);
  assert.equal(commandResult.exitCode, 37); assert.equal(commandResult.stdout.text, "inspector_denied");
  checks.push("repository signals cannot activate the trusted Node wrapper's inspector");
  assert.equal((await tool(first, { kind: "command", purpose: "test", command: "exit 42" })).isError, true);
  const timeout = await tool(first, { kind: "command", purpose: "test", command: "trap '' TERM; while :; do sleep 1; done", timeoutMs: 50 });
  assert.equal(timeout.isError, true); assert.equal(z.object({ timedOut: z.boolean() }).parse(timeout.output).timedOut, true);
  checks.push("nonzero command and TERM-ignoring timeout remain errors");
  assert.equal((await tool(first, { kind: "command", purpose: "test", command: "node -e 'setInterval(()=>require(\"node:fs\").appendFileSync(\"heartbeat\",\"x\"),20)' >/dev/null 2>&1 & printf launched" })).isError, false);
  await delay(200); assert.ok((await first.fs.stat("/workspace/heartbeat")).size > 0);
  await close(first);
  assert.equal((await tool(second, { kind: "write", path: "still-live.txt", text: "Sibling survived", expectedDigest: null })).isError, false);
  await close(second); checks.push("detached guest work dies with its reaped VM; sibling remains usable");
  return { localGondolinTools: "passed", gondolinVersion: "0.14.0", nodeVersion: process.versions.node, qemuVersion, architecture,
    guestBuildId: manifest.buildId, guestChecksums: manifest.checksums, sourceDigest: createHash("sha256").update(source).digest("hex"),
    quotaGuardSourceDigest: createHash("sha256").update(await readFile(quotaHeader)).digest("hex"),
    launcherSourceDigest: createHash("sha256").update(await readFile(launcherSource)).digest("hex"),
    launcherDigest: createHash("sha256").update(launcherBytes).digest("hex"),
    syscallProbeSourceDigest: createHash("sha256").update(await readFile(syscallSource)).digest("hex"),
    backend: "qemu-kvm", accelerationReceipts, checks, workspaceCaptureReceipt, stoppedRunners: owned.map(({ pid, birth }) => ({ pid, birth, machineBoot: boot })) };
} finally {
  const cleanup = await Promise.allSettled(owned.map(({ vm }) => close(vm)));
  const failed = cleanup.find(result => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  await rm(directory, { recursive: true, force: true });
} })();
process.stdout.write(JSON.stringify(evidence) + "\n");
