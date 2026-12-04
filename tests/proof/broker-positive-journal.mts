import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Pool } from "pg";
import type { MemberStore } from "../../src/service/store.ts";
import type { DeviceAuth } from "../../src/service/device-auth.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { brokerAttempt, brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { operationEffectDispatch, operationEffectCompletion, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";

const rpc=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("prepare"),preparation:brokerWorkspacePreparation}),
  z.strictObject({action:z.literal("complete"),attempt:brokerAttempt}),
  z.strictObject({action:z.literal("acknowledge"),attempt:brokerAttempt}),
]);

/** Fixture-only coordinator: the normal journal runs on this host while the
 * actual Root service uses its independent SQL connection inside the owned VM.
 * The Native proposal is controlled data; no model provider is contacted. */
export async function positiveBrokerJournal(input:{store:MemberStore;pool:Pool;auth:DeviceAuth;authorization:string;ownerId:string;memberId:string;installationId:string}) {
  const jobs=new JobStore(),commands=new JobCommands(),executions=new JobExecutions(),journal=new JobOperations();
  const key={ownerId:input.ownerId,jobId:randomUUID()},commandId=randomUUID();
  await input.auth.within(input.authorization,(db,actor)=>jobs.create(db,actor,input.memberId,{jobId:key.jobId,commandId,title:"Actual SQL-authorized broker read",text:"Read fixture/repository#1"}));
  const acquired=await input.store.transaction(db=>executions.acquire(db,key));assert.equal(acquired.kind,"acquired");if(acquired.kind!=="acquired")throw new Error("No fixture execution");
  const execution=acquired.execution,model={api:"fixture",provider:"fixture",id:"fixture"},nativeCallId="owned-actual-broker-read";
  const request={kind:"read_github_issue",repository:{host:"github.com",owner:"fixture",name:"repository"},number:1};
  await input.store.transaction(async db=>{
    await commands.initialize(db,key,model);await commands.applyMessage(db,{...key,commandId});
    const job=await jobs.get(db,key.ownerId,key.jobId),{rows:[row]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1",[job.activeEpisode]);
    const checkpoint=parseCodingCheckpoint(codingJson.read(row.checkpoint));
    const proposal={...fauxAssistantMessage([fauxToolCall("read_github_issue",{repository:request.repository,number:1},{id:nativeCallId})],{stopReason:"toolUse"}),api:model.api,provider:model.provider,model:model.id,thinkingLevel:"off"};
    const next=parseCodingCheckpoint({...checkpoint,pending:{proposal,slots:[{kind:"proposed",nativeCallId,toolName:"read_github_issue"}]}});
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1",[job.activeEpisode,codingJson.stringify(next)]);
  });
  const token=randomUUID(),counts={prepare:0,complete:0,acknowledge:0},failures:unknown[]=[];
  let operationId:string|undefined;
  const server=createServer((incoming,reply)=>{void(async()=>{
    assert.equal(incoming.method,"POST");assert.equal(incoming.url,"/journal");assert.equal(incoming.headers.authorization,`Bearer ${token}`);
    const chunks:Buffer[]=[];let bytes=0;
    for await(const chunk of incoming){assert.ok(Buffer.isBuffer(chunk));bytes+=chunk.length;assert.ok(bytes<=8*1024**2);chunks.push(chunk);}
    const value=rpc.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));counts[value.action]++;
    const result=await input.store.transaction(async db=>{
      if(value.action==="prepare") {
        await executions.recordBrokerWorkspace(db,{...key,generation:execution.generation,workerId:execution.workerId,installationId:input.installationId,preparation:value.preparation});
        const job=await jobs.get(db,key.ownerId,key.jobId),operation=await journal.reserve(db,{...key,generation:execution.generation,episodeId:job.activeEpisode,nativeCallId,kind:request.kind,input:request,firstStart:"sql_nonce_v1"});
        operationId ??= operation.operationId;assert.equal(operationId,operation.operationId);
        const claim=await journal.claimStart(db,{...key,generation:execution.generation,operationId:operation.operationId,attemptId:operation.attemptId,firstStart:"sql_nonce_v1"});
        const dispatch=operationEffectDispatch(claim.operation);assert.equal(dispatch.backend,"broker");return dispatch.input;
      }
      assert.ok(operationId);assert.equal(value.attempt.operationId,operationId);assert.equal(value.attempt.jobId,key.jobId);assert.equal(value.attempt.ownerId,key.ownerId);
      const operation=await journal.get(db,{ownerId:key.ownerId,operationId});
      if(value.action==="complete") {
        const completion=operationEffectCompletion(operation,{backend:"broker",attempt:value.attempt});assert.ok(completion && "version" in completion);
        const completed=await journal.completeEvidence(db,completion);assert.equal(completed.state.kind,"completed");
        await deliverCodingResult(db,{...key,generation:execution.generation,operationId,attemptId:operation.attemptId});
        return {committed:true,resultDigest:canonicalDigest(completion.result)};
      }
      const retirement=operationEffectRetirement(operation,{backend:"broker",attempt:value.attempt});
      await journal.acknowledgeEffectResult(db,{ownerId:key.ownerId,observation:retirement});return {acknowledged:true};
    });
    reply.writeHead(200,{"Content-Type":"application/json"});reply.end(JSON.stringify(result));
  })().catch(error=>{failures.push(error);process.stderr.write(JSON.stringify({event:"owned_broker_journal_refused",error:error instanceof Error?error.message:"unknown"})+"\n");if(!reply.headersSent)reply.writeHead(500);reply.end();});});
  server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();assert.ok(address && typeof address!=="string");
  return {configuration:{jobId:key.jobId,generation:execution.generation,adoptionId:execution.adoptionId,endpoint:"http://proof-journal.internal:8743/journal",token},mapping:{"proof-journal.internal:8743":`127.0.0.1:${address.port}`},
    async verify(expectedBody:string){
      assert.deepEqual(failures,[]);assert.deepEqual(counts,{prepare:2,complete:2,acknowledge:2});assert.ok(operationId);
      const operation=await input.store.transaction(db=>journal.get(db,{ownerId:key.ownerId,operationId}));
      assert.equal(operation.state.kind,"completed");assert.equal(operation.delivered,true);
      if(operation.state.kind!=="completed" || !("version" in operation.state) || operation.state.evidence.backend!=="broker" || operation.state.evidence.worker?.facts.kind!=="read_issue")throw new Error("Missing exact committed broker facts");
      assert.equal(operation.state.evidence.worker.facts.issue.body,expectedBody);assert.equal(operation.state.result.isError,false);
      const row=(await input.pool.query("SELECT count(*)::int AS operations,count(physical_start_nonce)::int AS starts,count(effect_result_receipt)::int AS acknowledgments FROM birbcrew_ts.job_operations WHERE job_id=$1",[key.jobId])).rows[0];
      assert.deepEqual(row,{operations:1,starts:1,acknowledgments:1});
      assert.equal((await input.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_native_results WHERE job_id=$1",[key.jobId])).rows[0].n,1);
      return {actualSqlAuthorizedBrokerCompletion:true,committedPhysicalClaims:1,fullFactsCommittedBeforeAck:true,nativeResultDeliveredOnce:true,controlledNativeProposal:true};
    },async close(){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}};
}
