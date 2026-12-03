import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, chown, chmod, stat, readFile, readdir, symlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { CandidateStorage } from "../../src/service/job-candidate-storage.ts";
import { captureCandidate } from "../../src/service/job-candidates.ts";
import { candidateEntry, prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { encodeGitBlob } from "../../src/service/job-git-objects.ts";
import { CandidateTreeRefused } from "../../src/service/job-candidate-tree.ts";

assert.equal(process.getuid?.(),0);
const root = "/var/tmp/crew-candidate-capture", workspace = join(root,"workspace");
await mkdir(root,{ mode: 0o700 }); await chown(root,1,1); await mkdir(workspace,{ mode: 0o700 }); await chown(workspace,65534,65534);
const bodies = new Map([["private.txt",Buffer.concat([Buffer.from([0,255,0]),Buffer.from("e\u0301 🪶\r\n")])],
  ["zero.txt",Buffer.from("Zero-permission bytes")],["chosen-new.txt",Buffer.from("Explicit additional file")]]);
for (const [name,bytes] of bodies) { await writeFile(join(workspace,name),bytes,{ mode: 0o600 }); await chown(join(workspace,name),65534,65534); }
await chmod(join(workspace,"zero.txt"),0);
await mkdir(join(workspace,"node_modules")); await writeFile(join(workspace,"node_modules/cache"),"Unselected dependency bytes");
await symlink("private.txt",join(workspace,"reference"));
const previous = [...bodies].filter(([path]) => path !== "chosen-new.txt").map(([path,bytes]) =>
  candidateEntry.parse({ kind: "file", path, mode: "100644", bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), gitBlob: encodeGitBlob({ format: "sha1", bytes }).id }));
const reference = Buffer.from("private.txt");
previous.push(candidateEntry.parse({ kind: "symlink", path: "reference", mode: "120000", target: "private.txt", bytes: reference.length,
  digest: createHash("sha256").update(reference).digest("hex"), gitBlob: encodeGitBlob({ format: "sha1", bytes: reference }).id }));
const parent = prepareCandidateTree({ format: "sha1", entries: previous });
const jobId = randomUUID(), request = { jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(),
  bindingRevision: 1, parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree, format: "sha1", tracked: parent.entries.map(entry => entry.path), newPaths: ["chosen-new.txt"] };
const config = { installationId: randomUUID(), lease: { jobId, root, phase: "ready", projectId: 1000000, policyDigest: "a".repeat(64), poolUuid: randomUUID(),
  bytes: 2 * 1024 ** 2, inodes: 1000, device: String((await stat(root)).dev) },
  policy: { version: 1, maxBytes: 1048576, maxCandidates: 8, reserveBytes: 64 * 1024 ** 2 } };
assert.throws(() => execFileSync("/bin/su",["-s","/bin/sh","daemon","-c",`cat ${join(workspace,"private.txt")}`],{ stdio: "pipe" }));
const storage = await CandidateStorage.open(config);
let captured: Awaited<ReturnType<typeof captureCandidate>>;
try {
  captured = await captureCandidate(storage,request); assert.equal(captured.entries,4);
  const manifest = candidateManifest.parse(JSON.parse(await readFile(join(root,"candidates",`${request.candidateId}.json`),"utf8")));
  assert.ok(!manifest.entries.some(entry => entry.path.startsWith("node_modules")));
  for (const [name,bytes] of bodies) {
    const entry = manifest.entries.find(entry => entry.path === name); assert.ok(entry); assert.equal(entry.mode,"100644");
    const blob = join(root,"candidates/objects",entry.digest); assert.deepEqual(await readFile(blob),bytes);
    assert.equal((await stat(blob)).uid,0); assert.equal((await stat(blob)).mode & 0o7777,0o400);
    assert.throws(() => execFileSync("/bin/su",["-s","/bin/sh","daemon","-c",`cat ${blob}`],{ stdio: "pipe" }));
  }
  assert.equal((await stat(join(workspace,"private.txt"))).uid,65534); assert.equal((await stat(join(workspace,"private.txt"))).mode & 0o7777,0o600);
  assert.equal((await stat(join(workspace,"zero.txt"))).uid,65534); assert.equal((await stat(join(workspace,"zero.txt"))).mode & 0o7777,0);
} finally { await storage.close(); }
await writeFile(join(workspace,"private.txt"),"Later mutable source");
const reopened = await CandidateStorage.open(config);
try {
  assert.deepEqual(await captureCandidate(reopened,request),captured);
  await writeFile(join(root,"outside"),"Private synthetic canary",{ mode: 0o600 });
  await symlink("../outside",join(workspace,"outside-reference"));
  await assert.rejects(captureCandidate(reopened,{ ...request, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(),
    tracked: [], newPaths: ["outside-reference"] }),CandidateTreeRefused);
  assert.ok(!(await readdir(join(root,"candidates/objects"))).includes(createHash("sha256").update("Private synthetic canary").digest("hex")));
} finally { await reopened.close(); }
process.stdout.write(JSON.stringify({ privilegedCandidateBytes: "passed", scope: "allocator-library-only", node: process.versions.node,
  serviceAccountReadDenied: true, privateAndZeroPermissionBytesRetained: true, sourcePermissionsUnchanged: true,
  unselectedDependenciesExcluded: true, safeLinksOnly: true, durableReplay: true, kernelProjectQuota: "not_exercised",
  manifestDigest: captured.manifestDigest, treeDigest: captured.treeDigest }) + "\n");
