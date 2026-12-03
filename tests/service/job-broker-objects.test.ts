import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { BrokerGitObjects, BrokerObjectsRefused } from "../../src/service/job-broker-objects.ts";
import { candidateEntry, prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { encodeGitBlob, encodeGitCommit, gitObjectFormat } from "../../src/service/job-git-objects.ts";

async function fixture(t: TestContext,format: typeof gitObjectFormat.options[number]) {
  const root = await mkdtemp(join(tmpdir(),"crew-broker-objects-")), directory = join(root,"broker.git");
  t.after(() => rm(root,{ recursive: true, force: true }));
  const store = await BrokerGitObjects.create({ directory, format, maxBytes: 16 * 1024 ** 2 }); t.after(() => store.close());
  const files = new Map([["binary",Buffer.from([0,1,255,0,10])],["dir/run e\u0301 🪶.sh",Buffer.from("#!/bin/sh\nprintf preserved\n")],["link",Buffer.from("binary")]]);
  const entries = [...files].map(([path,bytes]) => {
    const common = { path, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), gitBlob: encodeGitBlob({ format, bytes }).id };
    return candidateEntry.parse(path === "link" ? { ...common, kind: "symlink", mode: "120000", target: "binary" } : { ...common, kind: "file", mode: path.endsWith(".sh") ? "100755" : "100644" });
  });
  const tree = prepareCandidateTree({ format, entries }), jobId = randomUUID();
  const request = { jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(), bindingRevision: 1,
    parentTreeDigest: "a".repeat(64), parentGitTree: tree.gitTree, format, tracked: entries.map(entry => entry.path), newPaths: [] };
  const manifest = candidateManifest.parse({ version: 1, request, requestDigest: canonicalDigest(request), installationId: randomUUID(),
    policyDigest: "b".repeat(64), leaseDigest: "c".repeat(64), selectionDigest: "d".repeat(64), entries: tree.entries,
    treeDigest: tree.treeDigest, gitTree: tree.gitTree, bytes: [...files.values()].reduce((sum,bytes) => sum + bytes.length,0), capturedAt: new Date().toISOString() });
  const source = (entry: typeof entries[number]) => (async function* () {
    const bytes = files.get(entry.path); assert.ok(bytes);
    for (let offset = 0; offset < bytes.length; offset += 3) yield bytes.subarray(offset,offset + 3);
  })();
  const git = (args: string[]) => execFileSync("/usr/bin/git",["--no-replace-objects",`--git-dir=${directory}`, ...args],
    { env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, stdio: "pipe", maxBuffer: 2 * 1024 ** 2 });
  const author = { name: "Crew fixture e\u0301", email: "crew@example.invalid", unixSeconds: 1700000000 };
  const plan = { format, tree: tree.gitTree, parent: null, author, committer: author, message: "Literal 🪶 message without final newline" };
  return { root, directory, store, files, entries, manifest, source, git, plan };
}

for (const format of gitObjectFormat.options) test(`offline ${format} broker import and pinned commit preserve exact candidate bytes, modes and metadata`, async t => {
  const f = await fixture(t,format), before = await f.store.inspectCommit(f.plan); assert.equal(before.kind,"unproven");
  const imported = await f.store.importCandidate(f.manifest,f.source);
  assert.deepEqual(imported,{ manifestDigest: canonicalDigest(f.manifest), treeDigest: f.manifest.treeDigest, gitTree: f.manifest.gitTree });
  const result = await f.store.commit(f.plan), expected = encodeGitCommit(f.plan);
  assert.deepEqual(result.commit,expected.id); assert.deepEqual(f.git(["cat-file","commit",result.commit.hex]),expected.bytes);
  for (const entry of f.entries) assert.deepEqual(f.git(["cat-file","blob",entry.gitBlob.hex]),f.files.get(entry.path));
  const listing = f.git(["ls-tree","-rz","--full-tree",result.commit.hex]);
  assert.ok(listing.includes(Buffer.from("100755 blob"))); assert.ok(listing.includes(Buffer.from("120000 blob"))); assert.ok(listing.includes(Buffer.from("e\u0301 🪶.sh")));
  // Reopening uses existing bytes only. Readback cannot substitute a different
  // tree, parent, author or message, or repeat the original creation command.
  const reader = await BrokerGitObjects.open(f.store.config);
  let inspection;
  try { inspection = await reader.inspectCommit(f.plan); } finally { await reader.close(); }
  assert.equal(inspection.kind,"verified");
  assert.deepEqual(inspection.commit,result.commit);
  assert.equal((await f.store.inspectCommit({ ...f.plan, message: "Different message" })).kind,"unproven");
  const child = { ...f.plan, parent: result.commit, message: "Next exact commit" };
  const next = await f.store.commit(child); assert.deepEqual(f.git(["cat-file","commit",next.commit.hex]),encodeGitCommit(child).bytes);
  f.git(["fsck","--strict","--no-reflogs"]);
  assert.ok(!(await readdir(f.directory)).some(name => name.startsWith(".crew-object-")));
});

test("changed candidate bytes and partial source streams fail without creating the expected tree or a commit", async t => {
  const f = await fixture(t,"sha1");
  await assert.rejects(f.store.importCandidate(f.manifest,() => (async function* () { yield Buffer.from("Changed bytes"); })()),BrokerObjectsRefused);
  await assert.rejects(f.store.importCandidate(f.manifest,() => (async function* () { throw new Error("Interrupted source"); })()),/Interrupted source/);
  assert.equal((await f.store.inspectCommit(f.plan)).kind,"unproven");
  assert.ok(!(await readdir(f.directory)).some(name => name.startsWith(".crew-object-")));
});

test("unexpected Git metadata cannot redirect the private store through alternates, grafts, common directories or replacement refs", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  for (const relative of ["commondir","gitdir","shallow","info/grafts","objects/info/alternates","objects/info/http-alternates","refs/replace"]) {
    await mkdir(join(f.directory,relative,".."),{ recursive: true }); await writeFile(join(f.directory,relative),"Untrusted metadata");
    try { await assert.rejects(f.store.commit(f.plan),BrokerObjectsRefused); }
    finally { await rm(join(f.directory,relative)); }
  }
  const config = join(f.directory,"config"), saved = await readFile(config);
  await writeFile(config,Buffer.concat([saved,Buffer.from('[include]\n path=/must-not-open\n')]));
  await assert.rejects(f.store.commit(f.plan),BrokerObjectsRefused); await writeFile(config,saved);
  const homeCanary = join(f.root,"host-canary"); await writeFile(homeCanary,"Unrelated host bytes");
  await rm(config); await symlink(homeCanary,config); await assert.rejects(f.store.commit(f.plan));
  assert.equal(await readFile(homeCanary,"utf8"),"Unrelated host bytes");
});

test("an inherited object-directory override cannot move candidate data outside the broker's private repository", async t => {
  const f = await fixture(t,"sha1"), outside = join(f.root,"outside-objects"); await mkdir(outside);
  const prior = process.env.GIT_OBJECT_DIRECTORY; process.env.GIT_OBJECT_DIRECTORY = outside;
  try {
    await f.store.importCandidate(f.manifest,f.source); const committed = await f.store.commit(f.plan);
    assert.deepEqual(f.git(["cat-file","commit",committed.commit.hex]),encodeGitCommit(f.plan).bytes);
  } finally { if (prior === undefined) delete process.env.GIT_OBJECT_DIRECTORY; else process.env.GIT_OBJECT_DIRECTORY = prior; }
  assert.deepEqual(await readdir(outside),[]);
});

test("a substituted objects directory is refused before Git can write through a symbolic link", async t => {
  const f = await fixture(t,"sha1"), outside = join(f.root,"outside-objects"); await mkdir(outside);
  await rename(join(f.directory,"objects"),join(f.directory,"objects-saved")); await symlink(outside,join(f.directory,"objects"));
  await assert.rejects(f.store.importCandidate(f.manifest,f.source),BrokerObjectsRefused);
  assert.deepEqual(await readdir(outside),[]);
});

test("a symbolic object prefix cannot redirect a newly imported blob outside the private store", async t => {
  const f = await fixture(t,"sha1"), outside = join(f.root,"outside-prefix"); await mkdir(outside);
  const prefix = f.entries[0].gitBlob.hex.slice(0,2); await symlink(outside,join(f.directory,"objects",prefix));
  await assert.rejects(f.store.importCandidate(f.manifest,f.source),BrokerObjectsRefused);
  assert.deepEqual(await readdir(outside),[]);
});

test("a commit cannot be created or adopted from an incomplete candidate object graph", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), blob = f.entries[0].gitBlob.hex;
  await rm(join(f.directory,"objects",blob.slice(0,2),blob.slice(2)));
  await assert.rejects(f.store.inspectCommit(f.plan),BrokerObjectsRefused);
  await assert.rejects(f.store.commit({ ...f.plan, parent: committed.commit, message: "Must not create a child over missing source bytes" }),BrokerObjectsRefused);
});

test("readback refuses a missing repository without initializing one", async t => {
  const f = await fixture(t,"sha1"), missing = join(f.root,"missing.git");
  await assert.rejects(BrokerGitObjects.open({ ...f.store.config, directory: missing }));
  await assert.rejects(readFile(join(missing,"HEAD")),{ code: "ENOENT" });
  assert.ok(!(await readdir(f.root)).includes("missing.git"));
});
