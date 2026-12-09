/** Owned integration workload. Uses production Native, controller, SQL and
 * private backends under the installed worker account; its provider is offline. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, rename, lstat, chmod, chown } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
const deployment=JSON.parse(await readFile('/var/lib/crew/deployment.json','utf8'));
const load=path=>import(pathToFileURL(join(deployment.release,path)).href);
const {default:pg}=await load('node_modules/pg/lib/index.js');
const {MemberStore}=await load('src/service/store.ts');
const {JobStore}=await load('src/service/job-store.ts');
const {JobPublication}=await load('src/service/job-publication.ts');
const {JobOperations}=await load('src/service/job-operations.ts');
const {operationEffectTarget}=await load('src/service/job-operation-effects.ts');
const {canonicalDigest}=await load('src/service/canonical-json.ts');
const {DeviceAuth}=await load('src/service/device-auth.ts');
const {enqueueJobNotification}=await load('src/service/job-notifications.ts');
const {JobNotificationDelivery}=await load('src/service/job-notification-delivery.ts');
const {enrolled}=await load('tests/service/native-fixtures.ts');
const {JobController}=await load('src/service/job-activities.ts');
const {EffectsRefused}=await load('src/service/job-effects.ts');
const {openCodingBackends}=await load('src/service/coding-backends.ts');
const codingPath=process.getuid()===0?'/etc/crew/coding.json':join(process.env.CREDENTIALS_DIRECTORY,'coding.json');
const coding=JSON.parse(await readFile(codingPath,'utf8'));
let databaseUrl=process.env.BIRBCREW_DATABASE_URL;
if(!databaseUrl && process.getuid()===0){
 const environment=await readFile('/etc/crew/coding.env','utf8');
 assert.match(environment,/^BIRBCREW_DATABASE_URL=[^\n]+\n$/);
 databaseUrl=environment.slice('BIRBCREW_DATABASE_URL='.length).trimEnd();
}
assert.ok(databaseUrl);
const pool=new pg.Pool({connectionString:databaseUrl,max:8,statement_timeout:15000});
const store=new MemberStore(pool), jobs=new JobStore(), auth=new DeviceAuth(store);
const configuration='/etc/crew/public/source-workload.json';
const progressFile=join(coding.directory,'source-workload-progress.json');
const ownerFile='/opt/crew-owned-proof/source-workload-owner.json';
async function publish(path,value){
 const temporary=path+'.'+randomUUID();
 await writeFile(temporary,JSON.stringify(value)+'\n',{mode:0o600,flush:true});await rename(temporary,path);
}
async function observeNative(jobId){
 const {rows}=await pool.query("SELECT segment_id FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind'='started'",[jobId]);
 assert.equal(rows.length,1);
 const receipt=JSON.parse(await readFile(join(coding.directory,jobId,rows[0].segment_id+'.json'),'utf8'));
 assert.equal(receipt.phase.kind,'running');const process=receipt.phase.process;
 assert.equal(process.uid,2002);assert.equal((await lstat('/proc/'+process.pid)).uid,2002);
 const stat=await readFile('/proc/'+process.pid+'/stat','utf8');
 assert.equal(stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],process.ticks);
 assert.ok((await readFile('/proc/'+process.pid+'/cgroup','utf8')).includes('/crew-coding.service'));
 return process;
}
async function nativeReaped(process){
 const stat=await readFile('/proc/'+process.pid+'/stat','utf8').catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 if(stat!==null)assert.notEqual(stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],process.ticks);
}
const mode=process.argv[2],remote=process.argv[3]==='remote';
try{
 if(mode==='prepare'){
  assert.equal(process.getuid(),0);
  const actor=await enrolled(auth), member=await store.spawn({ownerId:actor.ownerId,requestId:randomUUID(),engine:'pi',profile:'fixture.v1'});
  const selected=[];
  for(const kind of ['running','paused']){
   const jobId=randomUUID(),prompt='Owned Source maintenance '+kind+' '+jobId+
    (remote&&kind==='paused'?' Inspect https://github.com/fixture/repository/issues/1':'');
   await auth.within(actor.header,(db,device)=>jobs.create(db,device,member.memberId,
    {jobId,commandId:randomUUID(),title:'Source maintenance '+kind,text:prompt}));
   selected.push({ownerId:actor.ownerId,jobId,prompt,kind});
  }
  await publish(ownerFile,{actor,memberId:member.memberId,selected});
  // Capture an active device, unused invitation and unfinished push deliveries.
  // Revoke this second device only after the first recovery point is sealed.
  const retired=await enrolled(auth,actor.ownerId);
  const unused=await store.transaction(db=>auth.invitation(db,actor.ownerId));
  await auth.within(retired.header,(db,device)=>auth.registerPush(db,device,
   {token:'ab'.repeat(32),topic:'com.birbcrew.CrewIOS',environment:'sandbox'}));
  for(let index=0;index<2;index++)await store.transaction(async db=>{
   const event=await jobs.append(db,actor.ownerId,selected[0].jobId,'system',
    {kind:'message',messageId:randomUUID(),commandId:null,text:'Owned recovery notification '+index});
   await enqueueJobNotification(db,actor.ownerId,event,'blocked');
  });
  const delivery=new JobNotificationDelivery(store,{send:async()=>{throw new Error('Owned recovery fixture must never send APNs');}});
  assert.equal(await delivery.fanout(),2);assert.ok(await delivery.claim());
  await publish('/opt/crew-owned-proof/restored-auth-fixture.json',
   {ownerId:retired.ownerId,deviceId:retired.deviceId,header:retired.header,unusedInvitation:unused.invitation});
  await publish(configuration,{selected});
  // The worker reads this nonsecret owned configuration through its regular
  // systemd namespace. No bearer or database credential enters the SDK root.
  await chmod(configuration,0o644);
 }else if(mode==='pause'){
  assert.equal(process.getuid(),0);
  const owned=JSON.parse(await readFile(ownerFile,'utf8'));
  const {actor,selected}=owned,native=[],sourceCommands=[],workspaceSeeds=[];
  for(const key of selected)native.push(await observeNative(key.jobId));
  assert.equal(new Set(native.map(value=>value.pid)).size,2);
  const client=JSON.parse(await readFile('/etc/crew/broker.json','utf8')).workspaces;
  const running=selected.find(value=>value.kind==='running');assert.ok(running);
  // Allocate through the actual execution-account API, then retain an unpublished
  // private edit in that quota workspace before the recovery point.
  const script=`import {JobWorkspaces} from ${JSON.stringify(deployment.release+'/src/service/job-workspace-client.ts')};
console.log(JSON.stringify(await new JobWorkspaces(${JSON.stringify(client)}).allocate(${JSON.stringify(running.jobId)})));`;
  const lease=JSON.parse(execFileSync('runuser',['--user','crew-execution','--',deployment.runtime+'/node','--input-type=module','-e',script],
   {encoding:'utf8',timeout:60000}));
  const path=join(lease.root,'workspace/owned-uncommitted.txt'),bytes='Owned unpublished edit '+randomUUID()+'\n';
  await writeFile(path,bytes,{flag:'wx',mode:0o600,flush:true});await chown(path,client.writableUid,client.writableGid);
  workspaceSeeds.push({jobId:running.jobId,path,inode:String((await lstat(path,{bigint:true})).ino),
   sha256:createHash('sha256').update(bytes).digest('hex'),uid:client.writableUid,gid:client.writableGid});
  for(const key of selected){
   const {rows:[row]}=await pool.query(`SELECT operation_id,birbcrew_ts.job_result_settled(o) AS settled
    FROM birbcrew_ts.job_operations o WHERE job_id=$1 AND native_call_id=$2`,[key.jobId,'source-acked-'+key.jobId]);
   assert(row);assert.equal(row.settled,true);
   const operations=new JobOperations(),operation=await store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:row.operation_id}));
   assert.equal(operation.state.kind,'completed');assert.equal(operation.delivered,true);
   const finalized=await store.transaction(db=>operations.finalizedResult(db,{ownerId:key.ownerId,jobId:key.jobId,
    generation:operation.generation,operationId:operation.operationId}));
   assert.equal(finalized.kind,'physically_retired');
   sourceCommands.push({ownerId:key.ownerId,jobId:key.jobId,generation:operation.generation,operationId:operation.operationId,
    target:operationEffectTarget(operation),stateDigest:canonicalDigest(operation.state),finalizedDigest:canonicalDigest(finalized)});
   const ackPath=join(client.poolPath,key.jobId,'workspace/source-acked-effects');
   assert.equal(await readFile(ackPath,'utf8'),'source_once');
   workspaceSeeds.push({jobId:key.jobId,path:ackPath,inode:String((await lstat(ackPath,{bigint:true})).ino),
    sha256:createHash('sha256').update(await readFile(ackPath)).digest('hex'),uid:client.writableUid,gid:client.writableGid});
  }
  await publish(ownerFile,{...owned,native,workspaceSeeds,sourceCommands});
  const paused=selected.find(value=>value.kind==='paused');assert.ok(paused);
  if(remote){
   const repository={host:'github.com',owner:'fixture',name:'repository'};
   const binding=await store.transaction(db=>new JobPublication().prepareRepository(db,{ownerId:paused.ownerId,jobId:paused.jobId,repository,transport:'ssh'}));
   assert.equal(binding.kind,'bound');
  }
  await auth.within(actor.header,(db,device)=>jobs.admit(db,device,paused.jobId,
   {commandId:randomUUID(),action:{kind:'pause'}}));
 }else if(mode==='check'){
  assert.equal(process.getuid(),0);const holdId=process.argv[3];assert.match(holdId,/^[a-f0-9-]{36}$/);
  const retired=JSON.parse(await readFile('/opt/crew-owned-proof/restored-auth-fixture.json','utf8'));
  await store.transaction(db=>auth.revoke(db,retired.ownerId,retired.deviceId));
  assert.equal(await auth.validForStream(retired.header),false);
  await publish('/opt/crew-owned-proof/post-rpo-device-revocation.json',{deviceId:retired.deviceId,revoked:true});
  const {selected,native}=JSON.parse(await readFile(ownerFile,'utf8'));
  assert.equal(native.length,2);
  const progress=JSON.parse(await readFile(progressFile,'utf8'));
  const poolPath=JSON.parse(await readFile('/etc/crew/broker.json','utf8')).workspaces.poolPath;
  const backends=await openCodingBackends(coding),inventory=await backends.runtime.inventory();
  for(const key of selected){
   const job=await store.transaction(db=>jobs.get(db,key.ownerId,key.jobId));assert.equal(job.desired,key.kind);
   assert.equal(progress[key.jobId].requests,key.kind==='running'?3:2);
   assert.equal(Number((await pool.query("SELECT count(*) FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind'<>'released'",[key.jobId])).rows[0].count),0);
   assert.equal(Number((await pool.query('SELECT count(*) FROM birbcrew_ts.job_execution_slots WHERE job_id=$1',[key.jobId])).rows[0].count),0);
   const {rows:operations}=await pool.query('SELECT operation_id,attempt_id,native_call_id,physical_start_nonce,state FROM birbcrew_ts.job_operations WHERE job_id=$1',[key.jobId]);
   const completed=operations.filter(operation=>operation.native_call_id==='source-acked-'+key.jobId);
   assert.equal(completed.length,1);assert.equal(completed[0].state.kind,'completed');
   assert.equal(completed[0].state.evidence.exit.exitCode,0);assert.equal(completed[0].state.evidence.exit.noDescendants,true);
   assert.equal(inventory.registry.attempts.find(attempt=>attempt.attemptId===completed[0].attempt_id)?.phase.kind,'retired');
   assert.equal(await readFile(join(poolPath,key.jobId,'workspace/source-acked-effects'),'utf8'),'source_once');
   const pending=operations.filter(operation=>operation.native_call_id!=='source-acked-'+key.jobId);
   for(const operation of pending){
    assert.equal(operation.physical_start_nonce,null);
    assert.equal(inventory.registry.attempts.some(attempt=>attempt.attemptId===operation.attempt_id),false);
   }
   if(key.kind==='running'){
    assert.equal(pending.length,1);const [operation]=pending;
    assert.deepEqual(operation.state,{kind:'cancelled',reason:'installation_maintenance'});
    assert.equal((await pool.query('SELECT hold_id FROM birbcrew_ts.maintenance_operation_interruptions WHERE operation_id=$1',[operation.operation_id])).rows[0].hold_id,holdId);
   }
  }
  for(const process of native)await nativeReaped(process);
  await publish('/opt/crew-owned-proof/source-workload-evidence.json',{actualProductionNativeUnderWorkerUnit:true,
   actualSourceMaintenanceCancelledUnstartedCommand:true,actualAcknowledgedSourceCommands:2,ownerPausePreserved:true,runningJobReconciledOnce:true,
   newCommandStarts:0,activeStop:'not_exercised',activeWatch:'not_exercised'});
 }else if(mode==='stop-before'){
  assert.equal(process.getuid(),0);
  const owned=JSON.parse(await readFile(ownerFile,'utf8')),jobId=randomUUID();
  const key={ownerId:owned.actor.ownerId,jobId,prompt:'Owned Source maintenance stopped '+jobId,kind:'stopped'};
  await auth.within(owned.actor.header,(db,device)=>jobs.create(db,device,owned.memberId,
   {jobId,commandId:randomUUID(),title:'Source maintenance Stop',text:key.prompt}));
  const selected=[...owned.selected,key];await publish(configuration,{selected});await chmod(configuration,0o644);
  const deadline=Date.now()+120000;
  while(true){
   const progress=JSON.parse(await readFile(progressFile,'utf8'));
   if(progress[jobId]?.held && progress[jobId].requests===1)break;
   assert.ok(Date.now()<deadline,'New real Native response before owner Stop');await delay(50);
  }
  const stopNative=await observeNative(jobId),stopCommandId=randomUUID();
  await publish(ownerFile,{...owned,selected,stopNative,stopCommandId});
  await auth.within(owned.actor.header,(db,device)=>jobs.admit(db,device,jobId,
   {commandId:stopCommandId,action:{kind:'stop'}}));
 }else if(mode==='stop-check'){
  assert.equal(process.getuid(),0);
  const owned=JSON.parse(await readFile(ownerFile,'utf8')),key=owned.selected.find(value=>value.kind==='stopped');assert.ok(key);
  const deadline=Date.now()+120000;
  while(true){
   const job=await store.transaction(db=>jobs.get(db,key.ownerId,key.jobId));
   if(job.desired==='stopped' && job.execution.kind==='stopped')break;
   assert.ok(Date.now()<deadline,'Actual Source capture preserves owner Stop');await delay(50);
  }
  assert.equal((await store.transaction(db=>jobs.receipt(db,key.ownerId,key.jobId,owned.stopCommandId))).outcome.kind,'applied');
  const progress=JSON.parse(await readFile(progressFile,'utf8'));
  for(const selected of owned.selected){
   const job=await store.transaction(db=>jobs.get(db,selected.ownerId,selected.jobId));assert.equal(job.desired,selected.kind);
   assert.equal(progress[selected.jobId].requests,selected.kind==='running'?3:selected.kind==='paused'?2:1);
  }
  assert.equal(Number((await pool.query('SELECT count(*) FROM birbcrew_ts.job_execution_slots WHERE job_id=$1',[key.jobId])).rows[0].count),0);
  assert.equal(Number((await pool.query('SELECT count(*) FROM birbcrew_ts.job_operations WHERE job_id=$1 AND physical_start_nonce IS NOT NULL',[key.jobId])).rows[0].count),0);
  const backends=await openCodingBackends(coding);
  assert.equal((await backends.runtime.inventory()).registry.attempts.some(attempt=>attempt.jobId===key.jobId),false);
  await nativeReaped(owned.stopNative);
  const evidence=JSON.parse(await readFile('/opt/crew-owned-proof/source-workload-evidence.json','utf8'));
  await publish('/opt/crew-owned-proof/source-workload-evidence.json',{...evidence,activeStop:'passed',
   ownerStopPreserved:true,actualNativeStopThroughInstalledCaptureUnit:true,stopNativeChildReaped:true});
 }else if(mode==='worker'){
  assert.equal(process.getuid(),2002);assert.equal(process.getgid(),2002);
  const {fauxProvider,fauxAssistantMessage,fauxToolCall,contentText,createAssistantMessageEventStream,
   createProvider,InMemoryCredentialStore,InMemoryModelsStore}=await load('node_modules/@earendil-works/pi-ai/dist/index.js');
  const {ModelRuntime}=await load('node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const model={...fauxProvider({api:'crew-source-maintenance-fixture'}).getModel(),contextWindow:4_000_000};
  const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),
   modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
  const progress=await readFile(progressFile,'utf8').then(JSON.parse,error=>{if(error.code==='ENOENT')return {};throw error;});
  let publication=Promise.resolve(),failure;
  const save=()=>{const value=structuredClone(progress);publication=publication.then(()=>publish(progressFile,value));return publication;};
  const stream=(_model,context)=>{
   const out=createAssistantMessageEventStream();
   const owner=context.messages.findLast(message=>message.role==='user' && contentText(message.content).startsWith('Owned Source maintenance '));
   assert.ok(owner);const prompt=contentText(owner.content),jobId=prompt.split(' ')[4];
   assert.match(jobId,/^[a-f0-9-]{36}$/);
   const current=progress[jobId]??={requests:0,held:false,emitted:false};current.requests++;assert.ok(current.requests<=3);
   const prelude=!prompt.includes(' stopped '),acked=context.messages.find(message=>message.role==='toolResult' && message.toolCallId==='source-acked-'+jobId);
   if(acked){assert.equal(acked.isError,false);assert.equal(JSON.parse(contentText(acked.content)).stdout.text,'source_acked');}
   const result=context.messages.find(message=>message.role==='toolResult' && message.toolCallId==='source-never-start-'+jobId);
   let message;
   if(prelude&&!acked){assert.equal(current.requests,1);message=fauxAssistantMessage([fauxToolCall('run_command',
    {command:'printf source_once >> source-acked-effects; printf source_acked',purpose:'test'},{id:'source-acked-'+jobId})],{stopReason:'toolUse'});}
   else if(result){assert.equal(result.isError,true);message=fauxAssistantMessage('Retain the workspace unchanged after the maintenance interruption.');}
   else {assert.equal(current.requests,prelude?2:1,'No new proposal without reconciliation of its first result');message=fauxAssistantMessage([fauxToolCall('run_command',
    {command:'printf unexpected > source-maintenance-should-not-exist',purpose:'test'}, {id:'source-never-start-'+jobId})],{stopReason:'toolUse'});}
   out.push({type:'start',partial:fauxAssistantMessage('')});
   const emit=()=>out.push({type:'done',reason:message.stopReason==='toolUse'?'toolUse':'stop',
    message:{...message,api:model.api,provider:model.provider,model:model.id}});
   if(result||prelude&&!acked){void save().then(emit);return out;}
   current.held=true;void (async()=>{
    await save();
    const deadline=Date.now()+120000;
    while(!(await pool.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held'")).rowCount){
     assert.ok(Date.now()<deadline,'Actual Source hold must arrive');await delay(50);
    }
    current.held=false;current.emitted=true;await save();emit();
   })().catch(error=>{failure??=error;stop.abort();});
   return out;
  };
  modelRuntime.registerNativeProvider(createProvider({id:model.provider,models:[model],
   auth:{apiKey:{name:'Offline Source fixture',resolve:async()=>({auth:{}})}},api:{stream,streamSimple:stream}}));
  const backends=await openCodingBackends(coding);
  const controller=new JobController({installationId:coding.installationId,directory:coding.directory,helper:coding.helper},
   { history: backends.broker.history,store,runtime:backends.runtime,effects:backends.effects,profile:async()=>({model,modelRuntime,instructions:'Propose tools only; the host owns dispatch.'})});
  const stop=new AbortController();const shutdown=()=>stop.abort();process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
  const loops=new Map();
  async function runJob(key){
   while(!stop.signal.aborted){
    try{await controller.tick({ownerId:key.ownerId,jobId:key.jobId},{signal:stop.signal,heartbeat(){}});}
    catch(error){
     if(stop.signal.aborted)return;
     // Production Temporal retries this same durable claim after a backend
     // refusal. This owned loop also reconciles it on the next tick.
     if(!(error instanceof EffectsRefused))throw error;
     await delay(1000,undefined,{signal:stop.signal}).catch(error=>{if(!stop.signal.aborted)throw error;});
    }
    if(!stop.signal.aborted)await delay(100,undefined,{signal:stop.signal}).catch(error=>{if(!stop.signal.aborted)throw error;});
   }
  }
  try{
   while(!stop.signal.aborted){
    const {selected}=JSON.parse(await readFile(configuration,'utf8'));
    for(const key of selected){
     const existing=loops.get(key.jobId);
     if(existing){assert.equal(existing.ownerId,key.ownerId);continue;}
     const work=runJob(key).catch(error=>{failure??=error;stop.abort();});
     loops.set(key.jobId,{ownerId:key.ownerId,work});
    }
    if(!stop.signal.aborted)await delay(100,undefined,{signal:stop.signal}).catch(error=>{if(!stop.signal.aborted)throw error;});
   }
   if(failure)throw failure;
  }finally{
   stop.abort();await Promise.all([...loops.values()].map(loop=>loop.work));await publication;
   process.removeListener('SIGTERM',shutdown);process.removeListener('SIGINT',shutdown);
  }
 }else throw new Error('Use prepare, pause, check, stop-before, stop-check or worker');
}finally{await pool.end();}
