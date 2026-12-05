import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { BrokerGitRepository, BrokerGitRefused } from "../../src/service/job-broker-git.ts";
import { candidateEntry, prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { encodeGitBlob, encodeGitCommit, gitObjectFormat, gitObjectId } from "../../src/service/job-git-objects.ts";
import { gitSourceTree, GitSourceBatch, GitSourceRefused, parseGitSourceListing } from "../../src/service/job-git-source-tree.ts";
import { gitBundleHeader, gitBundleRef } from "../../src/service/job-git-bundle-contract.ts";
import { maximumGitConfigurationBytes } from "../../src/service/job-git-configuration.ts";

async function fixture(t: TestContext,format: typeof gitObjectFormat.options[number],additionalFiles: Map<string,Buffer> = new Map()) {
  const root = await mkdtemp(join(tmpdir(),"crew-broker-objects-")), directory = join(root,"broker.git");
  t.after(() => rm(root,{ recursive: true, force: true }));
  const store = await BrokerGitRepository.create({ directory, format, maxBytes: 16 * 1024 ** 2 }); t.after(() => store.close());
  const files = new Map([["binary",Buffer.from([0,1,255,0,10])],["dir/run e\u0301 🪶.sh",Buffer.from("#!/bin/sh\nprintf preserved\n")],["link",Buffer.from("binary")],...additionalFiles]);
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
    const chunkBytes = bytes.length > 65536 ? 65536 : 3;
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) yield bytes.subarray(offset,offset + chunkBytes);
  })();
  const git = (args: string[], input?: Buffer) => execFileSync("/usr/bin/git",["--no-replace-objects",`--git-dir=${directory}`, ...args],
    { env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, input, stdio: "pipe", maxBuffer: 2 * 1024 ** 2 });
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
  const reader = await BrokerGitRepository.open(f.store.config);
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
  await assert.rejects(f.store.importCandidate(f.manifest,() => (async function* () { yield Buffer.from("Changed bytes"); })()),BrokerGitRefused);
  await assert.rejects(f.store.importCandidate(f.manifest,() => (async function* () { throw new Error("Interrupted source"); })()),/Interrupted source/);
  assert.equal((await f.store.inspectCommit(f.plan)).kind,"unproven");
  assert.ok(!(await readdir(f.directory)).some(name => name.startsWith(".crew-object-")));
});

test("unexpected Git metadata cannot redirect the private store through alternates, grafts, common directories or replacement refs", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  for (const relative of ["commondir","gitdir","shallow","packed-refs","info/grafts","objects/info/alternates","objects/info/http-alternates","refs/replace"]) {
    await mkdir(join(f.directory,relative,".."),{ recursive: true }); await writeFile(join(f.directory,relative),"Untrusted metadata");
    try { await assert.rejects(f.store.commit(f.plan),BrokerGitRefused); }
    finally { await rm(join(f.directory,relative)); }
  }
  const config = join(f.directory,"config"), saved = await readFile(config);
  await writeFile(config,Buffer.concat([saved,Buffer.from('[include]\n path=/must-not-open\n')]));
  await assert.rejects(f.store.commit(f.plan),BrokerGitRefused); await writeFile(config,saved);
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
  await assert.rejects(f.store.importCandidate(f.manifest,f.source),BrokerGitRefused);
  assert.deepEqual(await readdir(outside),[]);
});

test("a symbolic object prefix cannot redirect a newly imported blob outside the private store", async t => {
  const f = await fixture(t,"sha1"), outside = join(f.root,"outside-prefix"); await mkdir(outside);
  const prefix = f.entries[0].gitBlob.hex.slice(0,2); await symlink(outside,join(f.directory,"objects",prefix));
  await assert.rejects(f.store.importCandidate(f.manifest,f.source),BrokerGitRefused);
  assert.deepEqual(await readdir(outside),[]);
});

test("a commit cannot be created or adopted from an incomplete candidate object graph", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), blob = f.entries[0].gitBlob.hex;
  await rm(join(f.directory,"objects",blob.slice(0,2),blob.slice(2)));
  await assert.rejects(f.store.inspectCommit(f.plan),BrokerGitRefused);
  await assert.rejects(f.store.commit({ ...f.plan, parent: committed.commit, message: "Must not create a child over missing source bytes" }),BrokerGitRefused);
});

test("readback refuses a missing repository without initializing one", async t => {
  const f = await fixture(t,"sha1"), missing = join(f.root,"missing.git");
  await assert.rejects(BrokerGitRepository.open({ ...f.store.config, directory: missing }));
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
  assert.equal(f.git(["for-each-ref","--format=%(refname)","refs/crew/export"]).toString(),"");
  assert.deepEqual(await f.store.inspectBundle(request),{ kind: "verified", receipt });
  const receiver = join(f.root,"receiver.git"), home = join(f.root,"receiver-home"); await mkdir(home);
  const git = (args: string[], input?: Buffer) => execFileSync("/usr/bin/git",["--no-replace-objects",`--git-dir=${receiver}`,"-c","core.hooksPath=/dev/null",...args],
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
  await assert.rejects(f.store.inspectBundle({ ...request, commit: other.commit }),BrokerGitRefused);
  await chmod(bundle,0o600); const corrupt = Buffer.from(saved); corrupt[corrupt.length - 1] ^= 1;
  await writeFile(bundle,corrupt); await chmod(bundle,0o400);
  await assert.rejects(f.store.inspectBundle(request),BrokerGitRefused);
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
    await chmod(bundle,0o400); await assert.rejects(f.store.inspectBundle(request),BrokerGitRefused);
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
  await assert.rejects(f.store.inspectBundle(request),BrokerGitRefused);
  assert.equal((await f.store.inspectCommit(f.plan)).kind,"verified");
});

test("an export ref directory cannot redirect Git writes outside the broker repository", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), outside = join(f.root,"outside-refs"); await mkdir(outside);
  await rm(join(f.directory,"refs/crew"),{recursive:true});
  await symlink(outside,join(f.directory,"refs/crew"));
  await assert.rejects(f.store.exportBundle({ bundleId: randomUUID(), commit: committed.commit }),BrokerGitRefused);
  assert.deepEqual(await readdir(outside),[]);
});

test("a bundle larger than its configured byte allowance is retained as incomplete and cannot be retried", async t => {
  const f = await fixture(t,"sha1"); await f.store.importCandidate(f.manifest,f.source); const committed = await f.store.commit(f.plan);
  // A real valid but poorly compressible Git object keeps this an actual pack
  // limit check, without a fake Git executable or a production-sized fixture.
  const large = Buffer.from(`tree ${f.plan.tree.hex}\nparent ${committed.commit.hex}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\n${randomBytes(1200000).toString("hex")}`);
  const file = join(f.root,"large-commit"); await writeFile(file,large);
  const tip = gitObjectId.parse({ format: "sha1", hex: f.git(["hash-object","-t","commit","-w",file]).toString().trim() });
  const bounded = await BrokerGitRepository.open({ ...f.store.config, maxBytes: 1048576 }), request = { bundleId: randomUUID(), commit: tip };
  try {
    await assert.rejects(bounded.exportBundle(request),error => error instanceof BrokerGitRefused && error.code === "broker_git_capacity");
    assert.equal((await bounded.inspectBundle(request)).kind,"unproven");
    await assert.rejects(bounded.exportBundle(request),{ code: "EEXIST" });
  } finally { await bounded.close(); }
  assert.equal(f.git(["for-each-ref","--format=%(refname)","refs/crew/export"]).toString(),"");
});

for (const format of gitObjectFormat.options) test(`actual ${format} Git source manifests bind every byte, mode, safe link and parent tree`, async t => {
  const f = await fixture(t, format); await f.store.importCandidate(f.manifest, f.source);
  const committed = await f.store.commit(f.plan), observed = await f.store.sourceTree(committed.commit);
  assert.deepEqual(observed, { version: 1, commit: committed.commit, gitTree: f.manifest.gitTree,
    treeDigest: f.manifest.treeDigest, entries: f.manifest.entries, bytes: f.manifest.bytes });
  for (const altered of [
    { ...observed, bytes: observed.bytes + 1 },
    { ...observed, entries: [...observed.entries].reverse() },
    { ...observed, treeDigest: "0".repeat(64) },
    { ...observed, gitTree: committed.commit },
  ]) assert.equal(gitSourceTree.safeParse(altered).success, false);
  const request = { sourceId: randomUUID(), commit: committed.commit }, receipt = await f.store.retainSourceTree(request);
  assert.deepEqual(await f.store.inspectSourceTree(receipt), observed);
  const path = join(f.directory, `crew-source-${receipt.sourceId}.json`), before = await lstat(path, { bigint: true });
  assert.equal(before.mode & 0o7777n, 0o444n);
  assert.deepEqual(await f.store.retainSourceTree(request), receipt);
  assert.equal((await lstat(path, { bigint: true })).ino, before.ino);
  await assert.rejects(f.store.inspectSourceTree({ ...receipt, manifestDigest: "0".repeat(64) }), BrokerGitRefused);
  await chmod(path, 0o600); await writeFile(path, "incomplete"); await chmod(path, 0o444);
  await assert.rejects(f.store.retainSourceTree(request), BrokerGitRefused);
  assert.equal(await readFile(path, "utf8"), "incomplete", "A partial retained manifest must never be repaired or overwritten");
  const fresh = await f.store.retainSourceTree({ sourceId: randomUUID(), commit: committed.commit });
  assert.notEqual(fresh.sourceId, receipt.sourceId); assert.deepEqual(await f.store.inspectSourceTree(fresh), observed);
  assert.equal(await readFile(path, "utf8"), "incomplete", "A fresh explicit operation cannot alter its predecessor's partial artifact");
  await assert.rejects(f.store.sourceTree(f.manifest.gitTree), BrokerGitRefused);
  const tag = Buffer.from(`object ${committed.commit.hex}\ntype commit\ntag fixture\ntagger Fixture <fixture@example.invalid> 1700000000 +0000\n\nA tag is not the requested commit\n`);
  const tagId = gitObjectId.parse({ format, hex: f.git(["hash-object", "-t", "tag", "-w", "--stdin"], tag).toString().trim() });
  await assert.rejects(f.store.sourceTree(tagId), BrokerGitRefused);
  const blob = f.entries[0].gitBlob;
  await rm(join(f.directory, "objects", blob.hex.slice(0, 2), blob.hex.slice(2)));
  await assert.rejects(f.store.sourceTree(committed.commit));
});

for (const format of gitObjectFormat.options) test(`actual ${format} configuration snapshots retain verified Git bytes without overwriting partial evidence`,async t => {
  const files = new Map([[".github/workflows/ci.yml",Buffer.from("name: Exact e\u0301 🪶\non: push\njobs: {}\n")],
    ["actions/owned/action.yml",Buffer.from("name: Owned\nruns:\n  using: composite\n  steps: []\n")],
    ["app/Dockerfile",Buffer.from("FROM scratch\n")]]);
  const f = await fixture(t,format,files); await f.store.importCandidate(f.manifest,f.source);
  const committed = await f.store.commit(f.plan), sourceReceipt = await f.store.retainSourceTree({sourceId:randomUUID(),commit:committed.commit});
  const source = await f.store.inspectSourceTree(sourceReceipt), receipt = await f.store.retainConfiguration(sourceReceipt);
  const snapshot = await f.store.inspectConfiguration({receipt,source}); assert.equal(snapshot.kind,"complete");
  if (snapshot.kind !== "complete") assert.fail();
  assert.deepEqual(snapshot.files.map(file => file.entry.path),[...files.keys()].sort());
  for (const file of snapshot.files) assert.deepEqual(Buffer.from(file.content,"base64"),files.get(file.entry.path));
  const path = join(f.directory,`crew-config-${receipt.sourceId}.json`), before = await lstat(path,{bigint:true});
  assert.equal(before.mode & 0o7777n,0o444n); assert.deepEqual(await f.store.retainConfiguration(sourceReceipt),receipt);
  assert.equal((await lstat(path,{bigint:true})).ino,before.ino);
  const reopened = await BrokerGitRepository.open(f.store.config);
  try { assert.deepEqual(await reopened.inspectConfiguration({receipt,source}),snapshot); }
  finally { await reopened.close(); }
  await assert.rejects(f.store.inspectConfiguration({receipt:{...receipt,digest:"0".repeat(64)},source}),BrokerGitRefused);
  await chmod(path,0o600); await writeFile(path,"partial configuration"); await chmod(path,0o444);
  await assert.rejects(f.store.retainConfiguration(sourceReceipt),BrokerGitRefused);
  assert.equal(await readFile(path,"utf8"),"partial configuration");
});

test("a configuration above the retained-byte limit is explicitly unavailable while its source remains verifiable",async t => {
  const f = await fixture(t,"sha1",new Map([["action.yml",Buffer.alloc(maximumGitConfigurationBytes+1,65)]]));
  await f.store.importCandidate(f.manifest,f.source); const committed = await f.store.commit(f.plan);
  const sourceReceipt = await f.store.retainSourceTree({sourceId:randomUUID(),commit:committed.commit});
  const source = await f.store.inspectSourceTree(sourceReceipt), receipt = await f.store.retainConfiguration(sourceReceipt);
  const snapshot = await f.store.inspectConfiguration({receipt,source});
  assert.equal(snapshot.kind,"unavailable"); assert.ok(snapshot.kind === "unavailable" && snapshot.reason === "size_limit");
  assert.ok(receipt.metadataBytes < 1024); assert.deepEqual(await f.store.inspectSourceTree(sourceReceipt),source);
});

test("real Git trees with submodules, unsafe symlinks or non-UTF8 paths cannot become trusted checkout manifests", async t => {
  const f = await fixture(t, "sha1"); await f.store.importCandidate(f.manifest, f.source);
  const base = await f.store.commit(f.plan);
  const blob = (bytes: Buffer) => gitObjectId.parse({ format: "sha1", hex: f.git(["hash-object", "-t", "blob", "-w", "--stdin"], bytes).toString().trim() });
  const unsafeLink = blob(Buffer.from("../outside")), cyclicLink = blob(Buffer.from("link"));
  const metadataLink = blob(Buffer.from(".git/config")), mixedMetadataLink = blob(Buffer.from("dir/.GiT/config"));
  const trees = [
    Buffer.from(`160000 commit ${base.commit.hex}\tmodule\0`),
    Buffer.from(`120000 blob ${unsafeLink.hex}\tlink\0`),
    Buffer.from(`120000 blob ${cyclicLink.hex}\tlink\0`),
    Buffer.from(`120000 blob ${metadataLink.hex}\tlink\0`),
    Buffer.from(`120000 blob ${mixedMetadataLink.hex}\tlink\0`),
    Buffer.from(`100644 blob ${f.entries[0].gitBlob.hex}\t.git/config\0`),
    Buffer.concat([Buffer.from(`100644 blob ${f.entries[0].gitBlob.hex}\t`), Buffer.from([255, 0])]),
  ];
  for (const raw of trees) {
    // --literally permits constructing malformed Git objects for the boundary
    // proof; the production code never uses this option.
    const fields = raw.subarray(0, raw.indexOf(9)).toString().split(" ");
    const rawTree = Buffer.concat([Buffer.from(`${fields[0]} `), raw.subarray(raw.indexOf(9) + 1, -1), Buffer.from([0]), Buffer.from(fields[2], "hex")]);
    const tree = gitObjectId.parse({ format: "sha1", hex: f.git(["hash-object", "--literally", "-t", "tree", "-w", "--stdin"], rawTree).toString().trim() });
    const commit = encodeGitCommit({ ...f.plan, tree });
    f.git(["hash-object", "-t", "commit", "-w", "--stdin"], commit.bytes);
    await assert.rejects(f.store.sourceTree(commit.id));
  }
});

test("source inventory enforces total content budget while hashing actual large Git blobs", { timeout: 10000 }, async t => {
  const f = await fixture(t, "sha1"), bytes = Buffer.alloc(2 * 1024 ** 2, 0xab);
  const blob = gitObjectId.parse({ format: "sha1", hex: f.git(["hash-object", "-w", "--stdin"], bytes).toString().trim() });
  const tree = gitObjectId.parse({ format: "sha1", hex: f.git(["mktree"], Buffer.from(`100644 blob ${blob.hex}\tlarge\n`)).toString().trim() });
  const commit = encodeGitCommit({ ...f.plan, tree }); f.git(["hash-object", "-t", "commit", "-w", "--stdin"], commit.bytes);
  const source = await f.store.sourceTree(commit.id);
  assert.equal(source.bytes, bytes.length); assert.equal(source.entries[0].digest, createHash("sha256").update(bytes).digest("hex"));
  const bounded = await BrokerGitRepository.open({ ...f.store.config, maxBytes: 1048576 });
  try { await assert.rejects(bounded.sourceTree(commit.id), GitSourceRefused); } finally { await bounded.close(); }
});

test("Git batch decoding preserves fragmented binary bytes and refuses truncation, trailing data and wrong identities", async () => {
  const bytes = Buffer.from([0, 255, 10, 0, 13]), object = encodeGitBlob({ format: "sha1", bytes }).id;
  const entry = parseGitSourceListing(Buffer.from(`100644 blob ${object.hex}\tfile\0`), "sha1")[0];
  const packet = Buffer.concat([Buffer.from(`${object.hex} blob ${bytes.length}\n`), bytes, Buffer.from("\n")]);
  async function* fragmented(input: Buffer) { for (const byte of input) yield Buffer.from([byte]); }
  const reader = new GitSourceBatch(fragmented(packet)), observed = await reader.blob(entry, 10); await reader.end();
  assert.equal(observed.digest, createHash("sha256").update(bytes).digest("hex")); assert.equal(observed.bytes, bytes.length);
  for (const bad of [packet.subarray(0, -1), Buffer.concat([packet, Buffer.from("unexpected")]),
    Buffer.from(packet.toString("latin1").replace(object.hex, "0".repeat(40)), "latin1")]) {
    const broken = new GitSourceBatch(fragmented(bad));
    await assert.rejects(async () => { await broken.blob(entry, 10); await broken.end(); }, GitSourceRefused);
  }
});

test("source inventory preserves leading Unicode BOM characters in real Git names and symlink targets", async t => {
  const f = await fixture(t, "sha1"), files = new Map([["\uFEFFfile", Buffer.from([0, 255, 1])], ["link", Buffer.from("\uFEFFfile")]]);
  const entries = [...files].map(([path, bytes]) => {
    const gitBlob = gitObjectId.parse({ format: "sha1", hex: f.git(["hash-object", "-w", "--stdin"], bytes).toString().trim() });
    const common = { path, gitBlob, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") };
    return candidateEntry.parse(path === "link" ? { ...common, kind: "symlink", mode: "120000", target: "\uFEFFfile" } : { ...common, kind: "file", mode: "100644" });
  });
  const tree = prepareCandidateTree({ format: "sha1", entries });
  const raw = Buffer.concat(tree.entries.map(entry => Buffer.from(`${entry.mode} blob ${entry.gitBlob.hex}\t${entry.path}\0`)));
  const actualTree = gitObjectId.parse({ format: "sha1", hex: f.git(["mktree", "-z"], raw).toString().trim() });
  assert.deepEqual(actualTree, tree.gitTree);
  const commit = encodeGitCommit({ ...f.plan, tree: actualTree }); f.git(["hash-object", "-t", "commit", "-w", "--stdin"], commit.bytes);
  assert.deepEqual((await f.store.sourceTree(commit.id)).entries, tree.entries);
});

test("source inventory refuses a loose commit whose bytes no longer hash to its recorded identity", async t => {
  const f = await fixture(t, "sha1"); await f.store.importCandidate(f.manifest, f.source);
  const original = await f.store.commit(f.plan), other = encodeGitCommit({ ...f.plan, message: "Changed committed bytes" });
  const path = join(f.directory, "objects", original.commit.hex.slice(0, 2), original.commit.hex.slice(2));
  await chmod(path, 0o600); await writeFile(path, deflateSync(Buffer.concat([Buffer.from(`commit ${other.bytes.length}\0`), other.bytes])));
  await assert.rejects(f.store.sourceTree(original.commit), BrokerGitRefused);
});

for (const format of gitObjectFormat.options) test(`retained ${format} commits survive pruning and require their exact durable reference`, async t => {
  const f = await fixture(t,format); await f.store.importCandidate(f.manifest,f.source);
  const first = await f.store.commit(f.plan), childPlan = { ...f.plan, parent: first.commit, message: "Retained child" };
  const child = await f.store.commit(childPlan);
  f.git(["prune","--expire=now"]);
  const reopened = await BrokerGitRepository.open(f.store.config);
  try {
    assert.equal((await reopened.inspectCommit(f.plan)).kind,"verified");
    assert.equal((await reopened.inspectCommit(childPlan)).kind,"verified");
    assert.deepEqual(f.git(["cat-file","commit",child.commit.hex]),encodeGitCommit(childPlan).bytes);
  } finally { await reopened.close(); }
  const reference = join(f.directory,"refs/crew/commits",child.commit.hex);
  await rm(reference);
  assert.equal((await f.store.inspectCommit(childPlan)).kind,"unproven","Missing retention does not become a successful readback");
  await writeFile(reference,first.commit.hex + "\n",{mode:0o600});
  await assert.rejects(f.store.inspectCommit(childPlan),BrokerGitRefused);
  await assert.rejects(f.store.commit(childPlan),BrokerGitRefused,"A mismatched retention reference cannot be overwritten");
  assert.equal(await readFile(reference,"utf8"),first.commit.hex + "\n");
});
