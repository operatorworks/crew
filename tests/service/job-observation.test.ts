import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JobStore } from "../../src/service/job-store.ts";
import { JobObservation } from "../../src/service/job-observation.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";
import { cleanupFixture } from "./job-recovery-cleanup-fixtures.ts";

async function fixture(t:Parameters<typeof nativeDatabase>[0]) {
  const f=await nativeDatabase(t),actor=await enrolled(f.auth),jobs=new JobStore(),observation=new JobObservation();
  const member=await f.store.spawn({ownerId:actor.ownerId,requestId:randomUUID(),engine:"pi",profile:"fixture.v1"});
  const jobId=randomUUID();await f.auth.within(actor.header,(db,device)=>jobs.create(db,device,member.memberId,{jobId,commandId:randomUUID(),title:"History window",text:"First owner message"}));
  const key={ownerId:actor.ownerId,jobId};
  return {...f,actor,jobs,observation,key,snapshot:()=>f.auth.withinSnapshot(actor.header,db=>observation.snapshot(db,key))};
}

test("a bounded canonical window preserves the whole paged ledger beyond 300 messages",async t=>{
  const f=await fixture(t);
  // Storage projection qualification. Actual 300-turn Pi/episode execution is
  // qualified separately; these controlled ledger messages launch no model.
  await f.store.transaction(async db=>{
    for(let i=0;i<305;i++)await f.jobs.append(db,f.key.ownerId,f.key.jobId,i%2 ? "owner" : "model",
      {kind:"message",messageId:`recorded-${i}`,commandId:null,text:`Exact e\u0301 🪶 message ${i}`});
  });
  const before=await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId)),snapshot=await f.snapshot();
  assert.equal(snapshot.cursor,before.latestEventSequence);assert.deepEqual(snapshot.job,before);
  assert.equal(snapshot.messages.length,100);assert.equal(snapshot.omittedMessages,206);
  assert.equal(snapshot.messages[0].messageId,"recorded-205");assert.equal(snapshot.messages.at(-1)?.messageId,"recorded-304");
  assert.ok(snapshot.messages.every(message=>message.phase==="committed" && !message.truncated));
  assert.equal(snapshot.messages[0].role,"owner");assert.equal(snapshot.messages[1].role,"model");
  const events=[];let after=0;
  for(;;) {
    const page=await f.auth.within(f.actor.header,db=>f.jobs.history(db,f.key.ownerId,f.key.jobId,{after,limit:100}));
    assert.ok(page.events.length<=100);events.push(...page.events);
    if(page.next===null)break;after=page.next;
  }
  assert.equal(events.length,306);assert.deepEqual(events.map(event=>event.sequence),Array.from({length:306},(_,i)=>i+1));
  assert.equal(events[0].payload.kind,"message");assert.deepEqual(await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId)),before);
  await assert.rejects(f.store.transaction(db=>f.observation.snapshot(db,f.key)),{code:"consistent_snapshot_required"});
  await assert.rejects(f.store.transaction(db=>f.jobs.append(db,f.key.ownerId,f.key.jobId,"model",{kind:"message",messageId:"recorded-304",commandId:null,text:"Rewrite"})),{code:"23505"});
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_events SET event=jsonb_set(event,'{payload,text}','\"Rewrite\"') WHERE job_id=$1 AND sequence=1",[f.key.jobId]),{code:"23514"});
  await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.job_events WHERE job_id=$1 AND sequence=1",[f.key.jobId]),{code:"23514"});
});

test("encoded control characters and Unicode fit the public window without changing retained messages",async t=>{
  const f=await fixture(t),text="e\u0301 🪶\u0001".repeat(4000);
  await f.store.transaction(async db=>{
    for(let i=0;i<100;i++)await f.jobs.append(db,f.key.ownerId,f.key.jobId,"model",{kind:"message",messageId:`large-${i}`,commandId:null,text});
  });
  const snapshot=await f.snapshot();assert.ok(snapshot.messages.length>0 && snapshot.messages.length<100);
  assert.equal(snapshot.messages.at(-1)?.messageId,"large-99");assert.equal(snapshot.omittedMessages,101-snapshot.messages.length);
  assert.ok(Buffer.byteLength(JSON.stringify([snapshot.messages,snapshot.activeTools,snapshot.cards]))<=1_048_576);
  assert.ok(snapshot.messages.every(message=>message.text===text && !message.truncated));
  const first=await f.auth.within(f.actor.header,db=>f.jobs.history(db,f.key.ownerId,f.key.jobId,{after:1,limit:1}));
  assert.ok(first.events[0].payload.kind==="message");assert.equal(first.events[0].payload.text,text);
});

test("snapshot watermark and projection stay in one authenticated repeatable-read view across a later commit",async t=>{
  const f=await fixture(t);
  await f.auth.withinSnapshot(f.actor.header,async db=>{
    const before=await f.observation.snapshot(db,f.key);
    await f.store.transaction(writer=>f.jobs.append(writer,f.key.ownerId,f.key.jobId,"model",{kind:"message",messageId:"committed-later",commandId:null,text:"Later commit"}));
    const sameView=await f.observation.snapshot(db,f.key);
    assert.equal(sameView.cursor,before.cursor);assert.deepEqual(sameView.messages,before.messages);assert.equal(sameView.omittedMessages,before.omittedMessages);
  });
  assert.equal((await f.snapshot()).messages.at(-1)?.messageId,"committed-later");
  const foreign=await enrolled(f.auth);
  await assert.rejects(f.auth.withinSnapshot(foreign.header,db=>f.observation.snapshot(db,{...f.key,ownerId:foreign.ownerId})),{status:404,code:"not_found"});
  await f.auth.within(f.actor.header,db=>f.auth.revoke(db,f.actor.ownerId,f.actor.deviceId));
  await assert.rejects(f.snapshot(),{status:401,code:"authentication_required"});
});

test("recovery observation includes the real open tool/card and exposes only public artifact projections",async t=>{
  const f=await cleanupFixture(t),observation=new JobObservation();
  const snapshot=await f.auth.withinSnapshot(f.actor.header,db=>observation.snapshot(db,f.key));
  assert.equal(snapshot.activeTools.length,1);assert.equal(snapshot.activeTools[0].operationId,f.operationId);assert.equal(snapshot.activeTools[0].phase,"recovery_required");
  assert.equal(snapshot.cards.length,1);assert.equal(snapshot.cards[0].cardId,f.card.cardId);assert.equal(f.requests(),0);
  await f.release([f.attempt]);assert.ok(f.attempt.phase.kind==="uncertain" && f.attempt.phase.termination);
  const termination=f.attempt.phase.termination;
  const scope=await f.store.transaction(db=>new JobRecoveryScopes().record(db,{...f.key,installationId:f.config.installationId,observation:{
    jobId:f.key.jobId,generation:f.scope.generation,operationId:f.operationId,attemptId:f.operation.attemptId,inputDigest:f.operation.inputDigest,
    installationId:f.config.installationId,policyDigest:"c".repeat(64),workspaceDigest:"d".repeat(64),terminationDigest:canonicalDigest(termination)}}));
  const artifact=await f.auth.within(f.actor.header,db=>observation.artifact(db,{...f.key,artifactId:scope.artifactId}));
  assert.equal(artifact.kind,"recovery_scope");assert.deepEqual(artifact,scope.artifact);assert.equal(JSON.stringify(artifact).includes(f.config.installationId),false);
  const certificate=(await f.pool.query("SELECT record FROM birbcrew_ts.job_recovery_cleanups WHERE job_id=$1",[f.key.jobId])).rows[0].record;
  await assert.rejects(f.auth.within(f.actor.header,db=>observation.artifact(db,{...f.key,artifactId:certificate.attemptsArtifactId})),{status:404,code:"not_found"});
  const foreign=await enrolled(f.auth);
  await assert.rejects(f.auth.within(foreign.header,db=>observation.artifact(db,{...f.key,ownerId:foreign.ownerId,artifactId:scope.artifactId})),{status:404,code:"not_found"});
  assert.equal(f.requests(),0);
});
