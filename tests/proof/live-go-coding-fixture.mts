import assert from 'node:assert/strict';
import {runLiveGoCoding} from './live-go-run.mts';
import {literalGoCredential,LiveGoStageFailure} from './live-go-policy.ts';
import {syntheticGoTransport} from './live-go-synthetic.ts';
import {z} from 'zod';

try{
 assert.ok(process.argv.length===5||process.argv.length===6);
 const mode=z.enum(['pass','request_limit','deadline','private_failure','model_failure','model_removed']).parse(process.argv[5]??'pass');
 const model='glm-5.3-flash',synthetic=syntheticGoTransport(model,mode==='request_limit'?'request_limit':'pass');
 let now=0,attempts=0,cancelled=false;
 const transport:typeof fetch=async(input,init)=>{
  attempts++;
  if(mode==='private_failure'||mode==='model_failure'&&!String(input).endsWith('/models'))return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('PRIVATE_PROVIDER_BODY owned-synthetic-go-key'));},cancel(){cancelled=true;}}),{status:429});
  if(mode==='model_removed')return Response.json({data:[{id:'unqualified-model'}]});
  if(mode==='deadline'&&!String(input).endsWith('/models'))now=600000;
  return synthetic.transport(input,init);
 };
 let failure:LiveGoStageFailure|undefined;
 try{
  const result=await runLiveGoCoding({enabled:'1',model,imageDirectory:process.argv[2],fixtureDirectory:process.argv[3],qemu:process.argv[4],synthetic:true,
   credentials:{read:async()=>literalGoCredential("export OPENCODE_GO_API_KEY='owned-synthetic-go-key'\n")},transport,now:()=>now});
  assert.equal(mode,'pass');assert.equal(result.outcome,'synthetic_passed');assert.equal(synthetic.calls.models,5);
  process.stdout.write(JSON.stringify(result)+'\n');
 }catch(error){if(error instanceof LiveGoStageFailure)failure=error;else throw error;}
 if(failure){
  assert.notEqual(mode,'pass');
  if(mode==='request_limit'){assert.equal(failure.reason,'request_limit');assert.equal(synthetic.calls.models,8);}
  if(mode==='deadline'){assert.equal(failure.reason,'deadline');assert.equal(synthetic.calls.models,1);}
  if(mode==='private_failure'){assert.equal(attempts,1);assert.equal(cancelled,true);}
  if(mode==='model_failure'){assert.equal(attempts,3);assert.equal(cancelled,true);assert.equal(synthetic.calls.models,0);}
  if(mode==='model_removed'){assert.equal(attempts,1);assert.equal(synthetic.calls.models,0);}
  assert.ok(!JSON.stringify(failure).includes('owned-synthetic-go-key'));assert.ok(!JSON.stringify(failure).includes('PRIVATE_PROVIDER_BODY'));
  process.stdout.write(JSON.stringify({outcome:'synthetic_refusal_verified',case:mode,stage:failure.stage,reason:failure.reason,
   modelRequests:synthetic.calls.models,transportAttempts:attempts,redacted:true})+'\n');
 }
}catch(error){
 process.stdout.write(JSON.stringify({outcome:'failed',reason:'synthetic_verification_failed',stage:error instanceof LiveGoStageFailure?error.stage:'fixture'})+'\n');process.exitCode=1;
}
