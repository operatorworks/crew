import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import { nativeDatabase, enrolled } from "./native-fixtures.ts";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { ownedGitHubFixture, type Reply } from "./job-github-fixture.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { githubCompactPullFor } from "../../src/service/job-github-contract.ts";

const repository={host:"github.com",owner:"owned-fixture",name:"repository"},principal={id:1,login:"owned-fixture"};
const facts={id:2,full_name:"owned-fixture/repository",html_url:"https://github.com/owned-fixture/repository",default_branch:"main"};
test("durable post-RPO quarantine survives retry and prevents actual Core/fence activation",async t=>{
  const db=await nativeDatabase(t),f=await controlledRestore(t,db.pool);
  await f.accept();const history=await f.historyBinding();await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  const lostJob=randomUUID(),fixture=await ownedGitHubFixture(t,(request):Reply=>{
    assert.equal(request.method,"GET");
    if(request.path==="/user")return {status:200,body:principal};
    if(request.path==="/repos/owned-fixture/repository")return {status:200,body:facts};
    if(request.path.includes("matching-refs"))return {status:200,body:[{ref:`refs/heads/codex/crew-${lostJob}`,object:{type:"commit",sha:"a".repeat(40)}}]};
    return {status:200,body:[]};
  });
  const plan=[{repository,repositoryId:2,principalId:1,jobs:[]}];
  assert.equal((await f.recovery.inventoryRestoredGitHub(plan,value=>fixture.api.recoveryInventory(value))).status,"quarantined");
  const before=(await db.pool.query("SELECT github_inventories FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].github_inventories;
  assert.equal(before.length,1);assert.equal(before[0].repositories[0].issues[0].identity,`refs/heads/codex/crew-${lostJob}`);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  assert.equal((await f.recovery.status()).control.phase,"restored");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"restored");
  await assert.rejects(db.pool.query("UPDATE birbcrew_ts.recovery_runs SET github_inventories='[]'"),{code:"23514"});
  assert.deepEqual((await db.pool.query("SELECT github_inventories FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].github_inventories,before);
  await f.recovery.inventoryRestoredGitHub(plan,value=>fixture.api.recoveryInventory(value));
  assert.equal((await db.pool.query("SELECT jsonb_array_length(github_inventories) AS n FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].n,2);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  const role="remote_inventory_"+randomUUID().replaceAll("-",""),connection=await db.pool.connect();
  try{
    await connection.query(`CREATE ROLE ${role}`);
    await connection.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO ${role}`);
    await connection.query(`GRANT SELECT,UPDATE ON birbcrew_ts.recovery_runs TO ${role}`);
    await connection.query(`SET SESSION AUTHORIZATION ${role}`);
    await assert.rejects(connection.query("UPDATE birbcrew_ts.recovery_runs SET github_inventories=github_inventories||jsonb_build_array($1::jsonb)",
      [JSON.stringify(before[0])]),{code:"42501"});
  }finally{
    await connection.query("RESET SESSION AUTHORIZATION");
    await connection.query(`REVOKE ALL ON birbcrew_ts.recovery_runs FROM ${role}`);
    await connection.query(`REVOKE USAGE ON SCHEMA birbcrew_ts FROM ${role}`);
    await connection.query(`DROP ROLE ${role}`);connection.release();
  }
});

test("a bound restored job requires complete repository coverage before activation",async t=>{
  const db=await controllerFixture(t),publication=new JobPublication();await db.controller().tick(db.key,db.context);
  const commandId=randomUUID();
  await db.auth.within(db.actor.header,(connection,actor)=>db.jobs.admit(connection,actor,db.key.jobId,
    {commandId,action:{kind:"message",text:"Inspect https://github.com/owned-fixture/repository/issues/1"}}));
  await db.store.transaction(connection=>new JobCommands().applyMessage(connection,{...db.key,commandId}));
  assert.equal((await db.store.transaction(connection=>publication.prepareRepository(connection,{...db.key,repository,transport:"ssh"}))).kind,"bound");
  const f=await controlledRestore(t,db.pool);await f.accept();const history=await f.historyBinding();
  await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  let reads=0;
  const inspect=async()=>{reads++;return {repository:facts,principal,branches:[],pulls:[]};};
  const expected={repository,repositoryId:2,principalId:1,jobs:[]};
  await assert.rejects(f.recovery.inventoryRestoredGitHub([expected],inspect),/missing or quarantined/);assert.equal(reads,0);
  const plan=[{...expected,jobs:[{jobId:db.key.jobId,branch:`codex/crew-${db.key.jobId}`,commit:null,pulls:[]}]}];
  assert.equal((await f.recovery.inventoryRestoredGitHub(plan,inspect)).status,"recorded");assert.equal(reads,1);
  await f.recovery.resume(f.hooks,f.manifest);assert.equal((await f.recovery.status()).control.phase,"active");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"active");
  await assert.rejects(f.recovery.inventoryRestoredGitHub(plan,inspect));
});

test("explicit operator review quarantines affected jobs, preserves unrelated jobs, and supports owner Stop resolution",async t=>{
  const db=await controllerFixture(t),publication=new JobPublication();await db.controller().tick(db.key,db.context);
  const affectedJobId=db.key.jobId;
  const bindCmd=randomUUID();
  await db.auth.within(db.actor.header,(connection,actor)=>db.jobs.admit(connection,actor,affectedJobId,
    {commandId:bindCmd,action:{kind:"message",text:"Inspect https://github.com/owned-fixture/repository/issues/1"}}));
  await db.store.transaction(connection=>new JobCommands().applyMessage(connection,{...db.key,commandId:bindCmd}));
  assert.equal((await db.store.transaction(connection=>publication.prepareRepository(connection,{...db.key,repository,transport:"ssh"}))).kind,"bound");
  // Create a second unrelated clean job for the same owner/agent.
  const unrelatedJobId=randomUUID(),unrelatedCmd=randomUUID();
  const {rows:[member]}=await db.pool.query("SELECT member_id FROM birbcrew_ts.coding_jobs WHERE job_id=$1",[affectedJobId]);
  await db.auth.within(db.actor.header,(connection,actor)=>db.jobs.create(connection,actor,member.member_id,
    {jobId:unrelatedJobId,commandId:unrelatedCmd,title:"Unrelated clean job",text:"Continue local work"}));
  await db.store.transaction(async connection=>{
    await new JobCommands().initialize(connection,{ownerId:db.key.ownerId,jobId:unrelatedJobId},{api:"fixture",provider:"fixture",id:"fixture"});
    await new JobCommands().applyMessage(connection,{ownerId:db.key.ownerId,jobId:unrelatedJobId,commandId:unrelatedCmd});
    const cleanJob=await db.jobs.get(connection,db.key.ownerId,unrelatedJobId,true);
    await db.jobs.transition(connection,db.key.ownerId,unrelatedJobId,{desired:"running",work:"implementing",execution:cleanJob.execution});
  });

  const f=await controlledRestore(t,db.pool);await f.accept();const history=await f.historyBinding();
  await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  const lostJobId=randomUUID(),sha="a".repeat(40),stamp="2026-12-08T00:00:00Z";
  const inspect=async()=>({
    repository:facts,principal,
    branches:[
      {ref:`refs/heads/codex/crew-${affectedJobId}`,object:{type:"commit",sha}},
      {ref:`refs/heads/codex/crew-${lostJobId}`,object:{type:"commit",sha}},
    ],
    pulls:[
      {pull:githubCompactPullFor({id:101,number:1,node_id:"PR_1",state:"open",draft:true,title:"Private",body:"",user:principal,
        head:{ref:`codex/crew-${affectedJobId}`,sha,repo:facts},base:{ref:"main",sha:"b".repeat(40),repo:facts},
        html_url:`${facts.html_url}/pull/1`,created_at:stamp,updated_at:stamp,merged_at:null}),
        marker:{jobId:affectedJobId,operationId:randomUUID()},mentionsOwnership:true},
    ],
  });
  const plan=[{repository,repositoryId:2,principalId:1,jobs:[{jobId:affectedJobId,branch:`codex/crew-${affectedJobId}`,commit:null,pulls:[]}]}];
  const inv=await f.recovery.inventoryRestoredGitHub(plan,inspect);
  assert.equal(inv.status,"quarantined");
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);

  // Omitting an affected job, omitting an unmatched lost-job issue, or supplying the wrong digest is refused.
  const lostIssue={repository,kind:"branch" as const,identity:`refs/heads/codex/crew-${lostJobId}`,reason:"unknown_or_changed" as const,jobIds:[lostJobId]};
  await assert.rejects(f.recovery.reviewRestoredGitHub({inventoryDigest:"0".repeat(64),quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[lostIssue]}),/review does not match/);
  await assert.rejects(f.recovery.reviewRestoredGitHub({inventoryDigest:inv.inventoryDigest,quarantinedJobs:[],acknowledgedUnmatchedIssues:[lostIssue]}),/review does not match/);
  await assert.rejects(f.recovery.reviewRestoredGitHub({inventoryDigest:inv.inventoryDigest,quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[]}),/review does not match/);

  // Non-operator role cannot write github_reviews directly.
  const role="remote_review_"+randomUUID().replaceAll("-",""),conn=await db.pool.connect();
  try{
    await conn.query(`CREATE ROLE ${role}`);
    await conn.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO ${role}`);
    await conn.query(`GRANT SELECT,UPDATE ON birbcrew_ts.recovery_runs TO ${role}`);
    await conn.query(`SET SESSION AUTHORIZATION ${role}`);
    await assert.rejects(conn.query("UPDATE birbcrew_ts.recovery_runs SET github_reviews=github_reviews||jsonb_build_array('{}'::jsonb)"),{code:"42501"});
  }finally{
    await conn.query("RESET SESSION AUTHORIZATION");
    await conn.query(`REVOKE ALL ON birbcrew_ts.recovery_runs FROM ${role}`);
    await conn.query(`REVOKE USAGE ON SCHEMA birbcrew_ts FROM ${role}`);
    await conn.query(`DROP ROLE ${role}`);conn.release();
  }

  const reviewed=await f.recovery.reviewRestoredGitHub({inventoryDigest:inv.inventoryDigest,quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[lostIssue]});
  assert.equal(reviewed.status,"reviewed");
  assert.deepEqual(reviewed.quarantinedJobs,[affectedJobId]);
  assert.equal(reviewed.acknowledgedUnmatchedIssues,1);

  // A newer inventory with different observations invalidates the earlier review.
  const secondInv=await f.recovery.inventoryRestoredGitHub(plan,async()=>({
    repository:facts,principal,
    branches:[{ref:`refs/heads/codex/crew-${affectedJobId}`,object:{type:"commit",sha:"c".repeat(40)}}],
    pulls:[],
  }));
  assert.notEqual(secondInv.inventoryDigest,inv.inventoryDigest);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);

  // Review the latest inventory and activate.
  const latestReview=await f.recovery.reviewRestoredGitHub({inventoryDigest:secondInv.inventoryDigest,quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[]});
  assert.equal(latestReview.status,"reviewed");
  await f.recovery.resume(f.hooks,f.manifest);
  assert.equal((await f.recovery.status()).control.phase,"active");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"active");

  // Affected job is durably quarantined with an open owner recovery card and cannot acquire execution slots.
  const affected=await db.store.transaction(c=>db.jobs.get(c,db.key.ownerId,affectedJobId));
  assert.equal(affected.work,"blocked");
  assert.equal(affected.execution.kind,"recovery_required");
  assert.deepEqual(await db.store.transaction(c=>new JobExecutions().acquire(c,{ownerId:db.key.ownerId,jobId:affectedJobId})),{kind:"parked"});
  const {rows:[cardRow]}=await db.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL",[affectedJobId]);
  const card=recoveryCardSchema.parse(cardRow.body);
  assert.equal(card.terminationProven,false);
  assert.deepEqual(card.dispositions,["retain_uncertainty_and_stop"]);
  assert.equal(card.operationId,affected.execution.operationId);

  // Unrelated clean job remains untouched and eligible for execution.
  const unrelated=await db.store.transaction(c=>db.jobs.get(c,db.key.ownerId,unrelatedJobId));
  assert.equal(unrelated.desired,"running");assert.equal(unrelated.work,"implementing");assert.equal(unrelated.execution.kind,"idle");
  const acquired=await db.store.transaction(c=>new JobExecutions().acquire(c,{ownerId:db.key.ownerId,jobId:unrelatedJobId}));
  assert.equal(acquired.kind,"acquired");

  // Quarantine history is immutable against deletion/truncation/mutation.
  await assert.rejects(db.pool.query("DELETE FROM birbcrew_ts.job_restore_quarantines"),{code:"23514"});
  await assert.rejects(db.pool.query("TRUNCATE birbcrew_ts.job_restore_quarantines"),{code:"23514"});
  await assert.rejects(db.pool.query("UPDATE birbcrew_ts.job_restore_quarantines SET issues='[]'::jsonb"),{code:"23514"});

  // Re-paired owner resolves the quarantine card with retain_uncertainty_and_stop; job settles to stopped.
  const repairedOwner=await enrolled(db.auth,db.key.ownerId);
  const resolveCmd=randomUUID();
  await db.auth.within(repairedOwner.header,(c,actor)=>db.jobs.admit(c,actor,affectedJobId,{
    commandId:resolveCmd,
    action:{kind:"resolveRecovery",disposition:"retain_uncertainty_and_stop",acknowledgePossibleDuplication:false,
      cardId:card.cardId,version:card.version,operationId:card.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision},
  }));
  const resolvedReceipt=await db.store.transaction(c=>new JobRecovery().resolve(c,{ownerId:db.key.ownerId,jobId:affectedJobId,commandId:resolveCmd}));
  assert.equal(resolvedReceipt.outcome.kind,"applied");
  const stoppedJob=await db.store.transaction(c=>db.jobs.get(c,db.key.ownerId,affectedJobId));
  assert.equal(stoppedJob.desired,"stopped");assert.equal(stoppedJob.work,"blocked");assert.equal(stoppedJob.execution.kind,"stopped");
  const {rows:[qRow]}=await db.pool.query("SELECT resolved_at,resolution_command_id FROM birbcrew_ts.job_restore_quarantines WHERE quarantine_id=$1",[card.operationId]);
  assert.ok(qRow.resolved_at);assert.equal(qRow.resolution_command_id,resolveCmd);
});
