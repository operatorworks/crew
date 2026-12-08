import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod,lstat,mkdir,open,readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { modelFixture } from "./job-model-fixtures.ts";
import { advanceNativeFixture,type NativeFixtureScope } from "./job-native-proposal-fixture.ts";
import { canonical,canonicalDigest } from "../../src/service/canonical-json.ts";
import { candidateManifest,candidateReceiptFromManifest } from "../../src/service/job-candidate-contract.ts";
import { readCandidateBlob } from "../../src/service/job-candidate-storage.ts";
import { materializeCandidate,verifyMaterializedCandidate } from "../../src/service/job-candidate-materialization.ts";
import { physicalStartTarget,physicalStartRequest,physicalStartDecision } from "../../src/service/job-physical-start-contract.ts";
import { runtimeQualificationDispatch } from "../../src/service/job-qualification-contract.ts";
import { qualificationRunReport,qualificationNativeResult } from "../../src/service/job-qualification-report.ts";
import { encodeQualificationCommand } from "../../src/service/job-qualification-result-contract.ts";
import { runtimeQualificationRunAttempt } from "../../src/service/job-runtime-qualification-contract.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { prepareCommitSource } from "../../src/service/job-commit-source.ts";

/** Actual Native request, retained candidate bytes, read-only materialization,
 * check process and SQL receipts. Image/mount/termination facts are controlled. */
export async function qualifyWatchedCandidate(input:{f:Awaited<ReturnType<typeof modelFixture>>;scope:NativeFixtureScope;root:string;command:string;
  claim(value:z.infer<typeof physicalStartRequest>):Promise<z.infer<typeof physicalStartDecision>>}){
  const {f,scope}=input,key={ownerId:scope.ownerId,jobId:scope.jobId};
  const {next,episodeId}=await advanceNativeFixture({f,scope});
  assert.equal(next.kind,"proposed");if(next.kind!=="proposed")assert.fail();
  assert.equal(next.proposals.length,1);
  const proposal=next.proposals[0];assert.equal(proposal.request.kind,"qualify_candidate");if(proposal.request.kind!=="qualify_candidate")assert.fail();
  assert.equal(proposal.request.check.kind,"run");
  let retained:z.infer<typeof runtimeQualificationRunAttempt>|undefined,failure:unknown,dispatches=0;
  const unexpected=async():Promise<never>=>{throw new Error("Unexpected source or remote read in watched candidate qualification");};
  const relay=new JobToolRelay({ history: currentHistoryFixture,store:f.store,runtime:{async progress(){return {kind:"unavailable"};}},effects:{
    readRetire:unexpected,readCandidateSource:unexpected,readPublicationSource:unexpected,
    async dispatch(value){
      try{
        const dispatch=z.strictObject({backend:z.literal("runtime"),input:runtimeQualificationDispatch}).parse(value).input;
        const check=dispatch.request.check;assert.equal(check.kind,"run");if(check.kind!=="run")assert.fail();
        assert.equal(check.command,input.command);assert.equal(check.cwd,".");dispatches++;
        const target=physicalStartTarget.extend({backend:z.literal("runtime")}).strip().parse(dispatch),identity=dispatch.prepared.source.read.expectedIdentity;
        const start=await input.claim({...target,installationId:identity.installationId,instanceId:identity.instanceId,nonce:randomBytes(32).toString("hex")});
        assert.equal(start.kind,"claimed");
        const candidate=dispatch.prepared.source.read.candidate;
        const manifest=candidateManifest.parse(JSON.parse(await readFile(join(input.root,"candidates",candidate.candidateId+".json"),"utf8")));
        assert.equal(canonicalDigest(candidateReceiptFromManifest(manifest)),canonicalDigest(candidate));
        const source={manifest,async *blobs(){for(const entry of manifest.entries){
          const file=await open(join(input.root,"candidates/objects",entry.digest),"r");
          try{yield* readCandidateBlob({file,uid:process.getuid?.()??-1,device:(await file.stat({bigint:true})).dev.toString(),bytes:entry.bytes,digest:entry.digest,format:manifest.request.format});}
          finally{await file.close();}
        }}};
        const directory=join(input.root,"watched-check-"+dispatch.operationId);await mkdir(directory,{mode:0o700});
        const configuration={directory,device:(await lstat(directory,{bigint:true})).dev.toString()},signal=AbortSignal.timeout(10000);
        const materialized=await materializeCandidate({receipt:candidate,configuration,signal,source});
        const {stdout,stderr}=await promisify(execFile)("/bin/sh",["-c",check.command],{
          cwd:directory,env:{PATH:"/usr/bin:/bin",LANG:"C"},encoding:"utf8",timeout:Math.min(check.timeoutMs,5000),maxBuffer:16384,
        });
        await verifyMaterializedCandidate({receipt:materialized,configuration,signal,manifest});
        const output=(text:string)=>({text,totalBytes:Buffer.byteLength(text),truncated:false}),finishedAt=new Date().toISOString();
        const report=qualificationRunReport.parse({version:2,kind:"run",reportId:dispatch.prepared.reportId,target,candidate,
          checkName:check.name,checkDigest:canonicalDigest(check),policyDigest:"8".repeat(64),finishedAt,imageId:"sha256:"+"7".repeat(64),
          source:materialized,sourceMountDigest:"6".repeat(64),postcondition:{kind:"unchanged",metadataDigest:materialized.metadataDigest},
          execution:{kind:"completed",exit:{containerId:"5".repeat(64),finishedAt,exitCode:0,noDescendants:true,evidenceDigest:"4".repeat(64)},
            command:encodeQualificationCommand({kind:"command",purpose:"test",exitCode:0,signal:null,timedOut:false,stdout:output(stdout),stderr:output(stderr)})}});
        const file=await open(join(input.root,"watched-report-"+report.reportId+".json"),"wx",0o600);
        try{await file.writeFile(canonical(report));await file.chmod(0o400);await file.sync();}finally{await file.close();}
        await chmod(directory,0o700);
        for(const entry of manifest.entries){const parts=entry.path.split("/");for(let depth=1;depth<parts.length;depth++)await chmod(join(directory,...parts.slice(0,depth)),0o700);}
        retained=runtimeQualificationRunAttempt.parse({...dispatch,version:4,toolKind:"qualify_candidate",nonce:start.receipt.nonce,
          containerName:`crew-attempt-${dispatch.attemptId}`,phase:{kind:"completed",start:start.receipt,report,result:qualificationNativeResult(report)}});
        return {backend:"runtime",attempt:retained};
      }catch(error){failure=error;throw error;}
    },
    async status(){assert.ok(retained);return {backend:"runtime",attempt:retained};},
    async acknowledge(value){
      assert.ok(retained);const resultDigest=z.object({input:z.object({resultDigest:z.string()})}).parse(value).input.resultDigest;
      if(retained.phase.kind==="completed"){
        assert.equal(canonicalDigest(retained.phase.result),resultDigest);const {result:_result,...phase}=retained.phase;
        retained=runtimeQualificationRunAttempt.parse({...retained,phase:{...phase,kind:"retired",resultDigest}});
      }else{assert.equal(retained.phase.kind,"retired");if(retained.phase.kind!=="retired")assert.fail();assert.equal(retained.phase.resultDigest,resultDigest);}
      return {backend:"runtime",attempt:retained};
    },
  }});
  const call={...key,generation:scope.generation,episodeId,nativeCallId:proposal.nativeCallId,request:proposal.request};
  const saved=await relay.advance(call);if(failure)throw failure;
  assert.equal(saved.state.kind,"completed");if(saved.state.kind!=="completed")assert.fail();assert.equal(saved.state.result.isError,false);
  await f.store.transaction(db=>deliverCodingResult(db,{...key,generation:scope.generation,operationId:saved.operationId,attemptId:saved.attemptId}));
  await relay.releaseResult({...key,generation:scope.generation,operationId:saved.operationId});
  assert.equal((await relay.advance(call)).operationId,saved.operationId);assert.equal(dispatches,1);
  assert.equal(saved.prepared?.kind,"qualify_candidate");if(saved.prepared?.kind!=="qualify_candidate")assert.fail();
  const candidateId=proposal.request.candidateId,reportId=saved.prepared.reportId;
  return f.store.transaction(db=>prepareCommitSource(db,{...key,generation:scope.generation,candidateId,reportIds:[reportId]}));
}
