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
    if(url.pathname.endsWith("/comments"))return {status:200,body:[]};
    assert.equal(url.pathname,"/repos/owned-fixture/repository/pulls");
    assert.equal(url.searchParams.get("state"),"all");assert.equal(url.searchParams.has("head"),false);assert.equal(url.searchParams.has("base"),false);
    if(!advanced)return {status:200,body:[]};
    if(url.searchParams.get("page")==="1"){
      url.pathname="/repositories/2/pulls";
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
  const duplicate={...complete,jobs:complete.jobs.map(job=>({...job,pulls:[...job.pulls,...job.pulls]}))};
  assert.throws(()=>reconcileRecoveryGitHub(duplicate,observation));
  const missing=reconcileRecoveryGitHub(complete,{...observation,branches:[],pulls:[]});
  assert.equal(missing.kind,"quarantined");assert.equal(missing.issues.length,4);
  assert.ok(missing.issues.every(issue=>issue.reason==="missing"));
  const copied={...observation,pulls:observation.pulls.map(value=>({...value,marker:{jobId:randomUUID(),operationId:randomUUID()}}))};
  assert.equal(reconcileRecoveryGitHub(complete,copied).issues.filter(issue=>issue.kind==="pull").length,2);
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


test("an owned post-capture reply quarantines even if the branch and pull are unchanged",async t=>{
  const jobId=randomUUID(),sha="a".repeat(40),operationId=randomUUID(),commentOperation=randomUUID();
  const saved={...pull(jobId,sha,1),body:`<!-- crew-job:${jobId} crew-operation:${operationId} -->`};
  const comment={id:11,node_id:"IC_11",body:`PRIVATE_REPLY\n\n<!-- crew-job:${jobId} crew-operation:${commentOperation} -->`,
    user:principal,issue_url:"https://api.github.com/repos/owned-fixture/repository/issues/1",html_url:saved.html_url+"#issuecomment-11",
    created_at:stamp,updated_at:stamp};
  let advanced=false, edited=false, collaborator=false;
  const f=await ownedGitHubFixture(t,(request):Reply=>{
    const url=new URL(request.path,"https://api.github.com"),path=url.pathname;
    if(path==="/user")return {status:200,body:principal};
    if(path==="/repos/owned-fixture/repository")return {status:200,body:facts};
    if(path.includes("/matching-refs/"))return {status:200,body:[{ref:`refs/heads/codex/crew-${jobId}`,object:{type:"commit",sha}}]};
    if(path.endsWith("/pulls"))return {status:200,body:[collaborator?{...saved,user:{id:5,login:"collaborator"}}:saved]};
    assert.equal(path,"/repos/owned-fixture/repository/issues/1/comments");
    const copied={...comment,id:12,node_id:"IC_12",html_url:saved.html_url+"#issuecomment-12",user:{id:4,login:"another-user"}};
    if(!advanced)return {status:200,body:[copied]};
    if(url.searchParams.get("page")==="1")return {status:200,body:[copied],headers:{
      link:'<https://api.github.com/repositories/2/issues/1/comments?per_page=100&page=2>; rel="next"'}};
    assert.equal(url.searchParams.get("page"),"2");
    return {status:200,body:[edited?{...comment,body:"Edited private reply"}:comment]};
  });
  const initial=await f.api.recoveryInventory(repository);
  const plan={repository,repositoryId:2,principalId:1,jobs:[{jobId,branch:`codex/crew-${jobId}`,commit:sha,
    pulls:[{id:saved.id,number:1,operationId,contentDigest:canonicalDigest(initial.pulls[0].pull)}]}]};
  assert.equal(reconcileRecoveryGitHub(plan,initial).kind,"matched");
  advanced=true;
  const next=await f.api.recoveryInventory(repository);
  assert.ok(!JSON.stringify(next).includes("PRIVATE_REPLY"));
  assert.deepEqual(reconcileRecoveryGitHub(plan,next).issues,[{kind:"reply",identity:"1/11",reason:"unknown_or_changed"}]);
  assert.equal(next.pulls[0].replies.length,1);
  const known={id:comment.id,operationId:commentOperation,contentDigest:next.pulls[0].replies[0].contentDigest};
  const reviewed={...plan,jobs:[{...plan.jobs[0],pulls:[{...plan.jobs[0].pulls[0],replies:[known]}]}]};
  assert.equal(reconcileRecoveryGitHub(reviewed,next).kind,"matched");
  assert.deepEqual(reconcileRecoveryGitHub(reviewed,initial).issues,[{kind:"reply",identity:"1/11",reason:"missing"}]);
  edited=true;
  const withoutMarker=await f.api.recoveryInventory(repository);
  assert.equal(withoutMarker.pulls[0].replies[0].marker,null);
  assert.deepEqual(reconcileRecoveryGitHub(plan,withoutMarker).issues,[{kind:"reply",identity:"1/11",reason:"unknown_or_changed"}]);
  collaborator=true;
  const collaboratorPull=await f.api.recoveryInventory(repository);
  assert.equal(collaboratorPull.pulls[0].pull.user.login,"collaborator");
  assert.deepEqual(reconcileRecoveryGitHub(plan,collaboratorPull).issues.map(issue=>issue.kind),["pull","reply"]);
  assert.ok(f.received.every(request=>request.method==="GET"));await f.assertClean();
});
