import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Readable } from "node:stream";
import { CandidateStorage, CandidateStorageRefused, readCandidateBlob } from "../../src/service/job-candidate-storage.ts";
import { candidateCaptureRequest, candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { captureCandidate } from "../../src/service/job-candidates.ts";
import { candidateEntry, prepareCandidateTree, CandidateTreeRefused } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob } from "../../src/service/job-git-objects.ts";
import { gitObjectsFixture } from "./job-git-fixtures.ts";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
test("pinned candidate streaming retains distinct chunks and verifies exact bytes in both Git formats", async t => {
  const root = await mkdtemp(join(tmpdir(), "crew-candidate-reader-")); t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.concat([Buffer.alloc(65536, 0x61), Buffer.alloc(65536, 0x62), Buffer.from([0, 255, 3])]);
  const path = join(root, "object"); await writeFile(path, bytes, { mode: 0o400 });
  const metadata = await lstat(path), device = String(metadata.dev);
  for (const format of ["sha1", "sha256"] as const) {
    const file = await open(path, "r");
    try {
      const reader = readCandidateBlob({ file, uid: metadata.uid, device, bytes: bytes.length, digest: hash(bytes), format });
      const chunks: Buffer[] = [];
      for (;;) { const next = await reader.next(); if (next.done) { assert.deepEqual(next.value, encodeGitBlob({ format, bytes }).id); break; } chunks.push(next.value); }
      assert.equal(chunks.length, 3); assert.deepEqual(Buffer.concat(chunks), bytes);
      assert.notEqual(chunks[0].buffer, chunks[1].buffer);
    } finally { await file.close(); }
  }
  for (const scenario of ["abort", "metadata", "digest"] as const) {
    const file = await open(path, "r"), cancellation = new AbortController();
    try {
      const reader = readCandidateBlob({ file, uid: metadata.uid, device, bytes: bytes.length,
        digest: scenario === "digest" ? "0".repeat(64) : hash(bytes), format: "sha1", signal: cancellation.signal });
      assert.equal((await reader.next()).done, false);
      if (scenario === "abort") cancellation.abort();
      if (scenario === "metadata") await chmod(path, 0o600);
      await assert.rejects(async () => { for (;;) { if ((await reader.next()).done) return; } });
    } finally { await file.close(); await chmod(path, 0o400); }
  }
});
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "crew-candidate-storage-")), workspace = join(root,"workspace");
  t.after(() => rm(root,{ recursive: true, force: true })); await mkdir(workspace);
  const previous = ["old.txt","nested/run.sh","gone.txt"].map(path => {
    const bytes = Buffer.from(`Previous ${path}`);
    return candidateEntry.parse({ kind: "file", mode: "100644", path, bytes: bytes.length, digest: hash(bytes), gitBlob: encodeGitBlob({ format: "sha1", bytes }).id });
  });
  const parent = prepareCandidateTree({ format: "sha1", entries: previous }), jobId = randomUUID();
  const input = { lease: { jobId, projectId: 1000000, phase: "ready", policyDigest: "a".repeat(64), bytes: 16 * 1024 ** 2, inodes: 1024,
    poolUuid: randomUUID(), device: String((await lstat(root)).dev), root }, installationId: randomUUID(),
    policy: { version: 1, maxBytes: 8 * 1024 ** 2, maxCandidates: 4, reserveBytes: 64 * 1024 ** 2 } };
  const request = candidateCaptureRequest.parse({ jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(),
    bindingRevision: 1, parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree, format: "sha1", tracked: previous.map(entry => entry.path), newPaths: ["new e\u0301 🪶.txt"] });
  // Actual local filesystem capture; parent/binding authority and project quota
  // are controlled here. The privileged runtime proof must qualify those separately.
  const use = async <T>(run: (storage: CandidateStorage) => Promise<T>, config = input) => {
    const storage = await CandidateStorage.open(config);
    try { return await run(storage); } finally { await storage.close(); }
  };
  return { root, workspace, input, request, use };
}

test("retained candidate bytes include the tracked set and explicit new files, preserve Git modes and survive later workspace edits", async t => {
  const f = await fixture(t), { git } = await gitObjectsFixture(t,"sha1");
  await mkdir(join(f.workspace,"nested")); await mkdir(join(f.workspace,".git")); await mkdir(join(f.workspace,"node_modules"));
  const old = Buffer.from([0,1,255,10]), script = Buffer.from("#!/bin/sh\nexit 0\n"), fresh = Buffer.from("e\u0301 🪶 new bytes");
  await writeFile(join(f.workspace,"old.txt"),old); await chmod(join(f.workspace,"old.txt"),0o655);
  await writeFile(join(f.workspace,"nested/run.sh"),script); await chmod(join(f.workspace,"nested/run.sh"),0o744);
  await writeFile(join(f.workspace,"new e\u0301 🪶.txt"),fresh);
  await writeFile(join(f.workspace,".git/config"),"Untrusted config must not enter the candidate");
  await writeFile(join(f.workspace,"node_modules/cache"),"Untracked dependencies must not enter the candidate");
  const first = await f.use(storage => captureCandidate(storage,f.request));
  assert.ok(!JSON.stringify(first).includes(f.root)); assert.equal(first.entries,3); assert.equal(first.bytes,old.length + script.length + fresh.length);
  const manifestPath = join(f.root,"candidates",`${f.request.candidateId}.json`), manifest = candidateManifest.parse(JSON.parse(await readFile(manifestPath,"utf8")));
  assert.equal((await lstat(manifestPath)).mode & 0o777,0o400);
  assert.deepEqual(manifest.entries.map(entry => [entry.path,entry.mode]), [["nested/run.sh","100755"],["new e\u0301 🪶.txt","100644"],["old.txt","100644"]]);
  const bodies = new Map([["old.txt",old],["nested/run.sh",script],["new e\u0301 🪶.txt",fresh]]);
  for (const entry of manifest.entries) {
    const blob = await readFile(join(f.root,"candidates/objects",entry.digest)); assert.deepEqual(blob,bodies.get(entry.path));
    assert.equal(git(["hash-object","-w","--no-filters","--stdin"],blob).toString().trim(),entry.gitBlob.hex);
  }
  const candidate = prepareCandidateTree({ format: "sha1", entries: manifest.entries });
  for (const tree of candidate.trees) assert.equal(git(["hash-object","-t","tree","-w","--stdin"],tree.bytes).toString().trim(),tree.id.hex);
  assert.equal(git(["ls-tree","-rz","--full-tree",first.gitTree.hex]).toString().includes("node_modules"),false);
  // Independently ask Git how the original filesystem permission bits normalize.
  await mkdir(join(f.root,"mode-check")); await writeFile(join(f.root,"mode-check/non-owner-exec"),old); await chmod(join(f.root,"mode-check/non-owner-exec"),0o655);
  git([`--work-tree=${join(f.root,"mode-check")}`,"-c","core.bare=false","-c","core.fileMode=true","add","--","non-owner-exec"]);
  assert.match(git(["ls-files","--stage"]).toString(),/^100644 /);
  await writeFile(join(f.workspace,"old.txt"),"Changed after capture"); await unlink(join(f.workspace,"nested/run.sh"));
  await unlink(join(f.workspace,"new e\u0301 🪶.txt")); await symlink("/etc/passwd",join(f.workspace,"new e\u0301 🪶.txt"));
  assert.deepEqual(await f.use(storage => captureCandidate(storage,f.request)),first);
  assert.deepEqual(await f.use(storage => captureCandidate(storage,{ ...f.request, candidateId: f.request.candidateId.toUpperCase(),
    operationId: f.request.operationId.toUpperCase(), attemptId: f.request.attemptId.toUpperCase(), jobId: f.request.jobId.toUpperCase() })),first);
  await assert.rejects(f.use(storage => captureCandidate(storage,{ ...f.request, newPaths: ["other.txt"] })),CandidateStorageRefused);
  assert.deepEqual(candidateManifest.parse(JSON.parse(await readFile(manifestPath,"utf8"))),manifest);
});

test("a changed retained blob is a recovery conflict and never triggers a fresh workspace capture", async t => {
  const f = await fixture(t), request = { ...f.request, tracked: ["old.txt"], newPaths: [] };
  await writeFile(join(f.workspace,"old.txt"),"Original immutable source");
  const first = await f.use(storage => captureCandidate(storage,request));
  const manifestPath = join(f.root,"candidates",`${request.candidateId}.json`), saved = await readFile(manifestPath);
  const manifest = candidateManifest.parse(JSON.parse(saved.toString())), objectPath = join(f.root,"candidates/objects",manifest.entries[0].digest);
  await chmod(objectPath,0o600); await writeFile(objectPath,Buffer.alloc(manifest.entries[0].bytes,0x78)); await chmod(objectPath,0o400);
  await writeFile(join(f.workspace,"old.txt"),"Replacement source must not repair the old candidate");
  await assert.rejects(f.use(storage => captureCandidate(storage,request)),CandidateStorageRefused);
  assert.deepEqual(await readFile(manifestPath),saved); assert.equal(first.entries,1);
});

test("captured symbolic links retain their exact target bytes and absolute links never read their target", async t => {
  const f = await fixture(t); await mkdir(join(f.workspace,"dir")); await writeFile(join(f.workspace,"sibling"),"Inside source");
  await symlink("../sibling",join(f.workspace,"dir/link"));
  const request = { ...f.request, tracked: ["dir/link","sibling"], newPaths: [] }, first = await f.use(storage => captureCandidate(storage,request));
  const saved = candidateManifest.parse(JSON.parse(await readFile(join(f.root,"candidates",`${request.candidateId}.json`),"utf8")));
  const captured = saved.entries.find(entry => entry.path === "dir/link"); assert.ok(captured); assert.equal(captured.kind,"symlink");
  assert.deepEqual(await readFile(join(f.root,"candidates/objects",captured.digest)),Buffer.from("../sibling")); assert.equal(first.entries,2);
  const outside = join(f.root,"private-target"), secret = Buffer.from("Private target bytes must never be copied"); await writeFile(outside,secret);
  await unlink(join(f.workspace,"dir/link")); await symlink(outside,join(f.workspace,"dir/link"));
  const changed = { ...request, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID() };
  await assert.rejects(f.use(storage => captureCandidate(storage,changed)),CandidateTreeRefused);
  assert.equal((await readdir(join(f.root,"candidates/objects"))).includes(hash(secret)),false);
  assert.deepEqual(await readFile(outside),secret);
});

test("an explicitly selected file can replace a tracked directory without following the former child path", async t => {
  const f = await fixture(t); await writeFile(join(f.workspace,"folder"),"Replacement file");
  const request = { ...f.request, tracked: ["folder/former-child"], newPaths: ["folder"] };
  const result = await f.use(storage => captureCandidate(storage,request)); assert.equal(result.entries,1);
  const saved = candidateManifest.parse(JSON.parse(await readFile(join(f.root,"candidates",`${request.candidateId}.json`),"utf8")));
  assert.deepEqual(saved.entries.map(entry => entry.path),["folder"]);
});

test("an explicitly selected child can replace a tracked file while new paths must name existing files", async t => {
  const f = await fixture(t); await mkdir(join(f.workspace,"former-file")); await writeFile(join(f.workspace,"former-file/new.txt"),"Replacement child");
  const request = { ...f.request, tracked: ["former-file"], newPaths: ["former-file/new.txt"] };
  const result = await f.use(storage => captureCandidate(storage,request)); assert.equal(result.entries,1);
  const saved = candidateManifest.parse(JSON.parse(await readFile(join(f.root,"candidates",`${request.candidateId}.json`),"utf8")));
  assert.deepEqual(saved.entries.map(entry => entry.path),["former-file/new.txt"]);
  await assert.rejects(f.use(storage => captureCandidate(storage,{ ...request, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(), newPaths: ["missing.txt"] })),CandidateStorageRefused);
});

test("reopening cleans only owned temporary links from interrupted publication and retains the original immutable result", async t => {
  const f = await fixture(t), request = { ...f.request, tracked: ["old.txt"], newPaths: [] };
  await writeFile(join(f.workspace,"old.txt"),"Retained original"); const first = await f.use(storage => captureCandidate(storage,request));
  const directory = join(f.root,"candidates"), manifestPath = join(directory,`${request.candidateId}.json`);
  const manifest = candidateManifest.parse(JSON.parse(await readFile(manifestPath,"utf8"))), blobPath = join(directory,"objects",manifest.entries[0].digest);
  // Real inode/link states from the publish-before-temp-unlink crash window.
  await link(manifestPath,join(directory,`.candidate-${randomUUID()}`));
  await link(blobPath,join(directory,"objects",`.candidate-${randomUUID()}`));
  await writeFile(join(directory,"objects",`.candidate-${randomUUID()}`),"An incomplete private write",{ mode: 0o600 });
  await writeFile(join(f.workspace,"old.txt"),"Later mutable workspace");
  assert.deepEqual(await f.use(storage => captureCandidate(storage,request)),first);
  assert.equal((await lstat(blobPath)).nlink,1); assert.equal((await lstat(manifestPath)).nlink,1);
  assert.ok((await readdir(directory)).every(name => !name.startsWith(".candidate-")));
  assert.deepEqual(await readdir(join(directory,"objects")),[manifest.entries[0].digest]);
});

test("hardlink aliases and symbolic-link parents cannot read outside the selected workspace", async t => {
  for (const kind of ["hardlink","parent"] as const) await t.test(kind,async t => {
    const f = await fixture(t), external = join(f.root,"outside-secret"); await writeFile(external,"Must not be captured");
    const request = { ...f.request, tracked: [kind === "hardlink" ? "alias" : "parent/outside-secret"], newPaths: [] };
    if (kind === "hardlink") await link(external,join(f.workspace,"alias")); else await symlink(f.root,join(f.workspace,"parent"));
    await assert.rejects(f.use(storage => captureCandidate(storage,request)),CandidateStorageRefused);
    assert.deepEqual(await readdir(join(f.root,"candidates/objects")),[]);
  });
});

test("retained-byte and candidate limits remain enforced while existing immutable results stay readable", async t => {
  const f = await fixture(t), config = { ...f.input, policy: { ...f.input.policy, maxBytes: 1048576, maxCandidates: 1 } };
  const bytes = Buffer.alloc(700000,0x61), other = Buffer.alloc(700000,0x62);
  await f.use(async storage => {
    const first = await storage.putBlob(Readable.from([bytes]),bytes.length,"sha1");
    assert.deepEqual(await storage.putBlob(Readable.from([bytes]),bytes.length,"sha1"),first);
    await assert.rejects(storage.putBlob(Readable.from([other]),other.length,"sha1"),error => error instanceof CandidateStorageRefused && error.code === "candidate_capacity");
    assert.deepEqual(await readdir(join(f.root,"candidates/objects")),[first.digest]);
  },config);
  await writeFile(join(f.workspace,"old.txt"),bytes);
  const request = { ...f.request, tracked: ["old.txt"], newPaths: [] }, first = await f.use(storage => captureCandidate(storage,request),config);
  await assert.rejects(f.use(storage => captureCandidate(storage,{ ...request, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID() }),config),
    error => error instanceof CandidateStorageRefused && error.code === "candidate_capacity");
  assert.deepEqual(await f.use(storage => captureCandidate(storage,request),config),first);
});
