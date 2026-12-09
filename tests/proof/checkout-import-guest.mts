import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, chown, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { checkoutImport, checkoutImportReceipt, checkoutStageName, checkoutStageReceipt, checkoutWorkerResult } from "../../src/service/job-checkout-contract.ts";
import { brokerWorkspaceLease, workspaceLease } from "../../src/service/job-workspace-contract.ts";
import { gitSourceTree } from "../../src/service/job-git-source-tree.ts";
import { qualifyCheckoutInstallation } from "./checkout-install-guest.mts";

/** Actual unprivileged import under the allocator's existing project quota.
 * This qualifies the importer, not Docker, runtime installation or its journal. */
export async function qualifyCheckoutImport(input: { request: z.infer<typeof checkoutImport>; source: z.infer<typeof gitSourceTree>; bundle: Buffer; lease: z.infer<typeof brokerWorkspaceLease>; runtimeLease: z.infer<typeof workspaceLease>; stageReceipt: z.infer<typeof checkoutStageReceipt> }) {
  assert.equal(process.getuid?.(), 0);
  const attemptId = input.stageReceipt.attemptId, parent = join(input.lease.root, "tmp/checkout-owned-" + randomUUID()), inputs = join(parent, "inputs"),
    stage = join(input.runtimeLease.root, checkoutStageName(attemptId)), canary = join(parent, "root-canary");
  const mountedInputs = "/run/crew-checkout", mountedStage = "/workspace";
  const command = (program: string, args: string[]) => execFileSync(program, args, { env: {}, encoding: "utf8", timeout: 10000 });
  await mkdir(parent, { mode: 0o700 }); await mkdir(inputs, { mode: 0o755 });
  assert.equal((await lstat(stage)).uid, 65536); assert.equal((await lstat(stage)).mode & 0o7777, 0o700);
  const quota = z.strictObject({ originalProjectId: z.int().positive(), fileProjectId: z.int().positive(), flagChanged: z.literal(false), flagErrno: z.int(), projectChanged: z.literal(false), projectErrno: z.int() })
    .parse(JSON.parse(command("/opt/crew-candidate-allocator/bin/project-quota-owner-probe", [stage, "--guarded"])));
  assert.equal(quota.originalProjectId, input.runtimeLease.projectId); assert.equal(quota.fileProjectId, quota.originalProjectId);
  await chown(stage, 65534, 65534);
  await chmod(inputs, 0o555);
  await writeFile(join(inputs, "source.json"), canonical(input.source), { mode: 0o444 }); await writeFile(join(inputs, "repository.bundle"), input.bundle, { mode: 0o444 });
  await chmod(join(inputs, "source.json"), 0o444); await chmod(join(inputs, "repository.bundle"), 0o444);
  await writeFile(join(inputs, "request.json"), canonical(input.request), { mode: 0o444 }); await chmod(join(inputs, "request.json"), 0o444);
  await writeFile(canary, randomUUID(), { mode: 0o600 }); const canaryBefore = await readFile(canary);
  await mkdir(mountedInputs, { mode: 0o755 }); await mkdir(mountedStage, { mode: 0o755 });
  let inputMounted = false, stageMounted = false;
  try {
    command("/bin/mount", ["--bind", inputs, mountedInputs]); inputMounted = true;
    command("/bin/mount", ["-o", "remount,bind,ro", mountedInputs]);
    command("/bin/mount", ["--bind", stage, mountedStage]); stageMounted = true;
    await assert.rejects(writeFile(join(mountedInputs, "source.json"), "must not write"), error => error instanceof Error && "code" in error && error.code === "EROFS");
    async function malformedWorker(args: string[], expected: number) {
      const worker = spawn("/usr/local/bin/crew-checkout-launch", args, { uid: 65534, gid: 65534, env: {}, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = ""; worker.stdout.on("data", bytes => { stdout += bytes.toString(); }); worker.stderr.on("data", bytes => { stderr += bytes.toString(); });
      const code = await new Promise<number | null>((resolve, reject) => { worker.once("error", reject); worker.once("close", resolve); });
      assert.equal(code, expected, stderr); assert.ok(Buffer.byteLength(stdout) <= 32768); assert.deepEqual(await readdir(stage), []);
      return stdout;
    }
    await chmod(join(inputs, "request.json"), 0o600); await writeFile(join(inputs, "request.json"), canonical({ ...input.request, directory: "/etc" })); await chmod(join(inputs, "request.json"), 0o444);
    assert.deepEqual(checkoutWorkerResult.parse(JSON.parse(await malformedWorker([], 1))), { kind: "refused", code: "checkout_import_unproven" });
    assert.equal(await malformedWorker(["/bin/sh"], 71), "");
    await chmod(join(inputs, "request.json"), 0o600); await writeFile(join(inputs, "request.json"), canonical(input.request)); await chmod(join(inputs, "request.json"), 0o444);
    const config = "/run/crew-checkout-import-owned.json";
    await writeFile(config, JSON.stringify({ request: input.request, directory: mountedStage, inputDirectory: mountedInputs, canary }), { mode: 0o444 }); await chmod(config, 0o444);
    const child = spawn("/opt/crew-candidate-allocator/bin/checkout-import-launch", [], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.on("data", bytes => { stdout += bytes.toString(); }); child.stderr.on("data", bytes => { stderr += bytes.toString(); });
    const result = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve(code)); });
    assert.equal(result, 0, stderr);
    const returned = z.strictObject({ receipt: checkoutImportReceipt, helperUid: z.literal(65534), quotaGuardInstalled: z.literal(true), rootCanaryUnavailable: z.literal(true) }).parse(JSON.parse(stdout));
    assert.equal(canonicalDigest(returned.receipt), canonicalDigest({ ...input.request, treeDigest: input.source.treeDigest, entries: input.source.entries.length, bytes: input.source.bytes }));
    assert.deepEqual(await readFile(canary), canaryBefore);
    assert.equal((await lstat(join(stage, "README.md"))).uid, 65534);
    assert.equal(await readFile(join(stage, "README.md"), "utf8"), "Owned SQL fetch é 🪶\n");
    assert.equal((await lstat(join(stage, "payload.bin"))).size, 512 * 1024);
    const entries = (await readdir(stage)).sort(); assert.deepEqual(entries, [".git", "README.md", "payload.bin"]);
    command("/bin/umount", [mountedStage]); stageMounted = false;
    // Fixture-only ownership remapping models the final namespace owner after
    // the unprivileged helper has fully exited. No Docker mapping is claimed.
    command("/bin/chown", ["-R", "-h", "65536:65536", stage]);
    const installation = await qualifyCheckoutInstallation({ lease: input.runtimeLease, imported: returned.receipt, attemptId, stage, stageReceipt: input.stageReceipt });
    return { independentImportUnderQuota: true, helperUid: returned.helperUid, actualReadOnlyInputs: true, rootCanaryUnavailable: true, exactSourceAndHistoryRetained: true,
      packagedFixedHelper: true, unknownInputFieldRefusedBeforeWriting: true, arbitraryLauncherArgumentRefused: true, allocatorCreatedQuotaStage: true, inheritedProjectVerifiedByKernel: true, installation };
  } finally {
    if (stageMounted) command("/bin/umount", [mountedStage]); if (inputMounted) command("/bin/umount", [mountedInputs]);
    await rm(mountedInputs, { recursive: true }); await rm(mountedStage, { recursive: true }); await rm(parent, { recursive: true }); await rm("/run/crew-checkout-import-owned.json", { force: true });
    await rm(stage, { recursive: true, force: true });
  }
}
