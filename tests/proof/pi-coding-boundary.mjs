import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, createProvider, InMemoryCredentialStore, InMemoryModelsStore, fauxAssistantMessage, fauxToolCall, fauxProvider } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { continueSession } from '../../src/service/pi-tools.ts';

const model = fauxProvider({api:'crew-coding-cycle-probe'}).getModel();
let requests=0;
let toolRuns=[];
let boundaryLog=[];
let beforeToolLog=[];
const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
const stream=(_model,context)=>{
  requests++;
  const reply=createAssistantMessageEventStream();
  const prior=context.messages.filter(m=>m.role==='toolResult');
  const message=prior.length ? fauxAssistantMessage('Settled after tool result.',{stopReason:'stop'}) :
    fauxAssistantMessage([fauxToolCall('probe_tool',{value:'first'},{id:'call-probe-1'}),fauxToolCall('probe_tool',{value:'second'},{id:'call-probe-2'})],{stopReason:'toolUse'});
  reply.push({type:'start',partial:fauxAssistantMessage('')});
  reply.push({type:'done',reason:message.stopReason,message});
  return reply;
};
runtime.registerNativeProvider(createProvider({id:model.provider,models:[model],auth:{apiKey:{name:'Offline probe',resolve:async()=>({auth:{}})}},api:{stream,streamSimple:stream}}));
const cwd=await mkdtemp(join(tmpdir(),'crew-pi-probe-'));
const tool={name:'probe_tool',label:'Probe',description:'Offline no-effect checkpoint probe',parameters:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},async execute(id,args){toolRuns.push({id,args});return {content:[{type:'text',text:'completed '+id}],details:{}};}};
async function newSession(messages=[]){
  const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false,provider:{maxRetries:0}},cacheWarming:'off'});
  const loader=new DefaultResourceLoader({cwd,agentDir:cwd,settingsManager:settings,noExtensions:true,noSkills:true,noPromptTemplates:true,noContextFiles:true,noThemes:true,systemPrompt:'Use only the named offline probe tool.',extensionFactories:[]});
  await loader.reload();
  assert.equal(loader.getExtensions().extensions.length,0);
  const manager=SessionManager.inMemory(cwd,{id:'e57ec19e-d3d4-4573-a0d4-57ed292077c5'});
  for(const m of messages)manager.appendMessage(m);
  const {session}=await createAgentSession({model,modelRuntime:runtime,cwd,agentDir:cwd,resourceLoader:loader,settingsManager:settings,sessionManager:manager,tools:['probe_tool'],customTools:[tool],thinkingLevel:'off'});
  session.agent.toolExecution='sequential';
  session.agent.beforeToolCall=async ({toolCall})=>{
    beforeToolLog.push({id:toolCall.id,toolsCompleted:toolRuns.length,checkpointedResults:manager.getEntries().filter(e=>e.type==='message'&&e.message.role==='toolResult').length});
    if(toolCall.id==='call-probe-2')return {block:true,reason:'Owner pause requested at safe boundary',terminate:true};
  };
  session.agent.finishTurn=(turn)=>{boundaryLog.push({requests,tools:toolRuns.length,results:turn.toolResults.map(m=>m.toolCallId)});return {action:'end'};};
  return {session,manager};
}
try{
  const first=await newSession();
  await first.session.prompt('Run offline tool probe',{expandPromptTemplates:false});
  await first.session.waitForIdle();
  assert.equal(requests,1,'finishTurn ends before model continuation');
  assert.equal(toolRuns.length,1,'beforeToolCall blocks next tool after first result');
  assert.deepEqual(beforeToolLog,[{id:'call-probe-1',toolsCompleted:0,checkpointedResults:0},{id:'call-probe-2',toolsCompleted:1,checkpointedResults:1}]);
  const checkpoint=first.manager.getEntries().flatMap(e=>e.type==='message'?[e.message]:[]);
  assert.deepEqual(checkpoint.slice(-2).map(m=>m.role),['toolResult','toolResult']);
  first.session.dispose();
  const second=await newSession(JSON.parse(JSON.stringify(checkpoint)));
  await continueSession(second.session);
  await second.session.waitForIdle();
  assert.equal(requests,2,'recreated SDK session continues from saved results');
  assert.equal(toolRuns.length,1,'saved tool results are not reexecuted');
  const restored=second.manager.getEntries().flatMap(e=>e.type==='message'?[e.message]:[]);
  assert.equal(restored.at(-1).role,'assistant');
  assert.equal(restored.at(-1).stopReason,'stop');
  second.session.dispose();
  console.log(JSON.stringify({passed:true,pinnedSdk:'1.5.2',requests,toolRuns,boundaryLog,beforeToolLog,checkpointBytes:Buffer.byteLength(JSON.stringify(checkpoint)),singleToolBoundary:true,toolBatchBoundary:true,sequentialBeforeToolHook:true,blockedCallsNeedExplicitPendingProposalContract:true,checkpointReload:true,noRedispatch:true},null,2));
}finally{await rm(cwd,{recursive:true,force:true});}
