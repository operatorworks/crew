import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID,createHash } from "node:crypto";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { watchFixture } from "./job-watch-fixture.ts";
import { resolutionSourceFromManifests } from "../../src/service/job-watch-resolution-sources.ts";
import { watchResolutionArguments } from "../../src/service/job-watch-resolution-contract.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob } from "../../src/service/job-git-objects.ts";
import { gitSourceTree } from "../../src/service/job-git-source-tree.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

test("repair path evidence includes additions, deletions and mode changes while excluding unchanged files",()=>{
  function manifest(files:Array<{path:string;text:string;mode:"100644"|"100755"}>){
    const tree=prepareCandidateTree({format:"sha1",entries:files.map(file=>{
      const bytes=Buffer.from(file.text);
      return {kind:"file",path:file.path,mode:file.mode,bytes:bytes.length,digest:createHash("sha256").update(bytes).digest("hex"),gitBlob:encodeGitBlob({format:"sha1",bytes}).id};
    })});
    return gitSourceTree.parse({version:1,commit:{format:"sha1",hex:"a".repeat(40)},gitTree:tree.gitTree,treeDigest:tree.treeDigest,entries:tree.entries,bytes:tree.entries.reduce((sum,entry)=>sum+entry.bytes,0)});
  }
  const file=(path:string,text:string,mode:"100644"|"100755"="100644")=>({path,text,mode});
  const baseManifest=manifest([file("unchanged","same"),file("edit","old"),file("deleted","old"),file("executable","same")]);
  const targetManifest=manifest([file("unchanged","same"),file("edit","new"),file("added","new"),file("executable","same","100755")]);
  const source=resolutionSourceFromManifests({baseManifest,targetManifest});
  assert.deepEqual(source.changedPaths,["added","deleted","edit","executable"]);
  assert.equal(source.baseManifestDigest,canonicalDigest(baseManifest));assert.equal(source.targetManifestDigest,canonicalDigest(targetManifest));
  assert.deepEqual(resolutionSourceFromManifests({baseManifest,targetManifest:baseManifest}).changedPaths,[]);
  const finding={keyDigest:"a".repeat(64),explanation:"An explicit explanation",paths:["edit"]};
  for(const findings of [[finding,finding],[{...finding,paths:["../escape"]}],[{...finding,paths:["edit","edit"]}]])
    assert.equal(watchResolutionArguments.safeParse({publication:{kind:"commit",commitId:randomUUID(),findings}}).success,false);
});

test("an immutable owner admission boundary holds repairs after newer instructions leave the queue",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const read=await f.record();
  const admitted=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));assert.equal(admitted.kind,"cycle");if(admitted.kind!=="cycle")assert.fail();
  const cycleId=admitted.cycle.cycleId;
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...f.key,cycleId,reservationId:randomUUID(),kind:"model",amount:1})),{kind:"reserved"});
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET owner_admission_through=owner_admission_through+1 WHERE cycle_id=$1",[cycleId]),/immutable repair owner boundary/);
  const commandId=randomUUID();
  await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,f.key.jobId,{commandId,action:{kind:"message",text:"Prioritize this new owner instruction."}}));
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...f.key,cycleId,reservationId:randomUUID(),kind:"model",amount:1})),{kind:"held"});
  assert.equal((await f.store.transaction(db=>f.commands.applyMessage(db,{ownerId:f.key.ownerId,jobId:f.key.jobId,commandId}))).outcome.kind,"applied");
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...f.key,cycleId,reservationId:randomUUID(),kind:"model",amount:1})),{kind:"held"});
  assert.deepEqual(await f.store.transaction(db=>f.watch.settleCycle(db,{ownerId:f.key.ownerId,jobId:f.key.jobId})),{kind:"finished",outcome:"cancelled",ownerSteered:true});
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
});

test("repair execution cannot bypass a fresh Root observation with an ordinary claim or a running flag",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const read=await f.record();
  const admitted=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));assert.equal(admitted.kind,"cycle");if(admitted.kind!=="cycle")assert.fail();
  assert.equal((await f.store.transaction(db=>f.watch.beginCycle(db,{ownerId:f.key.ownerId,jobId:f.key.jobId}))).kind,"fresh_read_required");
  const refreshing=await f.store.transaction(db=>f.watch.get(db,f.key));assert.ok(refreshing.activeReadId);
  const refresh=await f.store.transaction(db=>f.watch.read(db,{...f.key,readId:refreshing.activeReadId}));
  assert.equal(refresh.purpose,"repair_dispatch");assert.equal(refresh.state,"reserved");
  assert.equal((await f.store.transaction(db=>f.watch.beginCycle(db,{ownerId:f.key.ownerId,jobId:f.key.jobId}))).kind,"fresh_read_required");
  assert.equal((await f.store.transaction(db=>f.watch.get(db,f.key))).activeReadId,refresh.readId);
  await f.store.transaction(db=>f.watch.recordReadFailure(db,{...f.key,readId:refresh.readId,reason:"rate_limited",retryAfterMs:60000}));
  const backedOff=await f.store.transaction(db=>f.watch.get(db,f.key));
  assert.equal((await f.store.transaction(db=>f.watch.beginCycle(db,{ownerId:f.key.ownerId,jobId:f.key.jobId}))).kind,"fresh_read_required");
  const waiting=await f.store.transaction(db=>f.watch.get(db,f.key));
  assert.equal(waiting.activeReadId,null);assert.equal(waiting.readSequence,backedOff.readSequence);
  await f.store.transaction(async db=>{const job=await f.jobs.get(db,f.key.ownerId,f.key.jobId,true);
    await f.jobs.transition(db,f.key.ownerId,f.key.jobId,{desired:job.desired,execution:job.execution,work:"implementing"});});
  const executions=new JobExecutions(),key={ownerId:f.key.ownerId,jobId:f.key.jobId};
  await assert.rejects(f.store.transaction(db=>executions.acquire(db,key)),/repair execution must retain its watch cycle/);
  await assert.rejects(f.store.transaction(db=>executions.acquireWatch(db,{...key,cycleId:admitted.cycle.cycleId})),/watch cycle cannot acquire an execution/);
  await f.pool.query("UPDATE birbcrew_ts.job_watch_cycles SET state='running' WHERE cycle_id=$1",[admitted.cycle.cycleId]);
  await assert.rejects(f.store.transaction(db=>executions.acquireWatch(db,{...key,cycleId:admitted.cycle.cycleId})),/fresh retired Root observation/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_executions")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n,0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
});

test("render and payload reservations share one bounded model allowance and oversized inputs refuse normally",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const read=await f.record();
  const result=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));assert.equal(result.kind,"cycle");if(result.kind!=="cycle")assert.fail();
  const cycleId=result.cycle.cycleId,reservationId=randomUUID(),base={...f.key,cycleId,reservationId};
  assert.equal((await f.store.transaction(db=>f.watch.reserveBudget(db,{...base,kind:"model",amount:60000}))).kind,"reserved");
  const delta={...base,kind:"model_payload",amount:4000};
  assert.equal((await f.store.transaction(db=>f.watch.reserveBudget(db,delta))).kind,"reserved");
  assert.equal((await f.store.transaction(db=>f.watch.reserveBudget(db,delta))).kind,"reserved");
  assert.equal((await f.store.transaction(db=>f.watch.cycle(db,{...f.key,cycleId}))).reservedTokens,64000);
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...base,reservationId:randomUUID(),kind:"model_payload",amount:1})),{kind:"exhausted",reason:"token_limit"});
  assert.deepEqual(await f.store.transaction(db=>f.watch.reserveBudget(db,{...base,reservationId:randomUUID(),kind:"model",amount:1000000})),{kind:"exhausted",reason:"token_limit"});
});

test("a repair yielded to Pause retains a retry cause that Resume can reconsider",async t=>{
  const f=await watchFixture(t);await f.record();await f.due();const read=await f.record();
  const result=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:read.readId}));assert.equal(result.kind,"cycle");if(result.kind!=="cycle")assert.fail();
  await f.control("pause");await f.store.transaction(db=>f.watch.finish(db,{...f.key,cycleId:result.cycle.cycleId,completion:{outcome:"cancelled"}}));
  assert.ok((await f.store.transaction(db=>f.watch.get(db,f.key))).retryDueAt);
  await f.due("retry");const paused=await f.record();assert.equal((await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:paused.readId}))).kind,"held");
  await f.control("resume");const fresh=await f.record();const next=await f.store.transaction(db=>f.watch.admit(db,{...f.key,readId:fresh.readId}));
  assert.equal(next.kind,"cycle");if(next.kind!=="cycle")assert.fail();assert.notEqual(next.cycle.cycleId,result.cycle.cycleId);
});
