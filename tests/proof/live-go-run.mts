import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {z} from 'zod';
import {goModelIdSchema,type GoCredentialSource} from '../../src/service/go-models.ts';
import {goEndpoint} from '../../src/service/accounts.ts';
import {configureGo} from '../../src/service/live-profiles.ts';
import {runCodingPiSegment} from '../../src/service/pi-coding.ts';
import {appendCodingOwnerMessage,createCodingCheckpoint,settleCodingTool} from '../../src/service/pi-coding-state.ts';
import {codingToolRequest} from '../../src/service/job-tools.ts';
import {boundedGoTransport,literalGoCredential,LiveGoBudget,LiveGoRefused,LiveGoStageFailure,liveGoLimits} from './live-go-policy.ts';
import {prepareLiveGoRuntime} from './live-go-runtime.mts';

export async function readLiteralProfileGoCredential(){
 const file=await open(join(homedir(),'.profile'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const info=await file.stat();
  if(!info.isFile()||info.uid!==process.getuid?.()||info.mode&0o022||info.size>131072)throw new LiveGoRefused('profile_invalid');
  const bytes=Buffer.alloc(131073);let used=0;
  while(used<bytes.length){const result=await file.read(bytes,used,bytes.length-used,null);if(!result.bytesRead)break;used+=result.bytesRead;}
  if(used>131072)throw new LiveGoRefused('profile_invalid');
  try{return literalGoCredential(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)));}
  finally{bytes.fill(0);}
 }finally{await file.close();}
}

const prompt='This is an owned temporary local repository with no remote. Change only the minus operator in sum.mjs to plus so it adds two numbers; preserve all other bytes. Read its contents and digest before editing. Do not modify sum.test.mjs. Use only read_file, list_files, search_files, write_file, patch_file and run_command. Run exactly node --test sum.test.mjs and git diff -- sum.mjs as commands with purpose test. Do not call GitHub, checkout, publication or owner-question tools. Finish after both checks succeed.';
export async function runLiveGoCoding(input:{enabled:string|undefined;model:unknown;imageDirectory:string;fixtureDirectory:string;qemu:string;
 credentials?:GoCredentialSource;transport?:typeof fetch;synthetic?:boolean;now?:()=>number}){
 if(input.enabled!=='1')return {outcome:'skipped',reason:'CREW_GO_LIVE_not_enabled'} satisfies {outcome:string;reason:string};
 const model=goModelIdSchema.parse(input.model),budget=new LiveGoBudget(input.now);
 let runtime:Awaited<ReturnType<typeof prepareLiveGoRuntime>>|undefined;
 let stage='runtime';
 try{
  runtime=await prepareLiveGoRuntime({...input,signal:budget.signal});
  // Neither this callback nor the actual profile is opened until runtime
  // qualification succeeds. The key stays in this process's production relay.
  stage='credential';const credentials=input.credentials??{read:readLiteralProfileGoCredential};
  const key=await credentials.read();if(!key)throw new LiveGoRefused('profile_invalid');
  const bounded=boundedGoTransport({model,key,endpoint:goEndpoint,budget,transport:input.transport??fetch});
  const profile=await configureGo(key,bounded.transport,model,'coding-job:'+randomUUID());
  stage='catalog';await profile.prepare?.();
  const jobId=randomUUID();
  let checkpoint=appendCodingOwnerMessage(createCodingCheckpoint({jobId,episodeId:randomUUID(),model:{id:model,api:profile.model.api,provider:profile.model.provider}}),
   {commandId:randomUUID(),text:prompt,timestamp:Date.now()});
  let testObserved=false,diffObserved=false,complete=false,inputTokens=0,outputTokens=0;
  for(let turn=0;turn<liveGoLimits.modelRequests;turn++){
   budget.check();
   stage='native';const result=await runCodingPiSegment({checkpoint,segmentId:randomUUID(),signal:budget.signal},profile);
   stage='usage';
   if(result.usage.state!=='reported'||result.usage.model!==model||result.usage.outputTokens>liveGoLimits.responseTokens)
    throw new LiveGoRefused('response_invalid');
   inputTokens+=result.usage.inputTokens;outputTokens+=result.usage.outputTokens;checkpoint=result.checkpoint;
   if(result.kind==='complete'){complete=true;break;}
   for(const proposal of result.proposals){
    budget.check();const request=codingToolRequest.safeParse(proposal.request);
    if(!request.success)throw new LiveGoRefused('route_invalid');
    const value=request.data;
    if('path'in value&&!['sum.mjs','sum.test.mjs','.'].includes(value.path))throw new LiveGoRefused('route_invalid');
    if((value.kind==='patch'||value.kind==='write')&&value.path!=='sum.mjs')throw new LiveGoRefused('route_invalid');
    if(value.kind==='command'&&!['node --test sum.test.mjs','git diff -- sum.mjs'].includes(value.command))throw new LiveGoRefused('route_invalid');
    stage='tool';const reply=await runtime.invoke(value);
    if(value.kind==='command'&&!reply.isError){
     if(value.command==='node --test sum.test.mjs')testObserved=true;
     if(value.command==='git diff -- sum.mjs'){
      const observed=z.object({stdout:z.object({text:z.string()})}).parse(reply.output);
      if(observed.stdout.text.includes('+export const sum = (a, b) => a + b;'))diffObserved=true;
     }
    }
    checkpoint=settleCodingTool(checkpoint,{role:'toolResult',timestamp:Date.now(),toolName:proposal.toolName,toolCallId:proposal.nativeCallId,
     isError:reply.isError,content:[{type:'text',text:JSON.stringify(reply.output)}]});
   }
  }
  stage='completion';if(!complete&&budget.counts.modelRequests===liveGoLimits.modelRequests)throw new LiveGoRefused('request_limit');
  if(!complete||!testObserved||!diffObserved)throw new LiveGoRefused('response_invalid');
  stage='verification';budget.check();await runtime.verify();
  const revision=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  return {outcome:input.synthetic?'synthetic_passed':'passed',revision,runtimeRevision:runtime.installationRevision,model,
   ...budget.counts,inputTokens,outputTokens,...bounded.statistics,responseValidated:true,testPassed:true,sourceChanged:true,childOutputRedacted:true};
 }catch(error){
  if(error instanceof LiveGoStageFailure)throw error;
  throw new LiveGoStageFailure(stage,budget.signal.aborted?'deadline':error instanceof LiveGoRefused?error.code:'verification_failed');
 }
 finally{budget.close();await runtime?.close();}
}
