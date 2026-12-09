import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import type { modelFixture } from "./job-model-fixtures.ts";
import { controlledEffects } from "./job-effects-fixture.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { jobExecutionAdoption,type JobExecution } from "../../src/service/job-executions.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { runtimeDispatch,runtimeTarget,runtimeAcknowledgment,type RuntimeWorkspaceAttempt } from "../../src/service/job-runtime-state.ts";

/** Executes only the owned test's fixed command against its real files.
 * Container identity and termination witnesses are controlled SQL inputs. */
export function watchWorkspaceFixture(input:{f:Awaited<ReturnType<typeof modelFixture>>;installationId:string;root:string;command:string;loseReply?:boolean}){
  const attempts=new Map<string,RuntimeWorkspaceAttempt>();
  let dispatches=0,readable=!input.loseReply;
  function saved(value:ReturnType<typeof runtimeTarget.parse>){
    const attempt=attempts.get(value.attemptId);assert.ok(attempt);
    assert.equal(attempt.jobId,value.jobId);assert.equal(attempt.generation,value.generation);assert.equal(attempt.operationId,value.operationId);
    return attempt;
  }
  const runtime={
    async dispatch(value:unknown){
      const {request,...target}=runtimeDispatch.parse(value);
      assert.equal(request.kind,"command");if(request.kind!=="command")assert.fail();
      assert.equal(request.command,input.command);assert.equal(request.cwd,".");
      assert.equal(attempts.has(target.attemptId),false);dispatches++;
      const {stdout,stderr}=await promisify(execFile)("/bin/sh",["-c",request.command],{
        cwd:join(input.root,"workspace"),env:{PATH:"/usr/bin:/bin",LANG:"C"},encoding:"utf8",timeout:Math.min(request.timeoutMs,5000),maxBuffer:16384,
      });
      const output=(text:string)=>({text,totalBytes:Buffer.byteLength(text),truncated:false});
      const result={text:JSON.stringify({kind:"command",purpose:request.purpose,exitCode:0,signal:null,timedOut:false,stdout:output(stdout),stderr:output(stderr)}),isError:false};
      const attempt:RuntimeWorkspaceAttempt={...target,inputDigest:canonicalDigest(request),toolKind:"command",containerName:`crew-attempt-${target.attemptId}`,
        phase:{kind:"completed",result,exit:{containerId:"c".repeat(64),finishedAt:new Date().toISOString(),exitCode:0,noDescendants:true,evidenceDigest:"e".repeat(64)}}};
      attempts.set(attempt.attemptId,attempt);return attempt;
    },
    async status(value:unknown){if(!readable)throw new Error("Owned retained command reply is unavailable");return saved(runtimeTarget.parse(value));},
    async terminate(){return [...attempts.values()];},
    async acknowledge(value:unknown){
      const receipt=runtimeAcknowledgment.parse(value),attempt=saved(receipt);
      if(attempt.phase.kind==="retired"){assert.equal(attempt.phase.resultDigest,receipt.resultDigest);return attempt;}
      assert.equal(attempt.phase.kind,"completed");if(attempt.phase.kind!=="completed")assert.fail();
      assert.equal(canonicalDigest(attempt.phase.result),receipt.resultDigest);
      const retired:RuntimeWorkspaceAttempt={...attempt,phase:{kind:"retired",exit:attempt.phase.exit,resultDigest:receipt.resultDigest}};
      attempts.set(attempt.attemptId,retired);return retired;
    },
    async progress(){return {kind:"unavailable" as const};},
  };
  const retainedEffects=controlledEffects(input.installationId,runtime);
  const effects={...retainedEffects,async dispatch(value:unknown){
    const result=await retainedEffects.dispatch(value);
    if(input.loseReply)throw new Error("Owned lost command dispatch reply");return result;
  }};
  return {runtime,exposeCompletion(){readable=true;},relay:new JobToolRelay({ history: currentHistoryFixture,store:input.f.store,runtime,effects}),
    async adopt(execution:JobExecution){await effects.adopt(jobExecutionAdoption(execution));},
    get dispatches(){return dispatches;}};
}
