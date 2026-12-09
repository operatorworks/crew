import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { checkoutImportReceipt, checkoutInstallation, checkoutStageName } from "../../src/service/job-checkout-contract.ts";
import { CheckoutInstallation, CheckoutInstallationRefused } from "../../src/service/job-checkout-install.ts";
import { workspaceLease } from "../../src/service/job-workspace-contract.ts";

// Controlled import/lease metadata tests actual filesystem transitions. The
// KVM proof supplies the real allocator lease and independently imported tree.
async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "crew-checkout-install-")); t.after(() => rm(base, { recursive: true, force: true }));
  const jobId = randomUUID(), operationId = randomUUID(), attemptId = randomUUID(), pool = join(base, "pool"), directory = join(base, "journal"), root = join(pool, jobId);
  await mkdir(root, { recursive: true, mode: 0o700 }); await mkdir(directory, { mode: 0o700 });
  const workspace = join(root, "workspace"), stage = join(root, checkoutStageName(attemptId)); await mkdir(workspace, { mode: 0o700 }); await mkdir(stage, { mode: 0o700 });
  await mkdir(join(stage, ".git"), { mode: 0o700 }); await writeFile(join(stage, "README.md"), "Verified imported bytes\n");
  const device = (await lstat(root, { bigint: true })).dev.toString(), poolUuid = randomUUID(), allocatorPolicyDigest = "a".repeat(64), runtimePolicyDigest = "b".repeat(64);
  const uid = process.getuid?.() ?? -1, gid = process.getgid?.() ?? -1;
  const lease = workspaceLease.parse({ jobId, projectId: 1000000, phase: "ready", policyDigest: allocatorPolicyDigest, bytes: 8 * 1024 ** 2, inodes: 512, poolUuid, device, root });
  const commit = { format: "sha1", hex: "c".repeat(40) }, gitTree = { format: "sha1", hex: "d".repeat(40) }, sourceId = randomUUID();
  const imported = checkoutImportReceipt.parse({ version: 1, operationId, bundle: { version: 1, bundleId: sourceId, commit, bytes: 1000, digest: "e".repeat(64) },
    source: { version: 1, sourceId, commit, gitTree, treeDigest: "f".repeat(64), manifestDigest: "1".repeat(64), entries: 1, bytes: 24, metadataBytes: 500 },
    treeDigest: "f".repeat(64), entries: 1, bytes: 24 });
  async function identity(path: string) { const value = await lstat(path, { bigint: true }); return { inode: value.ino.toString(), birthtimeNs: value.birthtimeNs.toString() }; }
  const plan = checkoutInstallation.parse({ version: 1, target: { ownerId: "owned-fixture", jobId, generation: 1, operationId, attemptId, backend: "runtime", inputDigest: "2".repeat(64), preparedDigest: "3".repeat(64) },
    adoptionId: randomUUID(), bindingRevision: 1, imported, stage: { version: 1, jobId, operationId, attemptId, leaseDigest: canonicalDigest(lease), device,
      root: await identity(root), workspace: await identity(workspace), staged: await identity(stage) } });
  const config = { installationId: randomUUID(), runtimePolicyDigest, directory, poolPath: pool, poolUuid, allocatorPolicyDigest, device, executionUid: uid, executionGid: gid, writableUid: uid, writableGid: gid };
  return { base, root, stage, workspace, lease, plan, config, journal: join(directory, `checkout-${attemptId}.json`), installer: new CheckoutInstallation(config) };
}

test("a fresh checkout permit installs one sibling directory and survives missing acknowledgment", async t => {
  const f = await fixture(t); assert.deepEqual(await f.installer.inspect(f.lease, f.plan), { kind: "not_prepared" });
  const prepared = await f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000)); assert.equal(prepared.kind, "fresh"); if (prepared.kind !== "fresh") assert.fail();
  assert.equal((await lstat(f.journal)).mode & 0o7777, 0o400);
  const result = await f.installer.apply(prepared.permit, AbortSignal.timeout(1000)); assert.deepEqual(result.workspaceIdentity, f.plan.stage.staged);
  assert.equal(await readFile(join(f.workspace, "README.md"), "utf8"), "Verified imported bytes\n");
  await assert.rejects(lstat(f.stage), error => error instanceof Error && "code" in error && error.code === "ENOENT");
  await assert.rejects(f.installer.apply(prepared.permit, AbortSignal.timeout(1000)), CheckoutInstallationRefused);
  const restarted = new CheckoutInstallation(f.config);
  assert.deepEqual(await restarted.inspect(f.lease, f.plan), { kind: "installed", receipt: result });
  assert.deepEqual(await restarted.prepare(f.lease, f.plan, AbortSignal.timeout(1000)), { kind: "retained", observation: { kind: "installed", receipt: result } });
});

test("a retained intent cannot manufacture another live installation permit", async t => {
  const f = await fixture(t), prepared = await f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000)); assert.equal(prepared.kind, "fresh"); if (prepared.kind !== "fresh") assert.fail();
  const restarted = new CheckoutInstallation(f.config);
  assert.deepEqual(await restarted.inspect(f.lease, f.plan), { kind: "prepared" });
  assert.deepEqual(await restarted.prepare(f.lease, f.plan, AbortSignal.timeout(1000)), { kind: "retained", observation: { kind: "prepared" } });
  await assert.rejects(restarted.apply(prepared.permit, AbortSignal.timeout(1000)), CheckoutInstallationRefused);
  assert.deepEqual(await readdir(f.workspace), []); assert.equal((await lstat(f.stage, { bigint: true })).ino.toString(), f.plan.stage.staged.inode);
});

test("the kernel refuses a nonempty target without erasing or moving either tree", async t => {
  const f = await fixture(t); await writeFile(join(f.workspace, "owner-work"), "Keep exact dirty work\n");
  const prepared = await f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000)); if (prepared.kind !== "fresh") assert.fail();
  await assert.rejects(f.installer.apply(prepared.permit, AbortSignal.timeout(1000)), error => error instanceof CheckoutInstallationRefused && error.code === "checkout_workspace_not_empty");
  assert.equal(await readFile(join(f.workspace, "owner-work"), "utf8"), "Keep exact dirty work\n");
  assert.equal((await lstat(f.workspace, { bigint: true })).ino.toString(), f.plan.stage.workspace.inode);
  assert.equal(await readFile(join(f.stage, "README.md"), "utf8"), "Verified imported bytes\n");
  assert.deepEqual(await f.installer.inspect(f.lease, f.plan), { kind: "prepared" });
});

test("a changed source, binding or service identity cannot adopt an installation intent", async t => {
  const f = await fixture(t); await f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000));
  for (const plan of [{ ...f.plan, bindingRevision: 2 }, { ...f.plan, target: { ...f.plan.target, preparedDigest: "4".repeat(64) } }]) await assert.rejects(f.installer.inspect(f.lease, plan));
  await assert.rejects(new CheckoutInstallation({ ...f.config, installationId: randomUUID() }).inspect(f.lease, f.plan));
  await assert.rejects(f.installer.inspect({ ...f.lease, poolUuid: randomUUID() }, f.plan)); assert.deepEqual(await readdir(f.workspace), []);
});

test("partial or multiply linked private records remain unproven", async t => {
  const f = await fixture(t); await f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000));
  const alias = f.journal + ".alias"; await link(f.journal, alias);
  await assert.rejects(f.installer.inspect(f.lease, f.plan)); await rm(alias);
  await chmod(f.journal, 0o600); await writeFile(f.journal, "{"); await chmod(f.journal, 0o400);
  await assert.rejects(f.installer.inspect(f.lease, f.plan)); await assert.rejects(f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000)));
  assert.deepEqual(await readdir(f.workspace), []);
});

test("a substituted directory or symlink never becomes a qualified installation", async t => {
  const f = await fixture(t); await f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000));
  await rm(f.stage, { recursive: true }); await symlink(f.workspace, f.stage); await assert.rejects(f.installer.inspect(f.lease, f.plan));
  await rm(f.stage); await mkdir(f.stage, { mode: 0o700 }); await assert.rejects(f.installer.inspect(f.lease, f.plan));
  assert.deepEqual(await readdir(f.workspace), []);
});

test("cancellation consumes a live permit without scheduling a rename", async t => {
  const f = await fixture(t), prepared = await f.installer.prepare(f.lease, f.plan, AbortSignal.timeout(1000)); if (prepared.kind !== "fresh") assert.fail();
  const cancellation = new AbortController(); cancellation.abort();
  await assert.rejects(f.installer.apply(prepared.permit, cancellation.signal));
  await assert.rejects(f.installer.apply(prepared.permit, AbortSignal.timeout(1000))); assert.deepEqual(await readdir(f.workspace), []);
});
