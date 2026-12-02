/** Fixture-only checkpoint contract. No production journal or effect dispatcher. */
import assert from 'node:assert/strict';
import {constants,openSync,closeSync,readFileSync,fstatSync,writeFileSync,renameSync,fsyncSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {z} from 'zod';
import type {SessionManager} from '@earendil-works/pi-coding-agent';
import type {AssistantMessage,Message,ToolCall,ToolResultMessage,UserMessage} from '@earendil-works/pi-ai';
export type SessionMessage=Parameters<SessionManager['appendMessage']>[0];
type StoredMessage=Extract<ReturnType<SessionManager['getEntries']>[number],{type:'message'}>['message'];
export const ACK='SDK_ACK_ONLY_NOT_AN_OPERATION_RESULT';
export const ownerText='\tKeep e\u0301 exactly; inspect only.\n  Supersede the remaining proposal before dispatch.  \n';
export const ownerAnswer='  Choose e\u0301 and keep /path exactly.\n';
const text=z.looseObject({type:z.literal('text'),text:z.string().max(32768),textSignature:z.string().optional()});
const call=z.looseObject({type:z.literal('toolCall'),id:z.string().min(1).max(256),name:z.enum(['probe_operation','ask_owner']),arguments:z.record(z.string(),z.json()),argumentsError:z.never().optional()});
const usage=z.looseObject({input:z.number(),output:z.number(),cacheRead:z.number(),cacheWrite:z.number(),totalTokens:z.number(),cost:z.looseObject({input:z.number(),output:z.number(),cacheRead:z.number(),cacheWrite:z.number(),total:z.number()})});
const assistant=z.looseObject({role:z.literal('assistant'),content:z.array(z.union([text,call])).max(4),timestamp:z.number(),api:z.string(),provider:z.string(),model:z.string(),usage,stopReason:z.enum(['toolUse','stop'])}) satisfies z.ZodType<AssistantMessage>;
const user=z.looseObject({role:z.literal('user'),content:z.union([z.string().max(32768),z.array(text).max(8)]),timestamp:z.number()}) satisfies z.ZodType<UserMessage>;
const system=z.looseObject({role:z.literal('system'),content:z.union([z.string().max(32768),z.array(text).max(8)]),timestamp:z.number(),sections:z.record(z.string(),z.string().nullable()).optional(),toolsAdded:z.array(z.looseObject({name:z.string(),description:z.string(),parameters:z.record(z.string(),z.json())})).max(2).optional(),toolsRemoved:z.array(z.strictObject({name:z.string()})).max(2).optional()});
const result=z.strictObject({role:z.literal('toolResult'),toolCallId:z.string().min(1).max(256),toolName:z.enum(['probe_operation','ask_owner']),timestamp:z.number(),isError:z.boolean(),content:z.array(text).length(1)}) satisfies z.ZodType<ToolResultMessage>;
const slot=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('proposed'),nativeCallId:z.string(),toolName:z.enum(['probe_operation','ask_owner'])}),
 z.strictObject({kind:z.literal('settled'),nativeCallId:z.string(),toolName:z.enum(['probe_operation','ask_owner']),source:z.enum(['host-operation','owner-answer','superseded']),result}),
]);
export const scenario=z.enum(['pause','ask-owner','owner-steering']);
const schema=z.strictObject({version:z.literal(1),scenario,sessionId:z.uuid(),control:z.enum(['active','paused','waiting-owner','ready','complete']),prefix:z.array(z.union([system,user])).max(8),proposal:assistant,slots:z.array(slot).length(2),ownerMessage:user.optional(),final:assistant.optional()});
export type Checkpoint=z.infer<typeof schema>;
export type Slot=Checkpoint['slots'][number];
export function calls(proposal:AssistantMessage):ToolCall[]{return proposal.content.filter(part=>part.type==='toolCall');}
export function parseCheckpoint(value:unknown):Checkpoint{
 const cp=schema.parse(value);const proposed=calls(cp.proposal);
 assert.equal(cp.proposal.stopReason,'toolUse');assert.equal(proposed.length,2);assert.equal(new Set(proposed.map(c=>c.id)).size,2);
 assert.equal(cp.prefix.filter(m=>m.role==='user').length,1);
 cp.slots.forEach((slot,i)=>{
  const native=proposed[i];assert.equal(slot.nativeCallId,native.id);assert.equal(slot.toolName,native.name);
  if(slot.kind==='settled'){
   assert.equal(slot.result.toolCallId,native.id);assert.equal(slot.result.toolName,native.name);
   assert.equal(slot.result.isError,slot.source==='superseded');
   const content=slot.result.content[0].text;assert.ok(!content.includes(ACK));
   const outcome=outcomeSchema.parse(JSON.parse(content));assert.equal(outcome.nativeCallId,native.id);
   assert.equal(outcome.kind,slot.source==='host-operation'?'completed':slot.source==='owner-answer'?'owner-answer':'superseded');
  }
 });
 if(cp.control==='ready'||cp.control==='complete')assert.ok(cp.slots.every(s=>s.kind==='settled'));
 if(cp.ownerMessage){assert.equal(cp.scenario,'owner-steering');assert.equal(cp.ownerMessage.content,ownerText);}
 if(cp.final){assert.equal(cp.control,'complete');assert.equal(cp.final.stopReason,'stop');assert.ok(!calls(cp.final).length);}
 return cp;
}
const outcomeSchema=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('completed'),nativeCallId:z.string(),fixtureResult:z.string()}),
 z.strictObject({kind:z.literal('owner-answer'),nativeCallId:z.string(),answer:z.string()}),
 z.strictObject({kind:z.literal('superseded'),nativeCallId:z.string(),reason:z.literal('Superseded by owner steering before dispatch.')}),
]);
export function readCheckpoint(root:string):Checkpoint{
 const fd=openSync(join(root,'checkpoint.json'),constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const st=fstatSync(fd);assert.ok(st.isFile()&&st.nlink===1&&st.size<=4*1024*1024);const value:unknown=JSON.parse(readFileSync(fd,'utf8'));return parseCheckpoint(value);}finally{closeSync(fd);}
}
export function persist(root:string,cp:Checkpoint){
 parseCheckpoint(cp);const bytes=JSON.stringify(cp,null,2)+'\n';assert.ok(Buffer.byteLength(bytes)<=4*1024*1024);
 const path=join(root,'checkpoint.json');const temp=path+'.tmp';const fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
 renameSync(temp,path);const dir=openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(dir);}finally{closeSync(dir);}
}
export function modelHistory(cp:Checkpoint):Message[]{
 assert.ok(cp.control==='ready'||cp.control==='complete','unsettled batches must not enter model continuation');
 const ordered=cp.slots.map(slot=>{assert.equal(slot.kind,'settled');if(slot.kind!=='settled')throw new Error('unsettled proposal');return slot.result;});
 return [...cp.prefix,cp.proposal,...ordered,...(cp.ownerMessage?[cp.ownerMessage]:[])];
}
export function hostResult(call:ToolCall,outcome:z.infer<typeof outcomeSchema>):ToolResultMessage{
 assert.equal(call.id,outcome.nativeCallId);assert.ok(call.name==='probe_operation'||call.name==='ask_owner');
 return {role:'toolResult',toolCallId:call.id,toolName:call.name,timestamp:Date.now(),isError:outcome.kind==='superseded',content:[{type:'text',text:JSON.stringify(outcome)}]};
}
export function settle(cp:Checkpoint,index:number,source:Extract<Slot,{kind:'settled'}>['source'],reply:ToolResultMessage){
 const prior=cp.slots[index];assert.equal(prior.kind,'proposed','a real host result cannot be superseded or redispatched');
 cp.slots[index]=resultSlot.parse({kind:'settled',nativeCallId:prior.nativeCallId,toolName:prior.toolName,source,result:reply});
}
const resultSlot=slot.options[1];
export function newCheckpoint(kind:Checkpoint['scenario'],sessionId:string,messages:StoredMessage[]):Checkpoint{
 const at=messages.findIndex(m=>m.role==='assistant');assert.ok(at>0);
 const proposal=messages[at];assert.equal(proposal.role,'assistant');
 const native=proposal.role==='assistant'?calls(proposal):[];
 return parseCheckpoint({version:1,scenario:kind,sessionId,control:'active',prefix:messages.slice(0,at),proposal,slots:native.map(c=>({kind:'proposed',nativeCallId:c.id,toolName:c.name}))});
}
