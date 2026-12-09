import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { enrolled } from "./native-fixtures.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { githubCompactPullFor } from "../../src/service/job-github-contract.ts";
import type { recoveryGitHubObservation } from "../../src/service/recovery-github-contract.ts";
import type { z } from "zod";
import { JobCommands } from "../../src/service/job-commands.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { DeviceAuth } from "../../src/service/device-auth.ts";
import { MemberStore } from "../../src/service/store.ts";
import { provisionApplicationDatabase } from "../../deploy/vm/application-database.mts";

const repository={host:"github.com",owner:"owned-fixture",name:"repository"};
async function fixture(t:Parameters<typeof controllerFixture>[0], options: {
  forged?: boolean; withoutInventory?: boolean; sameRepository?:boolean; withProposal?:boolean; withStop?:boolean;
} = {}) {
  const db=await controllerFixture(t),installationId=db.config.installationId;
  await db.store.transaction(async connection=>{
    const execution=await db.executions.get(connection,db.key);
    assert(execution);
    await db.executions.prepareRelease(connection,{...db.scope,termination:db.proof});
    const effects=controlledCleanup({...db.scope,installationId,adoptionId:execution.adoptionId});
    await db.executions.release(connection,{...db.scope,termination:db.proof,installationId,effects});
  });
  const commandId=randomUUID();
  await db.auth.within(db.actor.header,(connection,actor)=>db.jobs.admit(connection,actor,db.key.jobId,
    {commandId,action:{kind:"message",text:"Inspect https://github.com/owned-fixture/repository/issues/1"}}));
  await db.store.transaction(connection=>new JobCommands().applyMessage(connection,{...db.key,commandId}));
  assert.equal((await db.store.transaction(connection=>new JobPublication().prepareRepository(connection,{...db.key,repository,transport:"ssh"}))).kind,"bound");
  const untouched=randomUUID(),createCommand=randomUUID(),member=(await db.job()).memberId;
  await db.auth.within(db.actor.header,(connection,actor)=>db.jobs.create(connection,actor,member,
    {commandId:createCommand,jobId:untouched,title:"Unaffected",text:options.sameRepository
      ?"Inspect https://github.com/owned-fixture/repository/issues/2":"Stay local"}));
  const jobs=[{jobId:db.key.jobId,branch:`codex/crew-${db.key.jobId}`,commit:null,pulls:[]}];
  if(options.sameRepository){
    const key={ownerId:db.key.ownerId,jobId:untouched}, commands=new JobCommands();
    const {model}=parseCodingCheckpoint(await db.readCheckpoint());
    await db.store.transaction(async connection=>{
      await commands.initialize(connection,key,model);
      await commands.applyMessage(connection,{...key,commandId:createCommand});
    });
    assert.equal((await db.store.transaction(connection=>new JobPublication().prepareRepository(connection,{...key,repository,transport:"ssh"}))).kind,"bound");
    jobs.push({jobId:untouched,branch:`codex/crew-${untouched}`,commit:null,pulls:[]});
  }
  const lost=randomUUID(),plan=[{repository,repositoryId:2,principalId:1,jobs}];
  const observed:z.infer<typeof recoveryGitHubObservation>={repository:{id:2,full_name:"owned-fixture/repository",html_url:"https://github.com/owned-fixture/repository",default_branch:"main"},
    principal:{id:1,login:"owned-fixture"},branches:[lost,db.key.jobId].map(id=>({
      ref:`refs/heads/codex/crew-${id}`,object:{type:"commit",sha:"a".repeat(40)}})),pulls:[]};
  const forgedLost=randomUUID();
  if(options.forged){
    // The same-repository ref must never stop an existing job without a matching binding.
    observed.branches.push({ref:`refs/heads/codex/crew-${untouched}`,object:{type:"commit",sha:"a".repeat(40)}});
    const facts=observed.repository, operationId=randomUUID(), timestamp="2026-12-08T00:00:00Z";
    observed.pulls.push({marker:{jobId:untouched,operationId},mentionsOwnership:true,replies:[],pull:githubCompactPullFor({
      id:3,number:42,node_id:"owned-test",state:"open",draft:true,title:"Foreign pull",
      body:`<!-- crew-job:${untouched} crew-operation:${operationId} -->`,user:observed.principal,
      head:{ref:`codex/crew-${forgedLost}`,sha:"a".repeat(40),repo:{...facts,id:99}},
      base:{ref:"main",sha:"a".repeat(40),repo:facts},html_url:facts.html_url+"/pull/42",
      created_at:timestamp,updated_at:timestamp,merged_at:null,
    })});
  }
  let reads=0;
  const inspect=async()=>{reads++;return observed;};
  if(options.withProposal){
    const checkpoint=parseCodingCheckpoint(await db.readCheckpoint());
    assert.equal(checkpoint.pending,null);
    const proposal={role:"assistant",timestamp:Date.now(),api:checkpoint.model.api,provider:checkpoint.model.provider,model:checkpoint.model.id,
      content:[{type:"toolCall",id:"captured-unstarted",name:"run_command",arguments:{command:"false",purpose:"test",cwd:"."}}],
      usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      stopReason:"toolUse",thinkingLevel:"off"};
    const pending=parseCodingCheckpoint({...checkpoint,pending:{proposal,slots:[{kind:"proposed",toolName:"run_command",nativeCallId:"captured-unstarted"}]}});
    await db.pool.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1",[checkpoint.episodeId,JSON.stringify(pending)]);
  }
  const stop=options.withStop?await db.admit("stop"):null;
  const f=await controlledRestore(t,db.pool);await f.accept();const history=await f.historyBinding();
  await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  const inventory=options.withoutInventory?null:await f.recovery.inventoryRestoredGitHub(plan,inspect);
  const request={disposition:"retain_remote_stop_jobs",inventoryDigest:inventory?.inventoryDigest,plan};
  return {...db,...f,untouched,lost,forgedLost,member,observed,inspect,request,stop,reads:()=>reads};
}

test("explicit retention stops affected jobs, reserves lost IDs and preserves checkpoints and unrelated intent",async t=>{
  const f=await fixture(t,{sameRepository:true}),before=await f.readCheckpoint();
  const local=await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.untouched));
  const receipt=await f.recovery.resolveRestoredGitHub(f.request,f.inspect);
  assert.deepEqual(receipt.stoppedJobIds,[f.key.jobId,f.lost].sort());
  assert.equal((await f.job()).desired,"running");
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/remote resolution/);
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"restored");
  await f.recovery.resume(f.hooks,f.manifest,f.inspect);
  assert.equal((await f.job()).desired,"stopped");
  assert.equal((await f.job()).execution.kind,"stopped");
  assert.equal((await f.controller().tick(f.key,f.context)).kind,"terminal");
  assert.deepEqual(await f.readCheckpoint(),before);
  assert.deepEqual(await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.untouched)),local);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.recovery_reserved_jobs")).rows[0].n,2);
  const actor=await enrolled(f.auth,f.key.ownerId);
  await assert.rejects(f.auth.within(actor.header,(db,device)=>f.jobs.create(db,device,f.member,
    {commandId:randomUUID(),jobId:f.lost,title:"Reuse lost ID",text:"Must refuse"})),error=>error instanceof Error&&"code" in error&&error.code==="command_conflict");
  await assert.rejects(f.pool.query("INSERT INTO birbcrew_ts.coding_jobs(owner_id,job_id,member_id,state,memory_snapshot,profile) SELECT owner_id,$1,member_id,state,memory_snapshot,profile FROM birbcrew_ts.coding_jobs LIMIT 1",[f.lost]),{code:"23514"});
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.coding_jobs SET state=jsonb_set(state,'{desired}','\"running\"') WHERE job_id=$1",[f.key.jobId]),{code:"23514"});
  await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.recovery_reserved_jobs"),{code:"42501"});
  assert.equal(f.reads(),3);
});

test("a changed observation or inventory invalidates the operator decision before fence activation",async t=>{
  const f=await fixture(t);
  await assert.rejects(f.recovery.resolveRestoredGitHub({...f.request,inventoryDigest:"0".repeat(64)},f.inspect),/remote resolution/);
  await f.recovery.resolveRestoredGitHub(f.request,f.inspect);
  f.observed.branches[0].object.sha="b".repeat(40);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest,f.inspect),/remote resolution/);
  assert.equal((await f.recovery.status()).control.phase,"restored");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"restored");
  assert.equal((await f.job()).desired,"running");
  const updated=await f.recovery.inventoryRestoredGitHub(f.request.plan,f.inspect);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest,f.inspect),/remote resolution/);
  f.observed.branches[0].object.sha="a".repeat(40);
  const returned=await f.recovery.inventoryRestoredGitHub(f.request.plan,f.inspect);
  assert.notEqual(returned.inventoryDigest,f.request.inventoryDigest);
  assert.notEqual(returned.inventoryDigest,updated.inventoryDigest);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest,f.inspect),/remote resolution/);
  await f.recovery.resolveRestoredGitHub({...f.request,inventoryDigest:returned.inventoryDigest},f.inspect);
  await f.recovery.resume(f.hooks,f.manifest,f.inspect);
  assert.equal((await f.job()).desired,"stopped");
});

test("activation failure rolls back stopped intent and lost-ID reservations together",async t=>{
  const f=await fixture(t);await f.recovery.resolveRestoredGitHub(f.request,f.inspect);
  await f.pool.query(`CREATE FUNCTION birbcrew_ts.owned_activation_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Owned activation failure' USING ERRCODE='23514'; END $$;
    CREATE TRIGGER owned_activation_failure BEFORE UPDATE ON birbcrew_ts.coding_jobs FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.owned_activation_failure()`);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest,f.inspect),{code:"23514"});
  assert.equal((await f.recovery.status()).control.phase,"restored");assert.equal((await f.job()).desired,"running");
  const fence=await f.fence.observeOwnership(f.manifest.installation);
  assert.equal(fence.phase,"restored");
  assert.deepEqual(await f.fence.retainStoppedJobs(fence.installation,fence.instance,f.manifest.generation,[]),[f.key.jobId,f.lost].sort());
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.recovery_reserved_jobs")).rows[0].n,0);
  await f.pool.query("DROP TRIGGER owned_activation_failure ON birbcrew_ts.coding_jobs");
  await f.recovery.resume(f.hooks,f.manifest,f.inspect);assert.equal((await f.job()).desired,"stopped");
});

test("a changed observation during resolution invalidates an earlier decision",async t=>{
  const f=await fixture(t);
  await f.recovery.resolveRestoredGitHub(f.request,f.inspect);
  f.observed.branches[0].object.sha="b".repeat(40);
  await assert.rejects(f.recovery.resolveRestoredGitHub(f.request,f.inspect),/remote resolution/);
  f.observed.branches[0].object.sha="a".repeat(40);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest,f.inspect),/remote resolution/);
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"restored");
});

test("a retained stop settles a captured proposal that had no operation",async t=>{
  const f=await fixture(t,{withProposal:true,withStop:true});
  await f.recovery.resolveRestoredGitHub(f.request,f.inspect);
  await f.recovery.resume(f.hooks,f.manifest,f.inspect);
  assert.equal((await f.job()).execution.kind,"stopped");
  const stop=f.stop;
  assert(stop);
  const receipt=await f.store.transaction(db=>f.jobs.receipt(db,f.key.ownerId,f.key.jobId,stop.commandId));
  assert.equal(receipt.outcome.kind,"applied");
  const checkpoint=parseCodingCheckpoint(await f.readCheckpoint()),last=checkpoint.messages.at(-1);
  assert.equal(checkpoint.pending,null);
  assert.equal(last?.role,"toolResult");
  assert.equal(last.toolCallId,"captured-unstarted");
  assert.equal(last.isError,true);
  assert.match(last.content[0].text,/before this request ran/);
  assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE native_call_id='captured-unstarted'")).rowCount,0);
});

test("application SQL cannot append a resolution or reserve identities while held",async t=>{
  const f=await fixture(t),role="resolution_"+randomUUID().replaceAll("-",""),db=await f.pool.connect();
  try{
    await db.query(`CREATE ROLE ${role}`);
    await db.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO ${role}`);
    await db.query(`GRANT SELECT,INSERT ON birbcrew_ts.recovery_github_reviews TO ${role}`);
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON birbcrew_ts.recovery_reserved_jobs TO ${role}`);
    const accepted=await f.recovery.acceptedRestore();assert(accepted);
    await db.query(`SET SESSION AUTHORIZATION ${role}`);
    await assert.rejects(db.query("INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,kind,receipt) VALUES($1,$2,'resolution',$3)",
      [f.manifest.generation,accepted.key,JSON.stringify({...f.request,acceptanceKey:accepted.key,stoppedJobIds:[f.lost]})]),{code:"42501"});
    await assert.rejects(db.query("INSERT INTO birbcrew_ts.recovery_reserved_jobs VALUES($1,$2,$3,$4)",
      [f.lost,f.manifest.generation,"untrusted",f.request.inventoryDigest]),{code:"42501"});
    await assert.rejects(db.query("TRUNCATE birbcrew_ts.recovery_reserved_jobs"),{code:"42501"});
  }finally{
    await db.query("RESET SESSION AUTHORIZATION");
    await db.query(`REVOKE ALL ON birbcrew_ts.recovery_reserved_jobs,birbcrew_ts.recovery_github_reviews FROM ${role}`);
    await db.query(`REVOKE USAGE ON SCHEMA birbcrew_ts FROM ${role}`);await db.query(`DROP ROLE ${role}`);db.release();
  }
});

test("the provisioned reference login can enroll devices and cannot remove the SQL recovery guards",async t=>{
  const f=await controllerFixture(t);
  const role="crew_test_"+randomUUID().replaceAll("-",""),password=randomUUID().replaceAll("-","");
  const parent=role+"_parent";
  const url=new URL(String(f.pool.options.connectionString));
  url.username=role;url.password=password;
  await f.pool.query(`CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'; CREATE ROLE ${parent} BYPASSRLS`);
  const app=new Pool({connectionString:url.toString()});
  const prior=process.env.BIRBCREW_PROVISIONED_DATABASE;
  try{
    const {rows:[database]}=await f.pool.query<{name:string}>("SELECT quote_ident(current_database()) AS name");
    await f.pool.query(`REVOKE CONNECT ON DATABASE ${database.name} FROM PUBLIC`);
    await f.pool.query(`GRANT CREATE ON SCHEMA birbcrew_ts TO ${role}`);
    await assert.rejects(provisionApplicationDatabase(f.pool,role),/operator-owned database/);
    await f.pool.query(`REVOKE CREATE ON SCHEMA birbcrew_ts FROM ${role}`);
    await f.pool.query(`GRANT ${parent} TO ${role}`);
    await assert.rejects(provisionApplicationDatabase(f.pool,role),/operator-owned database/);
    await f.pool.query(`REVOKE ${parent} FROM ${role}`);
    await provisionApplicationDatabase(f.pool,role);
    process.env.BIRBCREW_PROVISIONED_DATABASE="1";
    const store=new MemberStore(app), auth=new DeviceAuth(store);
    await store.migrate();
    await store.transaction(db=>auth.invitation(db,"operator-owned-test"));
    await f.pool.query(`GRANT ${parent} TO ${role}`);
    await assert.rejects(store.migrate(),/requires operator provisioning/);
    await f.pool.query(`REVOKE ${parent} FROM ${role}`);
    await f.pool.query(`ALTER ROLE ${parent} NOBYPASSRLS; GRANT CREATE ON SCHEMA birbcrew_ts TO ${parent};
      GRANT ${parent} TO ${role}`);
    await assert.rejects(store.migrate(),/requires operator provisioning/);
    await f.pool.query(`REVOKE ${parent} FROM ${role}`);
    await f.pool.query(`GRANT pg_write_all_data TO ${role}`);
    await assert.rejects(store.migrate(),/requires operator provisioning/);
    await f.pool.query(`REVOKE pg_write_all_data FROM ${role}`);
    await f.pool.query("GRANT UPDATE(phase) ON birbcrew_ts.installation_maintenance TO PUBLIC");
    await assert.rejects(store.migrate(),/requires operator provisioning/);
    await f.pool.query("REVOKE UPDATE(phase) ON birbcrew_ts.installation_maintenance FROM PUBLIC");
    await store.transaction(db=>db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton FOR SHARE"));
    for(const statement of [
      "ALTER TABLE birbcrew_ts.recovery_github_reviews DISABLE TRIGGER recovery_write_barrier",
      "ALTER TABLE birbcrew_ts.recovery_reserved_jobs DISABLE TRIGGER recovery_reserved_jobs_protection",
      "ALTER TABLE birbcrew_ts.coding_jobs DISABLE TRIGGER recovery_reserved_job",
      "UPDATE birbcrew_ts.recovery_control SET phase='active'",
      "UPDATE birbcrew_ts.installation_maintenance SET phase='open'",
      "DELETE FROM birbcrew_ts.installation_maintenance_identities",
    ])await assert.rejects(app.query(statement),{code:"42501"});
  }finally{
    if(prior===undefined)delete process.env.BIRBCREW_PROVISIONED_DATABASE;else process.env.BIRBCREW_PROVISIONED_DATABASE=prior;
    await app.end();
    await f.pool.query(`DROP OWNED BY ${role},${parent}; DROP ROLE ${role},${parent}`);
  }
});

test("repository inventory cannot stop an unbound job or reserve a fork's claimed job ID",async t=>{
  const f=await fixture(t,{forged:true});
  const receipt=await f.recovery.resolveRestoredGitHub(f.request,f.inspect);
  assert.deepEqual(receipt.stoppedJobIds,[f.key.jobId,f.lost].sort());
  await f.recovery.resume(f.hooks,f.manifest,f.inspect);
  assert.equal((await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.untouched))).desired,"running");
  assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.recovery_reserved_jobs WHERE job_id=ANY($1::uuid[])",
    [[f.forgedLost,f.untouched]])).rowCount,0);
});

test("multiple large valid resolutions retain history without blocking the latest review",async t=>{
  const f=await fixture(t,{withoutInventory:true});
  // The same authenticated plan can outlive several matching decisions as
  // current remote observations change while the target is held.
  const expected=f.request.plan[0],job=expected.jobs[0];
  const operationId=randomUUID(),contentDigest="a".repeat(64);
  const replies=Array.from({length:4700},(_,index)=>({id:index+1,operationId,contentDigest}));
  const pulls=Array.from({length:7},(_,index)=>({id:index+1,number:index+1,operationId,contentDigest,replies}));
  const plan=[{...expected,jobs:[{...job,pulls}]}];
  const acceptance=await f.recovery.acceptedRestore();assert(acceptance);
  assert.ok(Buffer.byteLength(JSON.stringify(plan))>4*1024**2);
  for(const sha of ["a","b","c"]){
    f.observed.branches[0].object.sha=sha.repeat(40);
    const latest=await f.recovery.inventoryRestoredGitHub(plan,f.inspect);
    await f.recovery.resolveRestoredGitHub({...f.request,inventoryDigest:latest.inventoryDigest,plan},f.inspect);
  }
  const {rows:[row]}=await f.pool.query(`SELECT count(*)::int AS count FROM birbcrew_ts.recovery_github_reviews
    WHERE acceptance_key=$1 AND kind='resolution'`,[acceptance.key]);
  assert.equal(row.count,3);
  await f.recovery.resume(f.hooks,f.manifest,f.inspect);
  assert.equal((await f.job()).execution.kind,"stopped");
});

test("a matched inventory still installs retained IDs from the independent fence",async t=>{
  const f=await fixture(t,{withoutInventory:true});
  const owned=await f.fence.observeOwnership(f.manifest.installation);
  await f.fence.retainStoppedJobs(owned.installation,owned.instance,f.manifest.generation,[f.lost,f.key.jobId]);
  f.observed.branches=[];
  assert.equal((await f.recovery.inventoryRestoredGitHub(f.request.plan,f.inspect)).status,"recorded");
  await f.recovery.resume(f.hooks,f.manifest,f.inspect);
  assert.equal((await f.job()).execution.kind,"stopped");
  const {rows}=await f.pool.query<{job_id:string}>("SELECT job_id FROM birbcrew_ts.recovery_reserved_jobs ORDER BY job_id");
  assert.deepEqual(rows.map(row=>row.job_id),[f.key.jobId,f.lost].sort());
});
