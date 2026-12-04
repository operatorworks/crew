import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, chown, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { checkoutImportReceipt, checkoutInstallation, checkoutInstallationReceipt, checkoutStageName, checkoutStageReceipt } from "../../src/service/job-checkout-contract.ts";
import { workspaceLease } from "../../src/service/job-workspace-contract.ts";

/** Root fixture supplies allocator metadata and remaps the completed import's
 * owner. This exercises the actual controller UID and filesystem, not Docker
 * user mapping, production stage allocation, runtime admission or SQL checkout. */
export async function qualifyCheckoutInstallation(input: { lease: z.infer<typeof workspaceLease>; imported: z.infer<typeof checkoutImportReceipt>; attemptId: string; stage: string; stageReceipt: z.infer<typeof checkoutStageReceipt> }) {
  const { lease } = input, directory = "/run/crew-checkout-install-owned-" + randomUUID(), workspace = join(lease.root, "workspace");
  assert.equal(input.stage, join(lease.root, checkoutStageName(input.attemptId)));
  await mkdir(directory, { mode: 0o700 }); await chown(directory, 1000, 1000);
  const identity = async (path: string) => { const value = await lstat(path, { bigint: true }); return { inode: value.ino.toString(), birthtimeNs: value.birthtimeNs.toString() }; };
  const config = { installationId: randomUUID(), runtimePolicyDigest: "b".repeat(64), directory, poolPath: dirname(lease.root), poolUuid: lease.poolUuid,
    allocatorPolicyDigest: lease.policyDigest, device: lease.device, executionUid: 1000, executionGid: 1000, writableUid: 65536, writableGid: 65536 };
  const planFor = async (attemptId: string, imported: typeof input.imported) => checkoutInstallation.parse({ version: 1,
    target: { ownerId: "owned-checkout-install", jobId: lease.jobId, generation: 1, operationId: imported.operationId, attemptId, backend: "runtime", inputDigest: "c".repeat(64), preparedDigest: "d".repeat(64) },
    adoptionId: randomUUID(), bindingRevision: 1, imported, stage: { version: 1, jobId: lease.jobId, operationId: imported.operationId, attemptId,
      leaseDigest: canonicalDigest(lease), device: lease.device, root: await identity(lease.root), workspace: await identity(workspace), staged: await identity(join(lease.root, checkoutStageName(attemptId))) } });
  const active = new Set<ReturnType<typeof spawn>>();
  async function controller(mode: "inspect" | "prepare", plan: z.infer<typeof checkoutInstallation>) {
    await writeFile("/run/crew-checkout-install-owned.json", JSON.stringify({ mode, lease, plan, config }), { mode: 0o444 }); await chmod("/run/crew-checkout-install-owned.json", 0o444);
    const child = spawn("/usr/bin/node", ["--disable-sigusr1", "/opt/crew-candidate-allocator/tests/proof/checkout-install-child.mts"], { uid: 1000, gid: 1000, env: {}, stdio: ["pipe", "pipe", "pipe"] }); active.add(child);
    assert.ok(child.stdout); assert.ok(child.stderr); assert.ok(child.stdin);
    let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes.toString(); });
    const closed = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => {
      active.delete(child); if (code === 0 || signal === "SIGKILL") resolve(); else reject(new Error(`Controller ${code}: ${stderr}`));
    }); });
    // Observe rejection immediately even while waiting for a protocol line.
    void closed.catch(() => {});
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return { closed, async next() { const next = await lines.next(); if (next.done) { await closed; throw new Error("Controller ended before reply"); } const value: unknown = JSON.parse(next.value); return value; },
      apply() { child.stdin?.write("apply\n"); }, async kill() { child.kill("SIGKILL"); await closed; } };
  }
  const ready = z.strictObject({ prepared: z.literal(true), controllerUid: z.literal(1000), workspaceUnreadable: z.literal(true) });
  const observation = z.strictObject({ observation: z.union([z.strictObject({ kind: z.literal("prepared") }), z.strictObject({ kind: z.literal("installed"), receipt: checkoutInstallationReceipt })]),
    noNewPermit: z.literal(true), controllerUid: z.literal(1000), workspaceUnreadable: z.literal(true) });
  const scratchStages: string[] = [];
  try {
    assert.deepEqual(await readdir(workspace), []);
    const plan = checkoutInstallation.parse({ ...await planFor(input.attemptId, input.imported), stage: input.stageReceipt }), originalRoot = await identity(lease.root);
    const live = await controller("prepare", plan); ready.parse(await live.next()); live.apply();
    const installed = z.strictObject({ installed: checkoutInstallationReceipt }).parse(await live.next()).installed;
    assert.deepEqual(installed.workspaceIdentity, plan.stage.staged); await live.kill();
    const restart = await controller("inspect", plan), adopted = observation.parse(await restart.next()); await restart.closed;
    assert.equal(adopted.observation.kind, "installed"); if (adopted.observation.kind !== "installed") assert.fail();
    assert.deepEqual(adopted.observation.receipt, installed); assert.deepEqual(await identity(lease.root), originalRoot);
    assert.equal((await lstat(workspace)).uid, 65536); assert.equal((await lstat(workspace)).mode & 0o7777, 0o700);
    assert.equal(await readFile(join(workspace, "README.md"), "utf8"), "Owned SQL fetch é 🪶\n");
    const payload = await readFile(join(workspace, "payload.bin")); assert.equal(payload.length, 512 * 1024);
    // Independent prepared fixture stages qualify crash-before-rename and the
    // actual dirty-target refusal. They do not assert a second SQL/import claim.
    for (const scenario of ["before_rename", "dirty_target"]) {
      const attemptId = randomUUID(), stage = join(lease.root, checkoutStageName(attemptId)); scratchStages.push(stage);
      await mkdir(stage, { mode: 0o700 }); await chown(stage, 65536, 65536);
      const secondPlan = await planFor(attemptId, { ...input.imported, operationId: randomUUID() });
      const pending = await controller("prepare", secondPlan); ready.parse(await pending.next());
      if (scenario === "dirty_target") {
        pending.apply(); assert.deepEqual(await pending.next(), { refused: "checkout_workspace_not_empty" });
      }
      await pending.kill();
      const recovered = await controller("inspect", secondPlan); assert.equal(observation.parse(await recovered.next()).observation.kind, "prepared"); await recovered.closed;
      assert.deepEqual(await identity(workspace), installed.workspaceIdentity); assert.deepEqual(await readFile(join(workspace, "payload.bin")), payload);
      assert.deepEqual(await identity(stage), secondPlan.stage.staged);
    }
    return { controllerUid: 1000, writableUid: 65536, workspaceMode: "0700", controllerCannotReadWorkspace: true,
      sameParentAtomicInstallation: true, actualControllerKilledAfterRename: true, lostAcknowledgmentAdopted: true,
      actualControllerKilledBeforeRename: true, noPermitReissued: true, dirtyWorkspacePreserved: true, fixtureOwnershipRemap: true };
  } finally {
    for (const child of active) child.kill("SIGKILL");
    await Promise.all([...active].map(child => new Promise(resolve => child.once("close", resolve))));
    for (const stage of scratchStages) await rm(stage, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true }); await rm("/run/crew-checkout-install-owned.json", { force: true });
  }
}
