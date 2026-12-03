import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, chown, chmod, symlink, link, unlink, stat, readFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { captureWorkspaceSnapshot } from "../../src/service/job-workspace-snapshot.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

assert.equal(process.getuid?.(), 0);
const root = "/var/tmp/crew-workspace-capture", workspace = join(root, "workspace"), directory = join(root, "receipts");
await mkdir(root, { mode: 0o711 }); await mkdir(workspace, { mode: 0o700 }); await mkdir(directory, { mode: 0o700 });
await chown(workspace, 65534, 65534);
const text = "\u0000private e\u0301 🪶\r\n", file = join(workspace, "private.txt");
await writeFile(file, text, { mode: 0o600 }); await chown(file, 65534, 65534);
await writeFile(join(root, "outside"), "synthetic-root-canary", { mode: 0o600 });
await symlink("../outside", join(workspace, "reference"));
assert.throws(() => execFileSync("/bin/su", ["-s", "/bin/sh", "daemon", "-c", `cat ${file}`], { stdio: "pipe" }),
  "An unrelated service account cannot read the isolated tool account's private file");
const jobId = randomUUID(), request = { jobId, generation: 1, captureId: randomUUID() };
const lease = { jobId, root, phase: "ready", projectId: 1000000, policyDigest: "a".repeat(64), poolUuid: randomUUID(),
  bytes: 1048576, inodes: 1000, device: String((await stat(root)).dev) };
const input = { request, lease, directory, installationId: randomUUID() };
const captured = await captureWorkspaceSnapshot(input);
const tree = { version: 1, rootMode: 0o700, entries: [
  { kind: "file", path: "private.txt", mode: 0o600, bytes: Buffer.byteLength(text), digest: createHash("sha256").update(text).digest("hex") },
  { kind: "symlink", path: "reference", target: "../outside" },
] };
assert.equal(captured.treeDigest, canonicalDigest(tree));
assert.equal((await stat(workspace)).mode & 0o7777, 0o700); assert.equal((await stat(file)).mode & 0o7777, 0o600);
const saved = await readFile(join(directory, `workspace-snapshot-${request.captureId}.json`), "utf8");
assert.ok(!saved.includes("synthetic-root-canary")); assert.equal(JSON.parse(saved).receipt.treeDigest, captured.treeDigest);
await writeFile(file, "later content"); assert.deepEqual(await captureWorkspaceSnapshot(input), captured);
await link(join(root, "outside"), join(workspace, "hardlink"));
await assert.rejects(captureWorkspaceSnapshot({ ...input, request: { ...request, captureId: randomUUID() } }));
await unlink(join(workspace, "hardlink"));
await chmod(file, 0o000);
const unreadable = await captureWorkspaceSnapshot({ ...input, request: { ...request, captureId: randomUUID() } });
assert.equal(unreadable.bytes, Buffer.byteLength("later content")); assert.equal((await stat(file)).mode & 0o7777, 0);
process.stdout.write(JSON.stringify({ rootWorkspaceCapture: "passed", node: process.versions.node, privateToolOwner: 65534,
  serviceAccountReadDenied: true, exactPrivateContentAndModes: true, symlinkTargetNotRead: true, hardlinkAliasRefused: true,
  zeroPermissionFileCapturedWithoutMutation: true, durableReplay: true, treeDigest: captured.treeDigest }) + "\n");
