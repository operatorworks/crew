import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob, encodeGitCommit } from "../../src/service/job-git-objects.ts";
import { GitTreePaths } from "../../src/service/job-git-tree-paths.ts";
import { collectGitConfiguration, verifyGitConfiguration } from "../../src/service/job-git-configuration.ts";
import { gitSourceTree } from "../../src/service/job-git-source-tree.ts";

// Git receives the same exact blobs/trees as the owned filesystem. The resolver
// sees only that verified metadata, never an open host directory or file path.
test("saved Git paths follow file and directory symlinks to the same configuration bytes as a real checkout", async t => {
  const root = await mkdtemp(join(tmpdir(),"crew-git-tree-paths-")); t.after(() => rm(root,{recursive:true,force:true}));
  const checkout = join(root,"checkout"), repository = join(root,"objects.git"); await mkdir(checkout);
  const files = new Map([["configs/action-spec",Buffer.from("name: Exact e\u0301 🪶\nruns:\n  using: composite\n  steps: []\n")],
    ["configs/ci/ci.yml",Buffer.from("name: CI\non: push\njobs: {}\n")], ["e\u0301 🪶/action.yaml",Buffer.from("name: Unicode\n")],
    ["build/Dockerfile",Buffer.from("FROM scratch\n")],
    ["notdir",Buffer.from("ordinary file")]]);
  const links = new Map([["actions/reusable/action.yml","../../configs/action-spec"],["local-action","actions/reusable"],
    ["alias","local-action"],[".github/workflows","../configs/ci"],["dangling/action.yml","../missing/metadata"],["bad/action.yml","../notdir/suffix"]]);
  const git = (args: string[], input?: Buffer) => execFileSync("/usr/bin/git",[`--git-dir=${repository}`, ...args],{
    env:{PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null"},input,stdio:"pipe"});
  git(["init","--bare","--template=",repository]);
  const entries = [];
  for (const [path,bytes] of files) {
    await mkdir(dirname(join(checkout,path)),{recursive:true}); await writeFile(join(checkout,path),bytes);
    const object = encodeGitBlob({format:"sha1",bytes}); assert.equal(git(["hash-object","-w","--stdin"],bytes).toString().trim(),object.id.hex);
    entries.push({kind:"file",mode:"100644",path,bytes:bytes.length,digest:createHash("sha256").update(bytes).digest("hex"),gitBlob:object.id});
  }
  for (const [path,target] of links) {
    await mkdir(dirname(join(checkout,path)),{recursive:true}); await symlink(target,join(checkout,path));
    const bytes=Buffer.from(target), object=encodeGitBlob({format:"sha1",bytes}); git(["hash-object","-w","--stdin"],bytes);
    entries.push({kind:"symlink",mode:"120000",path,target,bytes:bytes.length,digest:createHash("sha256").update(bytes).digest("hex"),gitBlob:object.id});
  }
  const tree=prepareCandidateTree({format:"sha1",entries});
  for(const object of tree.trees) assert.equal(git(["hash-object","-t","tree","-w","--stdin"],object.bytes).toString().trim(),object.id.hex);
  const person={name:"Fixture",email:"fixture@example.invalid",unixSeconds:1700000000};
  const commit=encodeGitCommit({format:"sha1",tree:tree.gitTree,parent:null,author:person,committer:person,message:"Owned metadata"});
  assert.equal(git(["hash-object","-t","commit","-w","--stdin"],commit.bytes).toString().trim(),commit.id.hex);
  const source=gitSourceTree.parse({version:1,commit:commit.id,gitTree:tree.gitTree,treeDigest:tree.treeDigest,entries:tree.entries,bytes:tree.entries.reduce((sum,entry)=>sum+entry.bytes,0)});
  const index=new GitTreePaths(source);
  for(const path of ["actions/reusable/action.yml","local-action/action.yml","alias/action.yml","e\u0301 🪶/action.yaml"]){
    const selected=index.resolve(path);assert.equal(selected.kind,"file");if(selected.kind!=="file")assert.fail();
    assert.equal(await realpath(join(checkout,path)),join(checkout,selected.entry.path));
    const bytes=await readFile(join(checkout,path));assert.equal(createHash("sha256").update(bytes).digest("hex"),selected.entry.digest);
    assert.deepEqual(git(["cat-file","blob",selected.entry.gitBlob.hex]),bytes);
  }
  assert.deepEqual(index.resolve("local-action"),{kind:"directory",path:"actions/reusable"});
  const relative = index.resolveFrom({directory:"alias",relative:"../../configs/action-spec"});
  assert.equal(relative.kind,"file");if(relative.kind!=="file")assert.fail();
  assert.equal(await realpath(`${checkout}/alias/../../configs/action-spec`),join(checkout,relative.entry.path));
  assert.throws(()=>index.resolveFrom({directory:"alias",relative:"../../../outside"}));
  assert.deepEqual(index.resolve("."),{kind:"directory",path:"."});
  assert.equal(index.resolve("dangling/action.yml").kind,"missing"); await assert.rejects(readFile(join(checkout,"dangling/action.yml")),{code:"ENOENT"});
  assert.equal(index.resolve("bad/action.yml").kind,"not_directory"); await assert.rejects(readFile(join(checkout,"bad/action.yml")),{code:"ENOTDIR"});
  for(const path of ["../escape","/etc/passwd","alias/../configs/action-spec","bad\\path"])assert.throws(()=>index.resolve(path));
  const selected=index.resolve("alias/action.yml");assert.equal(selected.kind,"file");if(selected.kind!=="file")assert.fail();
  assert.throws(()=>Object.assign(selected.entry,{path:"different"}));assert.throws(()=>Object.assign(selected.entry.gitBlob,{hex:"0".repeat(40)}));
  const snapshot=await collectGitConfiguration(source,async function* (entry) {
    const bytes=git(["cat-file","blob",entry.gitBlob.hex]);
    for(let offset=0;offset<bytes.length;offset+=3)yield bytes.subarray(offset,offset+3);
  });
  assert.equal(snapshot.kind,"complete");if(snapshot.kind!=="complete")assert.fail();
  assert.deepEqual(snapshot.files.map(file=>file.entry.path),["build/Dockerfile","configs/action-spec","configs/ci/ci.yml","e\u0301 🪶/action.yaml"]);
  assert.deepEqual(verifyGitConfiguration(source,snapshot),snapshot);
  for(const file of snapshot.files)assert.deepEqual(Buffer.from(file.content,"base64"),await readFile(join(checkout,file.entry.path)));
  for(const files of [snapshot.files.slice(1),[...snapshot.files,snapshot.files[0]],snapshot.files.toReversed(),
    snapshot.files.map((file,index)=>index===0?{...file,content:Buffer.from("changed").toString("base64")}:file)])
    assert.throws(()=>verifyGitConfiguration(source,{...snapshot,files}));
  await assert.rejects(collectGitConfiguration(source,async function*(){yield Buffer.from("wrong object");}));
  await assert.rejects(collectGitConfiguration(source,async function*(){}));
});
