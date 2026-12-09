import { publicationToolRequests } from "@birbcrew/client/contract";
import { gitObjectId } from "../../src/service/job-git-objects.ts";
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
import { JobExecutions, type JobExecution } from "../../src/service/job-executions.ts";
import { JobOperations, OperationRefused } from "../../src/service/job-operations.ts";
import { prepareCheckoutSource } from "../../src/service/job-checkout-source.ts";
import { qualifyCheckoutSourceGuards } from "./checkout-source-guards.mts";
import { brokerAttempt, brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { operationEffectDispatch, operationEffectCompletion, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { parseCodingCheckpoint, readyCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { effectsCleanup } from "../../src/service/job-effects-contract.ts";

const rpc=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("acquire")}),
  z.strictObject({action:z.literal("release"),effects:effectsCleanup}),
  z.strictObject({action:z.literal("prepare"),preparation:brokerWorkspacePreparation}),
  z.strictObject({action:z.literal("complete"),attempt:brokerAttempt}),
  z.strictObject({action:z.literal("acknowledge"),attempt:brokerAttempt}),
  z.strictObject({action:z.literal("prepare_publication_read")}),
  z.strictObject({action:z.literal("complete_publication_read"),attempt:brokerAttempt}),
  z.strictObject({action:z.literal("acknowledge_publication_read"),attempt:brokerAttempt}),
  z.strictObject({action:z.literal("checkout_source"),jobId:z.uuid(),fetchOperationId:z.uuid()}),
  z.strictObject({action:z.literal("checkout_guards"),fetchOperationId:z.uuid()}),
]);

/** Fixture-only coordinator: the normal journal runs on this host while the
 * actual Root service uses its independent SQL connection inside the owned VM.
 * The Native proposal is controlled data; no model provider is contacted. */
export async function positiveBrokerJournal(input:{store:MemberStore;pool:Pool;auth:DeviceAuth;authorization:string;ownerId:string;memberId:string;installationId:string;request:z.infer<typeof publicationToolRequests.read_github_issue> | z.infer<typeof publicationToolRequests.fetch_repository>}) {
  const jobs=new JobStore(),commands=new JobCommands(),executions=new JobExecutions(),journal=new JobOperations();
  const key={ownerId:input.ownerId,jobId:randomUUID()},commandId=randomUUID(),request=input.request;
  const ownerText = request.kind === "read_github_issue" ? "Read fixture/repository#1" : "Fetch fixture/repository main";
  await input.auth.within(input.authorization,(db,actor)=>jobs.create(db,actor,input.memberId,{jobId:key.jobId,commandId,title:"Actual SQL-authorized broker operation",text:ownerText}));
  let execution: JobExecution | undefined;
  const model={api:"fixture",provider:"fixture",id:"fixture"},nativeCallId="owned-actual-broker-"+request.kind;
  async function acquire() {
    if (execution) return {generation:execution.generation,adoptionId:execution.adoptionId};
    const saved = await input.store.transaction(async db=>{
    const acquired=await executions.acquire(db,key);assert.equal(acquired.kind,"acquired");if(acquired.kind!=="acquired")throw new Error("No fixture execution");
    await commands.initialize(db,key,model);await commands.applyMessage(db,{...key,commandId});
    const job=await jobs.get(db,key.ownerId,key.jobId),{rows:[row]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1",[job.activeEpisode]);
    const checkpoint=parseCodingCheckpoint(codingJson.read(row.checkpoint));
    const {kind: _kind,...toolInput}=request;
    const proposal={...fauxAssistantMessage([fauxToolCall(request.kind,toolInput,{id:nativeCallId})],{stopReason:"toolUse"}),api:model.api,provider:model.provider,model:model.id,thinkingLevel:"off"};
    const next=parseCodingCheckpoint({...checkpoint,pending:{proposal,slots:[{kind:"proposed",nativeCallId,toolName:request.kind}]}});
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1",[job.activeEpisode,codingJson.stringify(next)]);
    return acquired.execution;
    });
    execution = saved; return {generation:saved.generation,adoptionId:saved.adoptionId};
  }
  const token=randomUUID(),counts={acquire:0,release:0,prepare:0,complete:0,acknowledge:0,checkout_source:0,checkout_guards:0,
    prepare_publication_read:0,complete_publication_read:0,acknowledge_publication_read:0},failures:unknown[]=[];
  let operationId:string|undefined,publicationOperationId:string|undefined;
  const server=createServer((incoming,reply)=>{void(async()=>{
    assert.equal(incoming.method,"POST");assert.equal(incoming.url,"/journal");assert.equal(incoming.headers.authorization,`Bearer ${token}`);
    const chunks:Buffer[]=[];let bytes=0;
    for await(const chunk of incoming){assert.ok(Buffer.isBuffer(chunk));bytes+=chunk.length;assert.ok(bytes<=8*1024**2);chunks.push(chunk);}
    const value=rpc.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));counts[value.action]++;
    if (value.action === "acquire") {
      const result = await acquire(); reply.writeHead(200,{"Content-Type":"application/json"});reply.end(JSON.stringify(result)); return;
    }
    const current = execution; assert.ok(current);
    if (value.action === "release") {
      // Proposals and the unlaunched model worker are controlled fixture
      // lifecycle data. Broker and allocator cleanup comes from actual IPC.
      const termination = {workerId:current.workerId,terminatedAt:new Date().toISOString(),
        evidenceDigest:canonicalDigest({kind:"controlled_native_proposals_without_model_worker",workerId:current.workerId})};
      await input.store.transaction(async db => {
        const scope = {...key,generation:current.generation,workerId:current.workerId,termination};
        await executions.prepareRelease(db,scope);
        await executions.release(db,{...scope,installationId:input.installationId,effects:value.effects});
      });
      reply.writeHead(200,{"Content-Type":"application/json"});reply.end(JSON.stringify({released:true}));return;
    }
    const result=value.action === "checkout_guards" ? await input.auth.within(input.authorization, (db, actor) => qualifyCheckoutSourceGuards(db, actor,
      { jobId: key.jobId, generation: current.generation, fetchOperationId: value.fetchOperationId, request })) : await input.store.transaction(async db=>{
      if (value.action === "checkout_source") {
        try { return { kind: "prepared", source: await prepareCheckoutSource(db, { ownerId: key.ownerId, jobId: value.jobId, generation: current.generation, fetchOperationId: value.fetchOperationId }) }; }
        catch (error) { if (!(error instanceof OperationRefused)) throw error; return { kind: "refused", code: "checkout_source_unproven" }; }
      }
      if(value.action==="prepare") {
        await executions.recordBrokerWorkspace(db,{...key,generation:current.generation,workerId:current.workerId,installationId:input.installationId,preparation:value.preparation});
        const job=await jobs.get(db,key.ownerId,key.jobId),operation=await journal.reserve(db,{...key,generation:current.generation,episodeId:job.activeEpisode,nativeCallId,kind:request.kind,input:request,firstStart:"sql_nonce_v1"});
        operationId ??= operation.operationId;assert.equal(operationId,operation.operationId);
        const claim=await journal.claimStart(db,{...key,generation:current.generation,operationId:operation.operationId,attemptId:operation.attemptId,firstStart:"sql_nonce_v1"});
        const dispatch=operationEffectDispatch(claim.operation);assert.equal(dispatch.backend,"broker");return dispatch.input;
      }
      if (value.action === "prepare_publication_read") {
        assert.equal(request.kind,"fetch_repository"); const job=await jobs.get(db,key.ownerId,key.jobId),callId="owned-actual-publication-read";
        if (!publicationOperationId) {
          const {rows:[row]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1",[job.activeEpisode]);
          const checkpoint=readyCodingCheckpoint(codingJson.read(row.checkpoint));
          const proposal={...fauxAssistantMessage([fauxToolCall("read_publication_state",{},{id:callId})],{stopReason:"toolUse"}),api:model.api,provider:model.provider,model:model.id,thinkingLevel:"off"};
          const next=parseCodingCheckpoint({...checkpoint,pending:{proposal,slots:[{kind:"proposed",nativeCallId:callId,toolName:"read_publication_state"}]}});
          await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1",[job.activeEpisode,codingJson.stringify(next)]);
        }
        const metadataRequest=publicationToolRequests.read_publication_state.parse({kind:"read_publication_state"});
        const operation=await journal.reserve(db,{...key,generation:current.generation,episodeId:job.activeEpisode,nativeCallId:callId,
          kind:metadataRequest.kind,input:metadataRequest,firstStart:"sql_nonce_v1"});
        publicationOperationId ??=operation.operationId;assert.equal(operation.operationId,publicationOperationId);
        const claim=await journal.claimStart(db,{...key,generation:current.generation,operationId:operation.operationId,attemptId:operation.attemptId,firstStart:"sql_nonce_v1"});
        const dispatch=operationEffectDispatch(claim.operation);assert.equal(dispatch.backend,"broker");return dispatch.input;
      }
      const selectedOperationId=value.action === "complete_publication_read" || value.action === "acknowledge_publication_read" ? publicationOperationId : operationId;
      assert.ok(selectedOperationId);assert.equal(value.attempt.operationId,selectedOperationId);assert.equal(value.attempt.jobId,key.jobId);assert.equal(value.attempt.ownerId,key.ownerId);
      const operation=await journal.get(db,{ownerId:key.ownerId,operationId:selectedOperationId});
      if(value.action==="complete" || value.action === "complete_publication_read") {
        const completion=operationEffectCompletion(operation,{backend:"broker",attempt:value.attempt});assert.ok(completion && "version" in completion);
        const completed=await journal.completeEvidence(db,completion);assert.equal(completed.state.kind,"completed");
        await deliverCodingResult(db,{...key,generation:current.generation,operationId:selectedOperationId,attemptId:operation.attemptId});
        return {committed:true,resultDigest:canonicalDigest(completion.result)};
      }
      const retirement=operationEffectRetirement(operation,{backend:"broker",attempt:value.attempt});
      await journal.acknowledgeEffectResult(db,{ownerId:key.ownerId,observation:retirement});return {acknowledged:true};
    });
    reply.writeHead(200,{"Content-Type":"application/json"});reply.end(JSON.stringify(result));
  })().catch(error=>{failures.push(error);process.stderr.write(JSON.stringify({event:"owned_broker_journal_refused",error:error instanceof Error?error.message:"unknown"})+"\n");if(!reply.headersSent)reply.writeHead(500);reply.end();});});
  server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();assert.ok(address && typeof address!=="string");
  const hostname=request.kind === "read_github_issue" ? "proof-journal.internal" : "proof-fetch-journal.internal";
  return {configuration:{jobId:key.jobId,endpoint:`http://${hostname}:8743/journal`,token},mapping:{[hostname+":8743"]:`127.0.0.1:${address.port}`},
    async verify(expected:{kind:"read_issue";body:string}|{kind:"fetch";commit:z.infer<typeof gitObjectId>}){
      const metadata=request.kind === "fetch_repository" ? 1 : 0;
      assert.deepEqual(failures,[]);assert.deepEqual(counts,{acquire:1,release:request.kind === "read_github_issue" ? 1 : 0,prepare:2,complete:2,acknowledge:2,
        checkout_source:metadata ? 6 : 0,checkout_guards:metadata,prepare_publication_read:2*metadata,complete_publication_read:2*metadata,acknowledge_publication_read:2*metadata});assert.ok(operationId);
      const operation=await input.store.transaction(db=>journal.get(db,{ownerId:key.ownerId,operationId}));
      assert.equal(operation.state.kind,"completed");assert.equal(operation.delivered,true);
      if(operation.state.kind!=="completed" || !("version" in operation.state) || operation.state.version!==2 || operation.state.evidence.backend!=="broker" || !operation.state.evidence.worker)throw new Error("Missing exact committed broker facts");
      const facts=operation.state.evidence.worker.facts;
      if(expected.kind==="read_issue") {assert.equal(facts.kind,"read_issue");if(facts.kind!=="read_issue")throw new Error("Wrong read facts");assert.equal(facts.issue.body,expected.body);}
      else {assert.equal(facts.kind,"fetch");if(facts.kind!=="fetch")throw new Error("Wrong fetch facts");assert.deepEqual(facts.commit,expected.commit);assert.ok(facts.sourceTree);assert.equal(facts.sourceTree.sourceId,operationId);assert.deepEqual(facts.jobBranch,{ref:`refs/heads/codex/crew-${key.jobId}`,tip:null});}
      assert.equal(operation.state.result.isError,false);
      const row=(await input.pool.query("SELECT count(*)::int AS operations,count(physical_start_nonce)::int AS starts,count(effect_result_receipt)::int AS acknowledgments FROM birbcrew_ts.job_operations WHERE job_id=$1",[key.jobId])).rows[0];
      assert.deepEqual(row,{operations:1+metadata,starts:1+metadata,acknowledgments:1+metadata});
      assert.equal((await input.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_native_results WHERE job_id=$1",[key.jobId])).rows[0].n,1+metadata);
      if (metadata) {
        assert.ok(publicationOperationId);
        const observed=await input.store.transaction(db=>journal.get(db,{ownerId:key.ownerId,operationId:publicationOperationId}));
        assert.ok(observed.delivered && observed.state.kind === "completed" && "version" in observed.state && observed.state.version === 2 &&
          observed.state.evidence.backend === "broker" && observed.state.evidence.worker?.facts.kind === "read_publication");
        assert.equal(observed.state.result.isError,false);assert.equal(observed.state.evidence.worker.facts.publication.kind,"unpublished");
        assert.equal(observed.state.evidence.worker.facts.observation.head.commit,null);
        assert.equal((await input.pool.query("SELECT birbcrew_ts.job_metadata_acknowledged(operation) AS acknowledged FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",[publicationOperationId])).rows[0].acknowledged,true);
      }
      return {actualSqlAuthorizedBrokerCompletion:true,committedPhysicalClaims:1,fullFactsCommittedBeforeAck:true,nativeResultDeliveredOnce:true,controlledNativeProposal:true,checkoutSourceCases:counts.checkout_source};
    },async close(){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}};
}
