import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { nativeDatabase } from "./native-fixtures.ts";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { ownedGitHubFixture, type Reply } from "./job-github-fixture.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { JobCommands } from "../../src/service/job-commands.ts";

const repository={host:"github.com",owner:"owned-fixture",name:"repository"},principal={id:1,login:"owned-fixture"};
const facts={id:2,full_name:"owned-fixture/repository",html_url:"https://github.com/owned-fixture/repository",default_branch:"main"};
test("an empty restored SQL binding set does not replace explicit external catalog review",async t=>{
  const db=await nativeDatabase(t),f=await controlledRestore(t,db.pool);
  await f.accept();const history=await f.historyBinding();await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_repository_bindings")).rows[0].n,0);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  assert.equal((await f.recovery.status()).control.phase,"restored");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"restored");
  let inspections=0;
  const receipt=await f.recovery.inventoryRestoredGitHub([],async()=>{inspections++;throw new Error("No remote is configured in this owned fixture");});
  assert.equal(receipt.status,"recorded");assert.equal(receipt.repositories,0);assert.match(receipt.inventoryDigest,/^[a-f0-9]{64}$/);assert.equal(inspections,0);
  await f.recovery.resume(f.hooks,f.manifest);assert.equal((await f.recovery.status()).control.phase,"active");
});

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
  assert.equal((await db.pool.query("SELECT jsonb_array_length(github_inventories) AS n FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].n,1);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  const neverInspect=async()=>{throw new Error("Changed scope must fail before another inspection");};
  await assert.rejects(f.recovery.inventoryRestoredGitHub([],neverInspect),/missing or quarantined/);
  await assert.rejects(f.recovery.inventoryRestoredGitHub([{...plan[0],repositoryId:999}],neverInspect),/missing or quarantined/);
  assert.equal((await db.pool.query("SELECT jsonb_array_length(github_inventories) AS n FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].n,1);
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
  let reads=0, appeared=false;
  const lateBranch={ref:`refs/heads/codex/crew-${randomUUID()}`,object:{type:"commit",sha:"a".repeat(40)}};
  const inspect=async()=>{reads++;return {repository:facts,principal,branches:appeared?[lateBranch]:[],pulls:[]};};
  const expected={repository,repositoryId:2,principalId:1,jobs:[]};
  await assert.rejects(f.recovery.inventoryRestoredGitHub([expected],inspect),/missing or quarantined/);assert.equal(reads,0);
  const plan=[{...expected,jobs:[{jobId:db.key.jobId,branch:`codex/crew-${db.key.jobId}`,commit:null,pulls:[]}]}];
  assert.equal((await f.recovery.inventoryRestoredGitHub(plan,inspect)).status,"recorded");assert.equal(reads,1);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/remote resolution/);
  appeared=true;
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest,inspect),/remote resolution/);
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"restored");
  appeared=false;
  await f.recovery.resume(f.hooks,f.manifest,inspect);assert.equal((await f.recovery.status()).control.phase,"active");
  assert.equal(reads,3);
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"active");
  await assert.rejects(f.recovery.inventoryRestoredGitHub(plan,inspect));
});
