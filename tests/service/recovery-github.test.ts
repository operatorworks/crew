import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import type { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import type { githubPull } from "../../src/service/job-github-contract.ts";
import { reconcileRecoveryGitHub } from "../../src/service/recovery-github.ts";
import { ownedGitHubFixture, type Reply } from "./job-github-fixture.ts";

const repository = {host:"github.com",owner:"owned-fixture",name:"repository"};
const principal = {id:1,login:"owned-fixture"}, facts = {id:2,full_name:"owned-fixture/repository",
  html_url:"https://github.com/owned-fixture/repository",default_branch:"main"};
const stamp = "2026-12-08T00:00:00Z";
function pull(jobId:string, sha:string, number:number): z.infer<typeof githubPull> {
  return {id:100+number,number,node_id:`PR_owned_${number}`,state:"open",draft:true,title:"Private owned title",user:principal,
    body:`PRIVATE_REMOTE_BODY\n\n<!-- crew-job:${jobId} crew-operation:${randomUUID()} -->`,
    head:{ref:`codex/crew-${jobId}`,sha,repo:facts},base:{ref:"main",sha:"a".repeat(40),repo:facts},
    html_url:`${facts.html_url}/pull/${number}`,created_at:stamp,updated_at:stamp,merged_at:null};
}

test("recovery inventories post-RPO pushes and PRs, including lost jobs, without a remote write", async t => {
  const jobId=randomUUID(),lostJobId=randomUUID();
  let advanced=false,base="",target="",pulls:ReturnType<typeof pull>[]=[];
  const fixture=await ownedGitHubFixture(t,(request):Reply=>{
    assert.equal(request.method,"GET");assert.equal(request.body,null);
    if(request.path==="/user")return {status:200,body:principal};
    if(request.path==="/repos/owned-fixture/repository")return {status:200,body:facts};
    if(request.path==="/repos/owned-fixture/repository/git/matching-refs/heads/codex/crew-")return {status:200,
      body:(advanced?[jobId,lostJobId]:[jobId]).map(id=>({ref:`refs/heads/codex/crew-${id}`,object:{type:"commit",sha:advanced?target:base}}))};
    const url=new URL(request.path,"https://api.github.com");
    assert.equal(url.pathname,"/repos/owned-fixture/repository/pulls");
    assert.equal(url.searchParams.get("state"),"all");assert.equal(url.searchParams.has("head"),false);assert.equal(url.searchParams.has("base"),false);
    if(!advanced)return {status:200,body:[]};
    if(url.searchParams.get("page")==="1"){
      url.searchParams.set("page","2");return {status:200,body:[pulls[0]],headers:{link:`<${url}>; rel="next"`}};
    }
    assert.equal(url.searchParams.get("page"),"2");return {status:200,body:[pulls[1]]};
  });
  const gitDirectory=join(fixture.directory,"remote.git"),env={PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",
    GIT_CONFIG_SYSTEM:"/dev/null",GIT_AUTHOR_NAME:"Owned fixture",GIT_AUTHOR_EMAIL:"owned@crew.invalid",GIT_COMMITTER_NAME:"Owned fixture",GIT_COMMITTER_EMAIL:"owned@crew.invalid"};
  const git=(args:string[],input="")=>execFileSync("/usr/bin/git",[`--git-dir=${gitDirectory}`,...args],{env,input,encoding:"utf8",stdio:["pipe","pipe","pipe"]}).trim();
  git(["init","--bare","--template=","--initial-branch=main",gitDirectory]);const tree=git(["mktree"]);
  base=git(["commit-tree",tree],"Captured baseline\n");target=git(["commit-tree",tree,"-p",base],"After recovery point\n");
  git(["update-ref",`refs/heads/codex/crew-${jobId}`,base]);
  const captured={repository,repositoryId:2,principalId:1,jobs:[{jobId,branch:`codex/crew-${jobId}`,commit:base,pulls:[]}]};
  assert.equal(reconcileRecoveryGitHub(captured,await fixture.api.recoveryInventory(repository)).kind,"matched");
  // The retained state has neither the later push nor either PR. The second
  // job itself was created after the recovery point and is absent altogether.
  git(["update-ref",`refs/heads/codex/crew-${jobId}`,target]);git(["update-ref",`refs/heads/codex/crew-${lostJobId}`,target]);
  pulls=[pull(jobId,target,1),{...pull(lostJobId,target,2),state:"closed",merged_at:stamp}];advanced=true;
  const observation=await fixture.api.recoveryInventory(repository),result=reconcileRecoveryGitHub(captured,observation);
  assert.equal(git(["rev-parse",`refs/heads/codex/crew-${jobId}`]),target);
  assert.equal(result.kind,"quarantined");assert.equal(result.scope,"observation_only");assert.equal(result.issues.length,4);
  assert.equal(result.issues.filter(issue=>issue.kind==="branch").length,2);assert.equal(result.issues.filter(issue=>issue.kind==="pull").length,2);
  assert.ok(!JSON.stringify(observation).includes("PRIVATE_REMOTE_BODY"));assert.ok(!JSON.stringify(observation).includes("Private owned title"));
  assert.equal(observation.pulls[1].pull.merged_at,stamp);
  const complete={...captured,jobs:observation.pulls.map(value=>{assert.ok(value.marker);return {jobId:value.marker.jobId,
    branch:`codex/crew-${value.marker.jobId}`,commit:target,pulls:[{id:value.pull.id,number:value.pull.number,
      operationId:value.marker.operationId,contentDigest:canonicalDigest(value.pull)}]};})};
  assert.equal(reconcileRecoveryGitHub(complete,observation).kind,"matched");
  const missing=reconcileRecoveryGitHub(complete,{...observation,branches:[],pulls:[]});
  assert.equal(missing.kind,"quarantined");assert.equal(missing.issues.length,4);
  assert.ok(missing.issues.every(issue=>issue.reason==="missing"));
  const copied={...observation,pulls:observation.pulls.map(value=>({...value,marker:{jobId:randomUUID(),operationId:randomUUID()}}))};
  assert.equal(reconcileRecoveryGitHub(complete,copied).issues.filter(issue=>issue.kind==="pull").length,2);
  // Fork PR whose head branch happens to share unrelated jobA's branch name MUST NOT attribute jobA.
  const forkUnrelatedJobId = randomUUID();
  const forkMarkerJobId = complete.jobs[0].jobId;
  const forkPull = {
    ...observation.pulls[0],
    pull: {
      ...observation.pulls[0].pull,
      id: 99999, number: 99,
      head: { ref: `codex/crew-${forkUnrelatedJobId}`, sha: target, repo: { id: 777777, full_name: "fork-owner/repository" } },
    },
    marker: { jobId: forkMarkerJobId, operationId: randomUUID() },
  };
  const forkReconciled = reconcileRecoveryGitHub(complete, { ...observation, pulls: [...observation.pulls, forkPull] });
  const forkIssue = forkReconciled.issues.find(issue => issue.kind === "pull" && issue.identity === "99");
  assert.ok(forkIssue);
  assert.equal(forkIssue.jobIds.includes(forkUnrelatedJobId), false, "Fork PR head branch name must not quarantine an unrelated job");
  assert.ok(forkIssue.jobIds.includes(forkMarkerJobId));
  assert.throws(()=>reconcileRecoveryGitHub({...complete,principalId:999},observation),/identity changed/);
  assert.ok(fixture.received.every(request=>request.method==="GET"));await fixture.assertClean();
});

for(const mode of ["redirect","duplicate","pagination","foreign"] as const)test(`recovery refuses ${mode} instead of emitting a complete inventory`,async t=>{
  const jobId=randomUUID(),ref={ref:`refs/heads/codex/crew-${jobId}`,object:{type:"commit",sha:"b".repeat(40)}};
  const fixture=await ownedGitHubFixture(t,(request):Reply=>{
    if(request.path==="/user")return {status:200,body:principal};
    if(request.path==="/repos/owned-fixture/repository")return {status:200,body:facts};
    if(request.path.includes("matching-refs")){
      if(mode==="redirect")return {status:302,body:null,headers:{location:"https://example.invalid/private"}};
      if(mode==="duplicate")return {status:200,body:[ref,ref]};
      if(mode==="pagination")return {status:200,body:[ref],headers:{link:'<https://example.invalid/private>; rel="next"'}};
      return {status:200,body:[]};
    }
    return {status:200,body:[{...pull(jobId,"b".repeat(40),1),base:{ref:"main",sha:"a".repeat(40),repo:{...facts,id:999}}}]};
  });
  await assert.rejects(fixture.api.recoveryInventory(repository));
  assert.ok(fixture.received.every(request=>request.method==="GET"));await fixture.assertClean();
});
