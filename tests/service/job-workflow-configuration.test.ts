import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob, encodeGitCommit, gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { gitSourceTree } from "../../src/service/job-git-source-tree.ts";
import { collectGitConfiguration } from "../../src/service/job-git-configuration.ts";
import { compareWorkflowConfiguration } from "../../src/service/job-workflow-configuration.ts";
import { gitObjectsFixture } from "./job-git-fixtures.ts";

type Content = Buffer | {target:string};
for (const format of gitObjectFormat.options) test(`actual ${format} configuration comparisons distinguish action authority from ordinary application Dockerfiles`,async t => {
  const {git} = await gitObjectsFixture(t,format);
  async function snapshot(files:Map<string,Content>) {
    const entries = [...files].map(([path,content]) => {
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content.target), object = encodeGitBlob({format,bytes});
      assert.equal(git(["hash-object","-w","--stdin"],bytes).toString().trim(),object.id.hex);
      const common = {path,bytes:bytes.length,digest:createHash("sha256").update(bytes).digest("hex"),gitBlob:object.id};
      return Buffer.isBuffer(content) ? {...common,kind:"file",mode:"100644"} : {...common,kind:"symlink",mode:"120000",target:content.target};
    });
    const tree = prepareCandidateTree({format,entries});
    for (const object of tree.trees) assert.equal(git(["hash-object","-t","tree","-w","--stdin"],object.bytes).toString().trim(),object.id.hex);
    const person = {name:"Owned fixture",email:"fixture@example.invalid",unixSeconds:1700000000};
    const commit = encodeGitCommit({format,tree:tree.gitTree,parent:null,author:person,committer:person,message:"Configuration witness"});
    assert.equal(git(["hash-object","-t","commit","-w","--stdin"],commit.bytes).toString().trim(),commit.id.hex);
    const source = gitSourceTree.parse({version:1,commit:commit.id,gitTree:tree.gitTree,treeDigest:tree.treeDigest,entries:tree.entries,
      bytes:tree.entries.reduce((sum,entry) => sum + entry.bytes,0)});
    const configuration = await collectGitConfiguration(source,async function* (entry) { yield git(["cat-file","blob",entry.gitBlob.hex]); });
    return {source,configuration};
  }
  const files = new Map<string,Content>([
    [".github/workflows/ci.yml",Buffer.from("name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./actions/composite\n      - uses: ./alias\n")],
    ["actions/composite/action.yml",Buffer.from("name: Composite\nruns:\n  using: composite\n  steps:\n    - uses: ./local-action\n")],
    ["actions/custom/action.yml",{target:"../../metadata/action-spec"}],
    ["metadata/action-spec",Buffer.from("name: Docker\nruns:\n  using: docker\n  image: ../images/Dockerfile.release\n")],
    ["actions/images/Dockerfile.release",Buffer.from("FROM scratch\n")],
    ["actions/fallback/Dockerfile",Buffer.from("FROM scratch\n")],
    ["local-action",{target:"actions/fallback"}],["alias",{target:"actions/custom"}],
    ["app/Dockerfile",Buffer.from("FROM scratch\n")],["src/main.txt",Buffer.from("Application source\n")],
  ]);
  const parent = await snapshot(files);
  const compare = async (changes:Array<[string,Content]>) => {
    const target = await snapshot(new Map([...files,...changes]));
    return compareWorkflowConfiguration({parent:parent.source,target:target.source,parentConfiguration:parent.configuration,targetConfiguration:target.configuration});
  };
  const ordinary = await compare([["app/Dockerfile",Buffer.from("FROM alpine\n")],["src/main.txt",Buffer.from("Changed application source\n")]]);
  assert.equal(ordinary.requiresApproval,false); assert.equal(ordinary.analysis,"complete"); assert.deepEqual(ordinary.changes,[]);
  for (const path of ["actions/fallback/Dockerfile","actions/images/Dockerfile.release","metadata/action-spec",".github/workflows/ci.yml"]) {
    const original = files.get(path); assert.ok(Buffer.isBuffer(original));
    const result = await compare([[path,Buffer.concat([original,Buffer.from("# Changed exact bytes e\u0301 🪶\n")])]]);
    assert.equal(result.analysis,"complete",path); assert.equal(result.requiresApproval,true,path); assert.ok(result.changes.length > 0);
  }
  assert.equal((await compare([])).requiresApproval,false);
  const anchored = Buffer.from("on: push\njobs:\n  first:\n    steps: &steps\n      - uses: ./local-action\n  second:\n    steps: *steps\n");
  const anchoredParent = await snapshot(new Map([...files,[".github/workflows/ci.yml",anchored]]));
  const anchoredTarget = await snapshot(new Map([...files,[".github/workflows/ci.yml",anchored],["src/main.txt",Buffer.from("Changed\n")]]));
  const anchoredResult = compareWorkflowConfiguration({parent:anchoredParent.source,target:anchoredTarget.source,
    parentConfiguration:anchoredParent.configuration,targetConfiguration:anchoredTarget.configuration});
  assert.equal(anchoredResult.analysis,"complete"); assert.equal(anchoredResult.requiresApproval,false);
  for (const workflow of [Buffer.from("jobs: {}\njobs: {}\n"),Buffer.from([255,254,0]),
    Buffer.from("jobs:\n  test:\n    steps:\n      - uses: '${{ inputs.action }}'\n")]) {
    const before = await snapshot(new Map([...files,[".github/workflows/ci.yml",workflow]]));
    const after = await snapshot(new Map([...files,[".github/workflows/ci.yml",workflow],["src/main.txt",Buffer.from("Changed\n")]]));
    const result = compareWorkflowConfiguration({parent:before.source,target:after.source,parentConfiguration:before.configuration,targetConfiguration:after.configuration});
    assert.equal(result.analysis,"incomplete"); assert.equal(result.requiresApproval,true);
  }
  const invalid = await snapshot(new Map([...files,[".github/workflows/ci.yml",Buffer.from("jobs: [unterminated\n")]]));
  const invalidChanged = await snapshot(new Map([...files,[".github/workflows/ci.yml",Buffer.from("jobs: [unterminated\n")],["src/main.txt",Buffer.from("Changed\n")]]));
  const unresolved = compareWorkflowConfiguration({parent:invalid.source,target:invalidChanged.source,parentConfiguration:invalid.configuration,targetConfiguration:invalidChanged.configuration});
  assert.equal(unresolved.analysis,"incomplete"); assert.equal(unresolved.requiresApproval,true);
  assert.ok(parent.configuration.kind === "complete");
  const missing = {...parent.configuration,files:parent.configuration.files.slice(1)};
  assert.throws(() => compareWorkflowConfiguration({parent:parent.source,target:parent.source,parentConfiguration:parent.configuration,
    targetConfiguration:missing}));
});
