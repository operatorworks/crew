import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { BrokerGitObjects, BrokerObjectsRefused } from "../../src/service/job-broker-objects.ts";
import { candidateEntry, prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { encodeGitBlob, encodeGitCommit, gitObjectFormat, gitObjectId } from "../../src/service/job-git-objects.ts";
import { gitBundleHeader, gitBundleRef } from "../../src/service/job-git-bundle-contract.ts";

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

for (const format of gitObjectFormat.options) test(`${format} bundles carry exact history into an independent credential-free Git repository`, async t => {
  const f = await fixture(t,format); await f.store.importCandidate(f.manifest,f.source);
  const first = await f.store.commit(f.plan), secondPlan = { ...f.plan, parent: first.commit, message: "Second history entry\n" };
  const second = await f.store.commit(secondPlan), request = { bundleId: randomUUID(), commit: second.commit };
  assert.equal((await f.store.inspectBundle(request)).kind,"unproven");
  const receipt = await f.store.exportBundle(request), bundle = join(f.directory,`crew-bundle-${request.bundleId}.bundle`), bytes = await readFile(bundle);
  assert.equal(receipt.bytes,bytes.length); assert.equal(receipt.digest,createHash("sha256").update(bytes).digest("hex"));
  assert.ok(bytes.subarray(0,gitBundleHeader(request).length).equals(gitBundleHeader(request)));
  assert.equal((await lstat(bundle)).mode & 0o7777,0o400);
  assert.equal(f.git(["for-each-ref","--format=%(refname)"]).toString(),"");
  assert.deepEqual(await f.store.inspectBundle(request),{ kind: "verified", receipt });
  const receiver = join(f.root,"receiver.git"), home = join(f.root,"receiver-home"); await mkdir(home);
  const git = (args: string[]) => execFileSync("/usr/bin/git",["--no-replace-objects",`--git-dir=${receiver}`,"-c","core.hooksPath=/dev/null",...args],
    { env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "pipe" });
  git(["init","--bare","--template=",`--object-format=${format}`,receiver]);
  assert.equal(git(["bundle","list-heads",bundle]).toString(),`${second.commit.hex} ${gitBundleRef(request)}\n`);
  git(["-c","transfer.fsckObjects=true","bundle","unbundle",bundle]);
  assert.deepEqual(git(["cat-file","commit",second.commit.hex]),encodeGitCommit(secondPlan).bytes);
  assert.deepEqual(git(["cat-file","commit",first.commit.hex]),encodeGitCommit(f.plan).bytes);
  assert.deepEqual(git(["ls-tree","-rz",second.commit.hex]),f.git(["ls-tree","-rz",second.commit.hex]));
  for (const entry of f.entries) assert.deepEqual(git(["cat-file","blob",entry.gitBlob.hex]),f.files.get(entry.path));
  git(["fsck","--strict","--no-reflogs",second.commit.hex]);
  assert.equal(git(["remote"]).toString(),""); assert.deepEqual(await readdir(home),[]);
  await assert.rejects(f.store.exportBundle(request),{ code: "EEXIST" });
  assert.deepEqual(await readFile(bundle),bytes);
});

test("bundle readback cannot repair a partial export, change its prepared tip or adopt a corrupt pack", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), request = { bundleId: randomUUID(), commit: committed.commit };
  const bundle = join(f.directory,`crew-bundle-${request.bundleId}.bundle`);
  await writeFile(bundle,"Interrupted export",{ mode: 0o600 });
  assert.equal((await f.store.inspectBundle(request)).kind,"unproven");
  await assert.rejects(f.store.exportBundle(request),{ code: "EEXIST" });
  assert.equal(await readFile(bundle,"utf8"),"Interrupted export"); await rm(bundle);
  await f.store.exportBundle(request); const saved = await readFile(bundle);
  const other = await f.store.commit({ ...f.plan, parent: committed.commit, message: "Another tip" });
  await assert.rejects(f.store.inspectBundle({ ...request, commit: other.commit }),BrokerObjectsRefused);
  await chmod(bundle,0o600); const corrupt = Buffer.from(saved); corrupt[corrupt.length - 1] ^= 1;
  await writeFile(bundle,corrupt); await chmod(bundle,0o400);
  await assert.rejects(f.store.inspectBundle(request),BrokerObjectsRefused);
  assert.deepEqual(await readFile(bundle),corrupt);
  assert.ok(!(await readdir(f.directory)).some(name => name.startsWith(".crew-bundle-check-")));
});

test("bundle validation refuses extra refs, prerequisites and alternate capabilities before Git sees the pack", async t => {
  const f = await fixture(t,"sha256"); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), request = { bundleId: randomUUID(), commit: committed.commit };
  const bundle = join(f.directory,`crew-bundle-${request.bundleId}.bundle`);
  await f.store.exportBundle(request); const bytes = await readFile(bundle), header = gitBundleHeader(request);
  for (const line of [`${committed.commit.hex} refs/heads/other\n`,`-${committed.commit.hex} missing parent\n`,`@filter=blob:none\n`]) {
    await chmod(bundle,0o600);
    await writeFile(bundle,Buffer.concat([header.subarray(0,header.length - 1),Buffer.from(line),bytes.subarray(header.length - 1)]));
    await chmod(bundle,0o400); await assert.rejects(f.store.inspectBundle(request),BrokerObjectsRefused);
  }
});

test("bundle readback requires its own complete graph even when the broker already has every source object", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), request = { bundleId: randomUUID(), commit: committed.commit };
  const bundle = join(f.directory,`crew-bundle-${request.bundleId}.bundle`); await f.store.exportBundle(request);
  // Valid empty PACK, including its real checksum. The bundle header advertises
  // a tip which is present only in the broker's original object directory.
  const pack = Buffer.alloc(12); pack.write("PACK"); pack.writeUInt32BE(2,4);
  const incomplete = Buffer.concat([gitBundleHeader(request),pack,createHash("sha1").update(pack).digest()]);
  await chmod(bundle,0o600); await writeFile(bundle,incomplete); await chmod(bundle,0o400);
  await assert.rejects(f.store.inspectBundle(request),BrokerObjectsRefused);
  assert.equal((await f.store.inspectCommit(f.plan)).kind,"verified");
});

test("an export ref directory cannot redirect Git writes outside the broker repository", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), outside = join(f.root,"outside-refs"); await mkdir(outside);
  await symlink(outside,join(f.directory,"refs/crew"));
  await assert.rejects(f.store.exportBundle({ bundleId: randomUUID(), commit: committed.commit }),BrokerObjectsRefused);
  assert.deepEqual(await readdir(outside),[]);
});

test("a bundle larger than its configured byte allowance is retained as incomplete and cannot be retried", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source); const committed = await f.store.commit(f.plan);
  // A real valid but poorly compressible Git object keeps this an actual pack
  // limit check, without a fake Git executable or a production-sized fixture.
  const large = Buffer.from(`tree ${f.plan.tree.hex}\nparent ${committed.commit.hex}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\n${randomBytes(1200000).toString("hex")}`);
  const file = join(f.root,"large-commit"); await writeFile(file,large);
  const tip = gitObjectId.parse({ format: "sha1", hex: f.git(["hash-object","-t","commit","-w",file]).toString().trim() });
  const bounded = await BrokerGitObjects.open({ ...f.store.config, maxBytes: 1048576 }), request = { bundleId: randomUUID(), commit: tip };
  try {
    await assert.rejects(bounded.exportBundle(request),error => error instanceof BrokerObjectsRefused && error.code === "broker_objects_capacity");
    assert.equal((await bounded.inspectBundle(request)).kind,"unproven");
    await assert.rejects(bounded.exportBundle(request),{ code: "EEXIST" });
  } finally { await bounded.close(); }
  assert.equal(f.git(["for-each-ref","--format=%(refname)"]).toString(),"");
});
