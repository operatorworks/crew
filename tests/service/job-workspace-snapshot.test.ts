import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, chmod, symlink, link, open } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { captureWorkspaceSnapshot } from "../../src/service/job-workspace-snapshot.ts";
import { RuntimeRefused } from "../../src/service/job-runtime-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "crew-workspace-capture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), directory = join(root, "private");
  await mkdir(workspace); await mkdir(directory, { mode: 0o700 });
  const jobId = randomUUID(), request = { jobId, generation: 1, captureId: randomUUID() };
  const lease = { jobId, root, phase: "ready", projectId: 1000001, policyDigest: "a".repeat(64), poolUuid: randomUUID(),
    bytes: 1024 ** 3, inodes: 100000, device: String((await stat(root)).dev) };
  const input = { request, lease, directory, installationId: randomUUID() };
  return { root, workspace, input, async capture(captureId = request.captureId) {
    return captureWorkspaceSnapshot({ ...input, request: { ...request, captureId } });
  }, path: join(directory, `workspace-snapshot-${request.captureId}.json`) };
}

test("workspace capture hashes exact contents and modes, retains symlinks as data, and replays the same durable capture", async t => {
  const f = await fixture(t), exact = Buffer.from("\u0000e\u0301🪶\r\n");
  await writeFile(join(f.workspace, "é.txt"), exact); await chmod(join(f.workspace, "é.txt"), 0o751);
  await mkdir(join(f.workspace, "empty")); await chmod(join(f.workspace, "empty"), 0o750);
  await writeFile(join(f.root, "outside"), "synthetic-outside-canary");
  await symlink("../outside", join(f.workspace, "reference"));
  const first = await f.capture(), saved = JSON.parse(await readFile(f.path, "utf8"));
  assert.equal(first.treeDigest, canonicalDigest(saved.tree)); assert.equal(first.leaseDigest, canonicalDigest(f.input.lease));
  assert.notEqual(first.treeDigest, first.leaseDigest); assert.equal(first.entries, 3); assert.equal(first.bytes, exact.length);
  assert.deepEqual(saved.tree.entries, [{ kind: "directory", path: "empty", mode: 0o750 },
    { kind: "symlink", path: "reference", target: "../outside" },
    { kind: "file", path: "é.txt", mode: 0o751, bytes: exact.length, digest: createHash("sha256").update(exact).digest("hex") }]);
  assert.ok(!(await readFile(f.path, "utf8")).includes("synthetic-outside-canary"));
  assert.equal((await stat(f.path)).mode & 0o7777, 0o600);
  await writeFile(join(f.workspace, "é.txt"), "changed");
  assert.deepEqual(await f.capture(), first, "A lost reply returns the original retained capture");
  const next = await f.capture(randomUUID()); assert.notEqual(next.treeDigest, first.treeDigest); assert.equal(next.leaseDigest, first.leaseDigest);
  await chmod(join(f.workspace, "é.txt"), 0o644);
  assert.notEqual((await f.capture(randomUUID())).treeDigest, next.treeDigest);
  await assert.rejects(captureWorkspaceSnapshot({ ...f.input, request: { ...f.input.request, generation: 2 } }), RuntimeRefused);
  saved.tree.entries[2].digest = "c".repeat(64); await writeFile(f.path, JSON.stringify(saved));
  await assert.rejects(f.capture(), RuntimeRefused, "A tampered manifest never replays as the saved source");
});

test("workspace capture refuses hardlink aliases, special files, invalid UTF-8 names and a symlinked workspace", async t => {
  for (const kind of ["hardlink", "fifo", "invalid-name", "root-symlink"] as const) await t.test(kind, async t => {
    const f = await fixture(t); await writeFile(join(f.root, "outside"), "synthetic-private-data");
    if (kind === "hardlink") await link(join(f.root, "outside"), join(f.workspace, "alias"));
    else if (kind === "fifo") execFileSync("mkfifo", [join(f.workspace, "pipe")]);
    else if (kind === "invalid-name") await writeFile(Buffer.concat([Buffer.from(f.workspace + "/"), Buffer.from([0xff])]), "not a Unicode filename");
    else { await rm(f.workspace, { recursive: true }); await symlink(f.root, f.workspace); }
    await assert.rejects(f.capture());
    await assert.rejects(readFile(f.path), { code: "ENOENT" });
  });
});

test("a file changing during capture cannot produce a retained tree", async t => {
  const f = await fixture(t), path = join(f.workspace, "changing");
  const file = await open(path, "w+"); await file.truncate(64 * 1024 ** 2);
  let running = true, writes = 0;
  const writer = (async () => { while (running) { await file.write(Buffer.from([writes++ % 256]), 0, 1, 0); } })();
  try {
    await assert.rejects(f.capture()); assert.ok(writes > 2);
    await assert.rejects(readFile(f.path), { code: "ENOENT" });
  } finally { running = false; await writer; await file.close(); }
});
