import assert from 'node:assert/strict';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync,realpathSync,mkdtempSync,rmSync,statSync} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {createAssistantMessageEventStream,createProvider,InMemoryCredentialStore,InMemoryModelsStore,fauxAssistantMessage,fauxToolCall,fauxProvider,contentText,type StreamFunction,type ToolCall} from '@earendil-works/pi-ai';
import {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime,type AgentSession,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {z} from 'zod';
import {ACK,calls,newCheckpoint,parseCheckpoint,readCheckpoint,persist,modelHistory,hostResult,settle,scenario,ownerText,ownerAnswer,type Checkpoint} from './contract.mts';
const root=realpathSync(process.argv[2]);const kind=scenario.parse(process.argv[3]);const phase=z.enum(['propose','first-host-result','paused-reload','settle-remainder','continue']).parse(process.argv[4]);
const runRoot=dirname(root);const metadata=statSync(runRoot);const uid=process.getuid?.();assert.ok(uid!==undefined);
assert.equal(dirname(runRoot),realpathSync(tmpdir()));
assert.match(basename(runRoot),/^crew-pi-coding-checkpoint-[a-zA-Z0-9]{6}$/);
assert.equal(basename(root),kind);
assert.ok(metadata.isDirectory()&&metadata.uid===uid&&(metadata.mode&0o777)===0o700);
// All credential stores are empty/in-memory. Any accidental fetch is an error.
globalThis.fetch=async()=>{throw new Error('external fetch forbidden in offline fixture');};
const traceSchema=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('offline-model-request'),phase:z.string(),ordinal:z.number()}),
 z.strictObject({kind:z.literal('proposal-ack'),nativeCallId:z.string()}),
 z.strictObject({kind:z.literal('fixture-host-dispatch'),nativeCallId:z.string()}),
 z.strictObject({kind:z.literal('safe-boundary-reload'),control:z.string()}),
]);
type Trace=z.infer<typeof traceSchema>;
const tracePath=join(root,'trace.jsonl');
function trace():Trace[]{return existsSync(tracePath)?readFileSync(tracePath,'utf8').trim().split('\n').filter(Boolean).map(line=>traceSchema.parse(JSON.parse(line))):[];}
function event(value:Trace){appendFileSync(tracePath,JSON.stringify(value)+'\n');}
function requests(){return trace().filter(e=>e.kind==='offline-model-request').length;}
function dispatches(){return trace().filter(e=>e.kind==='fixture-host-dispatch').map(e=>e.nativeCallId);}
const operationArgs=z.strictObject({ordinal:z.union([z.literal(1),z.literal(2)])});
const askArgs=z.strictObject({question:z.literal('Which exact inspection should run next?')});
function runHost(cp:Checkpoint,index:number){
 const slot=cp.slots[index];if(slot.kind==='settled')return;
 assert.equal(cp.control,'active');const call=calls(cp.proposal)[index];assert.equal(call.name,'probe_operation');operationArgs.parse(call.arguments);
 assert.ok(!dispatches().includes(call.id),'fixture native ID dispatched twice');event({kind:'fixture-host-dispatch',nativeCallId:call.id});
 // This is a no-effect host fixture result, not a repository command or publication.
 settle(cp,index,'host-operation',hostResult(call,{kind:'completed',nativeCallId:call.id,fixtureResult:`Host fixture completed operation ${operationArgs.parse(call.arguments).ordinal}; external effects: zero.`}));
}
function continuationAssertions(cp:Checkpoint,history:Parameters<StreamFunction>[1]['messages']){
 const original=calls(cp.proposal);const proposals=history.filter(m=>m.role==='assistant').flatMap(m=>calls(m));
 assert.deepEqual(proposals.map(c=>c.id),original.map(c=>c.id));assert.equal(new Set(proposals.map(c=>c.id)).size,2);
 const results=history.filter(m=>m.role==='toolResult');
 assert.equal(results.length,2);assert.deepEqual(results,cp.slots.map(s=>{assert.equal(s.kind,'settled');if(s.kind!=='settled')throw new Error('pending');return s.result;}));
 for(const reply of results){assert.ok(!JSON.stringify(reply).includes(ACK));assert.ok(!contentText(reply.content).includes('Tool call blocked'));assert.ok(!contentText(reply.content).includes('yield error'));}
 const proposal=history.find(m=>m.role==='assistant');assert.ok(proposal);assert.deepEqual(proposal.content,cp.proposal.content);
 const users=history.filter(m=>m.role==='user');
 if(kind==='owner-steering'){
  assert.equal(users.length,2);assert.equal(contentText(users[1].content),ownerText);assert.deepEqual(Buffer.from(contentText(users[1].content)),Buffer.from(ownerText));
  const lastResult=history.findLastIndex(m=>m.role==='toolResult');assert.equal(history[lastResult+1].role,'user');assert.equal(contentText(history[lastResult+1].content),ownerText);
  assert.equal(results[1].isError,true);assert.equal(JSON.parse(contentText(results[1].content)).kind,'superseded');
 }else{assert.equal(users.length,1);assert.ok(results.every(m=>!m.isError));}
 if(kind==='ask-owner')assert.equal(JSON.parse(contentText(results[1].content)).answer,ownerAnswer);
}
async function sdk(cp?:Checkpoint){
 const cwd=mkdtempSync(join(root,'sdk-private-'));const sessionId=cp?.sessionId??({pause:'10000000-0000-4000-8000-000000000001','ask-owner':'10000000-0000-4000-8000-000000000002','owner-steering':'10000000-0000-4000-8000-000000000003'}[kind]);
 const model=fauxProvider({api:'crew-offline-checkpoint-proof'}).getModel();
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 const failures:string[]=[];const acknowledgements:string[]=[];const boundaries:unknown[]=[];
 const stream:StreamFunction=(_model,context)=>{
  const out=createAssistantMessageEventStream();const ordinal=requests()+1;event({kind:'offline-model-request',phase,ordinal});writeFileSync(join(root,`model-request-${ordinal}.json`),JSON.stringify(context.messages,null,2));
  try{
   assert.equal(ordinal,cp?2:1,'unexpected model continuation or retry');
   if(cp)continuationAssertions(cp,context.messages);else assert.equal(context.messages.filter(m=>m.role==='toolResult').length,0);
   const second=kind==='ask-owner'?fauxToolCall('ask_owner',{question:'Which exact inspection should run next?'},{id:`${kind}-native-2`}):fauxToolCall('probe_operation',{ordinal:2},{id:`${kind}-native-2`});
   const message={...fauxAssistantMessage(cp?`Final offline ${kind} response after real host results.`:[fauxToolCall('probe_operation',{ordinal:1},{id:`${kind}-native-1`}),second],{stopReason:cp?'stop':'toolUse'}),api:model.api,provider:model.provider,model:model.id};
   out.push({type:'start',partial:fauxAssistantMessage('')});out.push({type:'done',reason:cp?'stop':'toolUse',message});
  }catch(error){
   failures.push(String(error));const message=fauxAssistantMessage('',{stopReason:'error',errorMessage:'offline context assertion failed'});out.push({type:'error',reason:'error',error:message});
  }
  return out;
 };
 runtime.registerNativeProvider(createProvider({id:model.provider,models:[model],auth:{apiKey:{name:'Offline empty auth',resolve:async()=>({auth:{}})}},api:{stream,streamSimple:stream}}));
 function acknowledge(name:string,id:string,args:unknown){
  assert.equal(cp,undefined,'SDK must never redispatch an acknowledged native proposal after restoration');
  if(name==='probe_operation')operationArgs.parse(args);else askArgs.parse(args);
  assert.ok(!acknowledgements.includes(id));acknowledgements.push(id);event({kind:'proposal-ack',nativeCallId:id});
 }
 const tools:ToolDefinition[]=[
  {name:'probe_operation',label:'Offline host proposal',description:'Propose an offline operation for a later host boundary.',parameters:{type:'object',additionalProperties:false,required:['ordinal'],properties:{ordinal:{type:'integer',enum:[1,2]}}},async execute(id,args:unknown){acknowledge('probe_operation',id,args);return{content:[{type:'text',text:ACK}],details:{proposalAcknowledged:true}};}},
  {name:'ask_owner',label:'Owner question proposal',description:'Propose a question to await an owner answer at a later host boundary.',parameters:{type:'object',additionalProperties:false,required:['question'],properties:{question:{type:'string',const:'Which exact inspection should run next?'}}},async execute(id,args:unknown){acknowledge('ask_owner',id,args);return{content:[{type:'text',text:ACK}],details:{proposalAcknowledged:true}};}},
 ];
 let session:AgentSession|undefined;
 try{
  const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false,provider:{maxRetries:0}},cacheWarming:'off'});
  const loader=new DefaultResourceLoader({cwd,agentDir:cwd,settingsManager:settings,noExtensions:true,noSkills:true,noPromptTemplates:true,noContextFiles:true,noThemes:true,systemPrompt:'Use only the two named offline proposal tools.',extensionFactories:[]});await loader.reload();
  assert.equal(loader.getExtensions().extensions.length,0);assert.equal(loader.getExtensions().errors.length,0);
  const manager=SessionManager.inMemory(cwd,{id:sessionId});
  if(cp){
   const saved=modelHistory(cp);for(const message of saved)manager.appendMessage(message);
   const entries=manager.getEntries().flatMap(e=>e.type==='message'?[e.message]:[]);
   assert.deepEqual(entries,saved,'SessionManager must preserve original proposal and real results');
  }
  ({session}=await createAgentSession({model,modelRuntime:runtime,cwd,agentDir:cwd,resourceLoader:loader,settingsManager:settings,sessionManager:manager,tools:tools.map(t=>t.name),customTools:tools,thinkingLevel:'off'}));
  assert.deepEqual(session.getActiveToolNames().sort(),tools.map(t=>t.name).sort());
  session.agent.toolExecution='sequential';session.agent.finishTurn=turn=>{boundaries.push({calls:requests(),nativeResults:turn.toolResults.map(r=>r.toolCallId),acknowledgements:acknowledgements.length});return{action:'end'};};
  if(cp){
   // Same public custom-trigger/filter pattern as Crew's continueSession.
   const marker='crew-offline-result-continuation';const convert=session.agent.convertToLlm;
   session.agent.convertToLlm=history=>convert(history.filter(m=>m.role!=='custom'||m.customType!==marker));
   await session.sendCustomMessage({customType:marker,content:'',display:false,details:{}},{triggerTurn:true});
  }else await session.prompt('Propose exactly two offline calls.',{expandPromptTemplates:false});
  await session.waitForIdle();assert.deepEqual(failures,[]);
  const messages=manager.getEntries().flatMap(e=>e.type==='message'?[e.message]:[]);
  if(cp){
   assert.ok(!JSON.stringify(messages).includes(ACK));
   assert.equal(acknowledgements.length,0);assert.equal(requests(),2);const final=messages.at(-1);assert.ok(final?.role==='assistant');assert.equal(final.stopReason,'stop');assert.equal(calls(final).length,0);
   const completed=parseCheckpoint({...cp,final,control:'complete'});persist(root,completed);
   writeFileSync(join(root,'restored-sdk-messages.json'),JSON.stringify(messages,null,2));
  }else{
   assert.equal(requests(),1);assert.equal(dispatches().length,0);assert.deepEqual(acknowledgements,[`${kind}-native-1`,`${kind}-native-2`]);
   const acks=messages.filter(m=>m.role==='toolResult');assert.equal(acks.length,2);assert.ok(acks.every(m=>!m.isError&&contentText(m.content)===ACK));
   assert.deepEqual(boundaries,[{calls:1,nativeResults:acknowledgements,acknowledgements:2}]);
   const next=newCheckpoint(kind,sessionId,messages);persist(root,next);
   assert.ok(!readFileSync(join(root,'checkpoint.json'),'utf8').includes(ACK));
   writeFileSync(join(root,'discarded-sdk-ack-transcript.json'),JSON.stringify(messages,null,2));
  }
  writeFileSync(join(root,`boundaries-${phase}.json`),JSON.stringify(boundaries,null,2));
 }finally{session?.dispose();rmSync(cwd,{recursive:true,force:true});}
}
if(phase==='propose'){
 assert.ok(!existsSync(join(root,'checkpoint.json')));await sdk();
}else{
 const cp=readCheckpoint(root);assert.equal(cp.scenario,kind);const beforeRequests=requests();
 if(phase==='first-host-result'){
  runHost(cp,0);cp.control=kind==='ask-owner'?'waiting-owner':'paused';persist(root,cp);
  writeFileSync(join(root,'checkpoint-at-safe-boundary.json'),readFileSync(join(root,'checkpoint.json')));
 }else if(phase==='paused-reload'){
  assert.ok(cp.control==='paused'||cp.control==='waiting-owner');assert.equal(cp.slots[0].kind,'settled');assert.equal(cp.slots[1].kind,'proposed');
  assert.deepEqual(calls(cp.proposal).map(c=>c.id),[`${kind}-native-1`,`${kind}-native-2`]);assert.deepEqual(dispatches(),[`${kind}-native-1`]);
  assert.throws(()=>modelHistory(cp),/unsettled batches/);assert.throws(()=>runHost(cp,1));const dispatchCount=dispatches().length;runHost(cp,0);assert.equal(dispatches().length,dispatchCount);event({kind:'safe-boundary-reload',control:cp.control});
 }else if(phase==='settle-remainder'){
  if(cp.control!=='ready'){
   const second=calls(cp.proposal)[1];
   if(kind==='pause'){assert.equal(cp.control,'paused');cp.control='active';runHost(cp,1);}
   else if(kind==='ask-owner'){
    assert.equal(cp.control,'waiting-owner');assert.equal(second.name,'ask_owner');settle(cp,1,'owner-answer',hostResult(second,{kind:'owner-answer',nativeCallId:second.id,answer:ownerAnswer}));
   }else{
    assert.equal(cp.control,'paused');const before=JSON.stringify(cp.slots[0]);const first=calls(cp.proposal)[0];
    assert.throws(()=>settle(cp,0,'superseded',hostResult(first,{kind:'superseded',nativeCallId:first.id,reason:'Superseded by owner steering before dispatch.'})));assert.equal(JSON.stringify(cp.slots[0]),before);
    assert.ok(!dispatches().includes(second.id));settle(cp,1,'superseded',hostResult(second,{kind:'superseded',nativeCallId:second.id,reason:'Superseded by owner steering before dispatch.'}));
    cp.ownerMessage={role:'user',timestamp:Date.now(),content:ownerText};
   }
   cp.control='ready';persist(root,cp);
  }
  assert.deepEqual(dispatches(),kind==='pause'?[`${kind}-native-1`,`${kind}-native-2`]:[`${kind}-native-1`]);
  const malformed=JSON.parse(JSON.stringify(cp));malformed.slots[1].nativeCallId=malformed.slots[0].nativeCallId;assert.throws(()=>parseCheckpoint(malformed));
  const missing=JSON.parse(JSON.stringify(cp));missing.slots[1]={kind:'proposed',nativeCallId:`${kind}-native-2`,toolName:calls(cp.proposal)[1].name};assert.throws(()=>parseCheckpoint(missing));
  const placeholder=JSON.parse(JSON.stringify(cp));placeholder.slots[0].result.content[0].text=ACK;assert.throws(()=>parseCheckpoint(placeholder));
  const sdkError=JSON.parse(JSON.stringify(cp));sdkError.slots[0].result.isError=true;assert.throws(()=>parseCheckpoint(sdkError));
  const duplicate=JSON.parse(JSON.stringify(cp));const native=duplicate.proposal.content.filter((part:{type:string})=>part.type==='toolCall');native[1].id=native[0].id;assert.throws(()=>parseCheckpoint(duplicate));
 }else if(phase==='continue'){assert.equal(cp.control,'ready');await sdk(cp);}
 else throw new Error('unknown phase');
 if(phase!=='continue')assert.equal(requests(),beforeRequests,'safe host boundary must not call the model');
}
writeFileSync(join(root,`phase-${phase}.json`),JSON.stringify({passed:true,scenario:kind,phase,offlineModelRequests:requests(),fixtureHostDispatches:dispatches(),externalEffects:0},null,2));
console.log(JSON.stringify({scenario:kind,phase,passed:true,offlineModelRequests:requests(),hostDispatches:dispatches().length,externalEffects:0}));
