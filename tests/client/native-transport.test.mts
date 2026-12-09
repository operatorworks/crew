import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {Ajv2020} from 'ajv/dist/2020.js';
import {CrewClient,CrewUnknownOutcomeError,CrewProtocolError} from '@birbcrew/client';
import {jobRoutes,recoveryCardSchema,pairingSecretSchema,jobCommandSchema} from '@birbcrew/client/contract';
const jobId=randomUUID(),deviceId=randomUUID(),bearer=`crewd.${deviceId}.${'A'.repeat(43)}`;
const pair={deviceId,invitation:'A'.repeat(43),bearerDigest:createHash('sha256').update(bearer).digest('hex'),name:'fixture',platform:'ios' as const};
const device={deviceId,name:'fixture',platform:'ios',createdAt:new Date().toISOString(),lastSeenAt:new Date().toISOString(),revokedAt:null};
test('pairing transmits the bearer digest without an Authorization header or plaintext bearer',async()=>{
 let captured:Request|undefined;
 const client=new CrewClient({baseUrl:'https://crew.example',token:bearer,fetch:async(input,init)=>{captured=new Request(input,init);return Response.json(device,{status:201});}});
 await client.pairDevice(pair);assert.ok(captured);assert.equal(captured.headers.get('Authorization'),null);
 const text=await captured.text();assert.equal(text.includes(bearer),false);assert.equal(JSON.parse(text).bearerDigest,pair.bearerDigest);
});
test('opposite device and push operations retain distinct unknown-outcome identities',async()=>{
 const client=new CrewClient({baseUrl:'https://crew.example',token:bearer,fetch:async()=>{throw new Error('lost reply');}});
 const commands=[];
 for(const call of [()=>client.pairDevice(pair),()=>client.revokeDevice(deviceId),()=>client.registerPush({token:'a'.repeat(64),topic:'com.birbcrew.CrewIOS',environment:'sandbox'}),()=>client.unregisterPush()]) {
  await assert.rejects(call(),error=>{assert.ok(error instanceof CrewUnknownOutcomeError);commands.push(error.command.kind);return true;});
 }
 assert.equal(new Set(commands).size,4);
});
test('a revoke response with no confirmed revocation remains an unknown outcome',async()=>{
 const client=new CrewClient({baseUrl:'https://crew.example',token:bearer,fetch:async()=>Response.json(device)});
 await assert.rejects(client.revokeDevice(deviceId),CrewUnknownOutcomeError);
});
test('native methods require HTTPS and HTTP is allowed only for explicitly permitted loopback fixtures',async()=>{
 let calls=0;
 const transport:typeof fetch=async()=>{calls++;return Response.json({models:[]});};
 for(const baseUrl of ['http://public.example','http://127.0.0.1']) {
  const client=new CrewClient({baseUrl,token:"fixture",fetch:transport});await assert.rejects(client.listModels(),TypeError);
 }
 const unsafe=new CrewClient({baseUrl:'http://public.example',token:'fixture',fetch:transport,allowInsecureLoopback:true});await assert.rejects(unsafe.listModels(),TypeError);
 assert.throws(()=>new CrewClient({baseUrl:'http://public.example',token:bearer,fetch:transport}),TypeError);
 assert.equal(calls,0);
 const fixture=new CrewClient({baseUrl:'http://127.0.0.1',token:bearer,fetch:transport,allowInsecureLoopback:true});await fixture.listModels();assert.equal(calls,1);
});
test('undefined pagination is omitted while a zero history cursor is retained',async()=>{
 const urls:string[]=[];
 const client=new CrewClient({baseUrl:'https://crew.example',token:bearer,fetch:async(input)=>{urls.push(String(input));return Response.json(String(input).includes('/history')?{events:[],next:null}:{jobs:[],next:null});}});
 await client.listJobs({limit:undefined,after:undefined});await client.jobHistory(jobId,{limit:undefined,after:0});
 assert.equal(urls[0],'https://crew.example/v1/jobs');assert.equal(urls[1],`https://crew.example/v1/jobs/${jobId}/history?after=0`);
});
test('a maximally escaped valid history page fits the documented client wire budget',async()=>{
 const events=Array.from({length:100},(_,n)=>({jobId,sequence:n+1,at:new Date().toISOString(),provenance:'owner',payload:{kind:'message',messageId:String(n),commandId:randomUUID(),text:'\x01'.repeat(65536)}}));
 const page={events,next:null};assert.equal(jobRoutes.jobHistory.response.safeParse(page).success,true);
 const wire=JSON.stringify(page);assert.ok(Buffer.byteLength(wire)>8*1024*1024);
 const client=new CrewClient({baseUrl:'https://crew.example',token:bearer,fetch:async()=>new Response(wire,{headers:{'Content-Type':'application/json'}})});
 assert.equal((await client.jobHistory(jobId)).events.length,100);
});
test('a recovery card without termination proof permits only retaining uncertainty and stopping',()=>{
 const card={kind:'recovery',cardId:randomUUID(),version:1,jobRevision:1,operationId:randomUUID(),attemptHandles:[],evidenceDigest:'a'.repeat(64),partialEffect:'unknown',terminationProven:false,linkedScope:{kind:'unavailable',reason:'cleanup_pending'}};
 assert.equal(recoveryCardSchema.safeParse({...card,dispositions:['retain_uncertainty_and_stop']}).success,true);
 for(const dispositions of [['authorize_linked_operation'],['adopt_verified_result'],['retain_uncertainty_and_stop','authorize_linked_operation']]) assert.equal(recoveryCardSchema.safeParse({...card,dispositions}).success,false);
});
test('generated observation input is valid JSON Schema and rejects nonempty submission arrays',async()=>{
 const doc=JSON.parse(await readFile(new URL(import.meta.resolve('@birbcrew/client/openapi.json')),'utf8'));
 const validate=new Ajv2020({strict:false}).compile(doc.components.schemas.ObservationInput);
 const input={threadId:jobId,runId:randomUUID(),messages:[],tools:[],context:[]};assert.equal(validate(input),true);
 for(const field of ['messages','tools','context','resume']) assert.equal(validate({...input,[field]:[{}]}),false,field);
 assert.match(doc.paths['/v1/jobs/{jobId}/events'].post.description,/threadId must equal jobId/);
 assert.ok(doc.paths['/v1/devices/pair'].post.responses[429]);
});

 test('canonical invitation encodings and NUL restrictions are represented in generated pairing schemas',async()=>{
  assert.equal(pairingSecretSchema.safeParse('A'.repeat(42)+'B').success,false);
  const doc=JSON.parse(await readFile(new URL(import.meta.resolve('@birbcrew/client/openapi.json')),'utf8'));
  const validate=new Ajv2020({strict:false,formats:{uuid:true,'date-time':true}}).compile(doc.components.schemas.PairDevice);
  assert.equal(validate(pair),true);
  assert.equal(validate({...pair,name:'Desk\0Mac'}),false);
  assert.equal(validate({...pair,invitation:'A'.repeat(42)+'B'}),false);
 });

 test('authorizing a linked uncertain operation requires explicit duplication consent',()=>{
  const action={kind:'resolveRecovery',cardId:randomUUID(),version:1,operationId:randomUUID(),evidenceDigest:'a'.repeat(64),jobRevision:1,disposition:'authorize_linked_operation',acknowledgePossibleDuplication:false,scopeArtifactId:randomUUID(),scopeDigest:'b'.repeat(64)};
  assert.equal(jobCommandSchema.safeParse({commandId:randomUUID(),action}).success,false);
  assert.equal(jobCommandSchema.safeParse({commandId:randomUUID(),action:{...action,acknowledgePossibleDuplication:true}}).success,true);
  const {scopeArtifactId,scopeDigest,...stopping}=action;
  assert.equal(jobCommandSchema.safeParse({commandId:randomUUID(),action:{...stopping,disposition:'retain_uncertainty_and_stop'}}).success,true);
 });

 test('history refuses a nested state snapshot from another job',async()=>{
  const state={jobId:randomUUID(),memberId:randomUUID(),title:'wrong job',revision:1,desired:'running',execution:{kind:'idle'},work:'blocked',activeEpisode:randomUUID(),latestEventSequence:1,repository:null,branch:null,pullRequest:null};
  const page={events:[{jobId,sequence:1,at:new Date().toISOString(),provenance:'system',payload:{kind:'state',job:state}}],next:null};
  const client=new CrewClient({baseUrl:'https://crew.example',token:bearer,fetch:async()=>Response.json(page)});
  await assert.rejects(client.jobHistory(jobId),CrewProtocolError);
 });
