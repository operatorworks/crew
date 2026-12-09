/** Owned restored backend/startup journey. No live provider or GitHub endpoint. */
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,chown,copyFile,link,lstat,mkdir,open,readFile,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

assert.equal(process.getuid(),0);
const resolvedRemote=process.argv[2]==='start-resolved';
const base='/opt/crew-owned-proof',deployment=JSON.parse(await readFile('/var/lib/crew/deployment.json','utf8'));
const {release,runtime}=deployment,load=path=>import(pathToFileURL(join(release,path)).href);
const {default:pg}=await load('node_modules/pg/lib/index.js');
const {workspaceAllocatorConfig,workspaceAllocatorPolicyDigest}=await load('src/service/job-workspace-allocation.ts');
const {jobBrokerConfiguration,jobBrokerPolicyDigest}=await load('src/service/job-broker-configuration.ts');
const {jobRuntimeConfiguration,jobRuntimePolicyDigest}=await load('src/service/job-runtime-service.ts');
const {JobBrokerClient}=await load('src/service/job-broker-client.ts');
const {JobRuntimeClient}=await load('src/service/job-runtime-client.ts');
const {InstallationMaintenance}=await load('src/service/installation-maintenance.ts');
const {InstallationRecovery}=await load('src/service/recovery.ts');
const {FileRecoveryFence}=await load('src/service/recovery-fence.ts');
const {JobOperations}=await load('src/service/job-operations.ts');
const {MemberStore}=await load('src/service/store.ts');
const {canonicalDigest}=await load('src/service/canonical-json.ts');
const transfer=JSON.parse(await readFile(base+'/restore-transfer.json','utf8'));
const prepared=JSON.parse(await readFile(base+'/live-target-prepared.json','utf8'));
const operation='/var/lib/crew/restore/'+prepared.operationId;
const pool=new pg.Pool({host:'/run/postgresql',user:'root',database:transfer.postgres.application,max:5,statement_timeout:15000});
const execute=promisify(execFile);
async function command(program,args,timeout=120000){
 const result=await execute(program,args,{timeout,maxBuffer:1024*1024,
  env:{PATH:'/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C.UTF-8'}});return result.stdout.trim();
}
async function json(path,value,mode=0o600){await writeFile(path,JSON.stringify(value)+'\n',{mode,flag:'wx',flush:true});await chmod(path,mode);}
async function until(check,label){const deadline=Date.now()+120000;while(true){
 try{if(await check())return;}catch(error){if(Date.now()>=deadline)throw error;}
 assert.ok(Date.now()<deadline,label);await delay(100);
}}
async function seeds(){
 for(const seed of transfer.workspaceSeeds){
  const info=await lstat(seed.path,{bigint:true});assert.equal(String(info.ino),seed.inode);
  assert.equal(Number(info.uid),seed.uid);assert.equal(Number(info.gid),seed.gid);
  assert.equal(createHash('sha256').update(await readFile(seed.path)).digest('hex'),seed.sha256);
  await assert.rejects(lstat(join(transfer.allocatorPolicy.pool.path,seed.jobId,'workspace/source-maintenance-should-not-exist')),{code:'ENOENT'});
 }
}
async function sourceResults(broker){
 const store=new MemberStore(pool),operations=new JobOperations();assert.equal(transfer.sourceCommands.length,2);
 for(const saved of transfer.sourceCommands){
  const operation=await store.transaction(db=>operations.get(db,{ownerId:saved.ownerId,operationId:saved.operationId}));
  assert.equal(operation.jobId,saved.jobId);assert.equal(operation.generation,saved.generation);
  assert.equal(operation.delivered,true);assert.equal(canonicalDigest(operation.state),saved.stateDigest);
  const finalized=await store.transaction(db=>operations.finalizedResult(db,{ownerId:saved.ownerId,jobId:saved.jobId,
   generation:saved.generation,operationId:saved.operationId}));
  assert.equal(finalized.kind,'physically_retired');assert.equal(canonicalDigest(finalized),saved.finalizedDigest);
  const original=await broker.history.operation(saved.target);assert.equal(original.kind,'restored');
  assert.equal(original.source.generation,transfer.generation);assert.equal(original.source.sourceBroker.instanceId,transfer.sourceInstance);
  assert.equal(canonicalDigest(original.observation),canonicalDigest(finalized.observation));
  assert.deepEqual(await broker.history.operation(saved.target),original);
 }
}
try{
 if(process.argv[2]==='configure'){
  assert.equal((await pool.query('SELECT phase FROM birbcrew_ts.recovery_control')).rows[0].phase,'frozen');
  const appPassword=randomUUID().replaceAll('-',''),temporalPassword=randomUUID().replaceAll('-','');
  // Controlled hex only; the protocol carries these values, never argv or logs.
  await pool.query("ALTER ROLE crew_live_app PASSWORD '"+appPassword+"'");
  await pool.query("ALTER ROLE crew_temporal PASSWORD '"+temporalPassword+"'");
  const databaseUrl='postgres://crew_live_app:'+appPassword+'@127.0.0.1:5432/'+transfer.postgres.application;
  const allocator=workspaceAllocatorConfig.parse({...transfer.allocatorPolicy,databaseUrl});
  assert.equal(allocator.pool.device,String((await lstat(allocator.pool.path)).dev));
  const registry=JSON.parse(await readFile(allocator.stateDirectory+'/registry.json','utf8'));
  assert.equal(registry.policyDigest,workspaceAllocatorPolicyDigest(allocator));
  await json('/etc/crew/workspaces.json',allocator);
  const workspaces={socket:'/run/crew-workspace/allocator.sock',poolPath:allocator.pool.path,poolUuid:allocator.pool.uuid,
   device:allocator.pool.device,policyDigest:workspaceAllocatorPolicyDigest(allocator),executionGid:allocator.execution.gid,
   writableUid:allocator.execution.writableUid,writableGid:allocator.execution.writableGid};
  const credential='/var/lib/crew/github/owned-restored-hosts.yml';
  await writeFile(credential,'github.com:\n  user: fixture\n  oauth_token: owned_restored_fixture_never_use_live_123456\n',{mode:0o600,flag:'wx'});
  await chown(credential,2008,2008);
  await mkdir('/etc/crew/public/git-hooks',{mode:0o755});
  await copyFile(runtime+'/job-git-push-guard','/etc/crew/public/git-hooks/pre-push');await chmod('/etc/crew/public/git-hooks/pre-push',0o555);
  await command('/usr/bin/systemd-tmpfiles',['--create','/usr/lib/tmpfiles.d/crew-broker-scopes.conf']);
  const broker=jobBrokerConfiguration.parse({version:1,installationId:deployment.installationId,instanceId:randomUUID(),
   directory:'/var/lib/crew/broker',databaseUrl,executionUid:2001,clientUids:[2002],workspaces,
   history:{restoreOperationId:prepared.operationId,brokerRootId:'broker',runtimeRootId:'runtime'},
   credentials:{credentialUid:2007,github:{kind:'gh_hosts_file',path:credential,ownerUid:2008,account:'fixture'},ssh:null},
   dispatch:{cgroupRoot:'/sys/fs/cgroup/crew-broker',credentialUid:2007,credentialGid:2007,launcher:runtime+'/job-broker-launch',
    node:runtime+'/node',worker:release+'/src/service/job-broker-worker.ts',readWorker:release+'/src/service/job-push-read-worker.ts',
    watchWorker:release+'/src/service/job-watch-worker.ts',programs:{credentialHelper:runtime+'/job-git-credential',hooksDirectory:'/etc/crew/public/git-hooks'}},
   api:{socket:'/run/crew-broker/broker.sock',clientGid:2102}});
  const brokerApi={...broker.api,identity:{installationId:broker.installationId,instanceId:broker.instanceId,policyDigest:jobBrokerPolicyDigest(broker)}};
  const images=JSON.parse(await readFile(base+'/live-images.json','utf8'));
  const configuration=jobRuntimeConfiguration.parse({version:3,installationId:deployment.installationId,directory:'/var/lib/crew/runtime-state',
   docker:{socket:'/run/user/2001/docker.sock',imageId:images.tools},workspaces,clientUids:[2002],
   api:{socket:'/run/crew-runtime/runtime.sock',executionUid:2001,executionGid:2001,clientGid:2101},
   egress:{imageId:images.proxy,namespace:{rootlessDirectory:runtime.slice(0,-4),helper:runtime+'/job-network-guard',home:'/var/lib/crew/execution'},
    ipv4Prefix:'10.240',ipv6Prefix:'fd69:7:6372',dns:'10.240.255.12',controls:['8.8.8.8','2606:4700:4700::1111']},checkout:{broker:brokerApi}});
  await json('/etc/crew/broker.json',broker);await json('/etc/crew/runtime.json',configuration,0o640);await chown('/etc/crew/runtime.json',0,2001);
  await json('/etc/crew/coding.json',{version:1,installationId:deployment.installationId,directory:'/var/lib/crew/worker/jobs',
   helper:runtime+'/job-worker-lock',runtime:configuration.api,broker:brokerApi,go:{account:'owned-source',models:[]}});
  for(const service of ['coding','gateway'])await writeFile('/etc/crew/'+service+'.env','BIRBCREW_DATABASE_URL='+databaseUrl+'\n',{mode:0o600,flag:'wx'});
  await json('/etc/crew/gateway.json',{mode:'devices',port:8080});
  await json('/etc/crew/temporal-postgres.json',{version:1,port:5432,user:'crew_temporal',password:temporalPassword,
   persistenceDatabase:transfer.postgres.persistence,visibilityDatabase:transfer.postgres.visibility});
  await json('/etc/crew/public/source-workload.json',{selected:transfer.jobs},0o644);
  await mkdir('/etc/systemd/system/crew-coding.service.d',{mode:0o755,recursive:true});
  await writeFile('/etc/systemd/system/crew-coding.service.d/owned-restored-workload.conf',
   '[Service]\nExecStart=\nExecStart='+runtime+'/node '+release+'/tests/proof/ubuntu-systemd/source-workload.mjs worker\n',{mode:0o644,flag:'wx'});
  await json(base+'/restored-services-configured.json',{registryId:registry.stateId,allocatorPolicyDigest:registry.policyDigest,
   targetInstance:broker.instanceId,actualImages:images,independentCredentials:true});
  await seeds();console.log(JSON.stringify({realRestoredServiceConfiguration:true,consumersHeld:true}));
 }else if(process.argv[2]==='start'||resolvedRemote){
  const recovery=new InstallationRecovery(pool,new FileRecoveryFence('/recovery-authority/fence'));
  const accepted=await recovery.acceptedRestore();assert(accepted);assert.equal(accepted.record.history.kind,'bound');
  assert.equal((await recovery.status()).control.phase,'active');
  const maintenance=new InstallationMaintenance(pool),held=await maintenance.status();assert.equal(held.phase,'held');
  const broker=jobBrokerConfiguration.parse(JSON.parse(await readFile('/etc/crew/broker.json','utf8')));
  const runtimeConfig=jobRuntimeConfiguration.parse(JSON.parse(await readFile('/etc/crew/runtime.json','utf8')));
  const coding=JSON.parse(await readFile('/etc/crew/coding.json','utf8'));
  assert.equal(accepted.record.transfer.targetInstance,broker.instanceId);
  assert.equal(coding.broker.identity.policyDigest,jobBrokerPolicyDigest(broker));
  const inhibitPath='/var/lib/crew/backup-capture/inhibit',released=operation+'/inhibit.released';
  const exists=async path=>lstat(path).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  const inhibit=await exists(inhibitPath);
  // Retain the exact inhibit as a private operator receipt, exclusively. Global
  // admission remains held while the actual backend units are brought up.
  if(!await exists(released)){
    assert(inhibit);
    assert.equal(JSON.parse(await readFile(inhibitPath,'utf8')).operationId,prepared.operationId);
    await link(inhibitPath,released);
  }
  const receipt=await lstat(released);
  assert(receipt.isFile()&&receipt.uid===0&&(receipt.mode&0o7777)===0o600);
  assert.equal(JSON.parse(await readFile(released,'utf8')).operationId,prepared.operationId);
  if(inhibit)assert(inhibit.dev===receipt.dev&&inhibit.ino===receipt.ino);
  const directory=await open(operation,'r');try{await directory.sync();}finally{await directory.close();}
  if(inhibit)await unlink(inhibitPath);
  const parent=await open('/var/lib/crew/backup-capture','r');try{await parent.sync();}finally{await parent.close();}
  await command('/usr/bin/systemctl',['daemon-reload']);
  await command('/usr/bin/systemctl',['start','crew-workspace-filesystem.service']);
  await command('/usr/bin/python3',[release+'/deploy/vm/rootless.py','--subuid-start','1048576','--subgid-start','1048576','--apply']);
  await command('/usr/bin/systemctl',['start','crew-workspace-allocator.service','crew-broker.service','crew-runtime.service','crew-temporal.service']);
  const brokerClient=new JobBrokerClient(coding.broker),runtimeClient=new JobRuntimeClient(coding.runtime);
  await until(async()=>{await brokerClient.inventory();await runtimeClient.inventory();return true;},'Restored private backends ready');
  await sourceResults(brokerClient);
  assert.equal((await runtimeClient.inventory()).registry.policyDigest,jobRuntimePolicyDigest(runtimeConfig));
  const configured=JSON.parse(await readFile(base+'/restored-services-configured.json','utf8'));
  const registry=JSON.parse(await readFile('/var/lib/crew/workspace-state/registry.json','utf8'));
  assert.equal(registry.stateId,configured.registryId);assert.equal(registry.policyDigest,configured.allocatorPolicyDigest);
  await command('/usr/bin/systemctl',['start','crew-gateway.service','crew-coding.service']);
  const owner=JSON.parse(await readFile(base+'/restored-owner.json','utf8'));
  const prior=JSON.parse(await readFile(base+'/restored-auth-fixture.json','utf8'));
  await until(async()=>{const result=await fetch('http://127.0.0.1:8080/v1/devices',{headers:{Authorization:owner.header}});
   await result.arrayBuffer();return result.status===200;},'Actual restored gateway and fresh owner');
  const rejected=await fetch('http://127.0.0.1:8080/v1/devices',{headers:{Authorization:prior.header}});
  await rejected.arrayBuffer();assert.equal(rejected.status,401);
  const progressFile='/var/lib/crew/worker/jobs/source-workload-progress.json';
  const before=JSON.parse(await readFile(progressFile,'utf8'));await delay(1000);
  assert.deepEqual(JSON.parse(await readFile(progressFile,'utf8')),before,'Held admission must not start inference');
  await maintenance.release(held.holdId);
  if(resolvedRemote){
   const remote=JSON.parse(await readFile(base+'/post-rpo-remote.json','utf8'));
   const member=(await pool.query('SELECT member_id FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[remote.retainedJob])).rows[0].member_id;
   const refused=await fetch('http://127.0.0.1:8080/v1/members/'+member+'/jobs',{method:'POST',
    headers:{Authorization:owner.header,'Content-Type':'application/json'},
    body:JSON.stringify({jobId:remote.lostJob,commandId:randomUUID(),title:'Reserved lost identity',text:'Must not reuse remote work'})});
   assert.equal(refused.status,409);assert.equal((await refused.json()).error,'command_conflict');
  }
  await until(async()=>{
   const progress=JSON.parse(await readFile(progressFile,'utf8'));
   if(!transfer.jobs.every(job=>progress[job.jobId].requests===(job.kind==='running'?3:2)))return false;
   const running=transfer.jobs.find(job=>job.kind==='running');assert(running);
   const {rows}=await pool.query(`SELECT event FROM birbcrew_ts.job_events WHERE job_id=$1 AND event->'payload'->>'kind'='message'
      AND event->'payload'->>'text'=$2 AND event->>'provenance'='model'`,
      [running.jobId,'Retain the workspace unchanged after the maintenance interruption.']);
   assert.ok(rows.length<=1);return rows.length===1;
  },'Only the reconciled running Native job resumes');
  await seeds();
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.coding_jobs')).rows[0].n,2);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE physical_start_nonce IS NOT NULL')).rows[0].n,0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE native_call_id LIKE 'source-acked-%' AND state->>'kind'='completed'")).rows[0].n,2);
  await sourceResults(brokerClient);
  assert.equal((await runtimeClient.inventory()).registry.attempts.length,0);
  assert.equal((await brokerClient.inventory()).registry.attempts.length,0);
  for(const job of transfer.jobs){
   const current=(await pool.query('SELECT state FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[job.jobId])).rows[0].state;
   if(resolvedRemote&&job.kind==='paused'){
    assert.equal(current.desired,'stopped');assert.equal(current.execution.kind,'stopped');
   }else{
    assert.equal(current.desired,job.kind);assert.notEqual(current.execution.kind,'recovery_required');
   }
  }
  for(const unit of ['crew-caddy.service','crew-notifications.service']){
   assert.equal(await command('/usr/bin/systemctl',['show',unit,'--property=ActiveState','--value']),'inactive');
  }
  await json(base+'/restored-services-evidence.json',{actualAllocatorBrokerRuntimeTemporalGatewayAndWorker:true,
   originalAllocatorRegistryAndPolicyPreserved:true,realImagesAndNewCredentials:true,heldAdmissionStartedNoInference:true,
   reconciledRunningJobResumedOnce:true,ownerPausePreserved:!resolvedRemote,operatorStoppedAffectedJob:resolvedRemote,lostJobIdAdmissionRefused:resolvedRemote,unknownCommandNotReplayed:true,
   actualUncommittedWorkspaceBytesAndInode:true,actualAcknowledgedSourceResultsAndSelectedHistory:true,actualGatewayRejectsOldBearerAndAcceptsRepairedOwner:true,
   publicEdgeAndPushDeliveryClosed:true,scope:resolvedRemote?'owned_remote_resolved_services':'owned_no_remote_restored_services',postRpoRemoteReconciliation:resolvedRemote?'retained_remote_stopped_jobs':'not_exercised'});
  console.log(JSON.stringify({actualRestoredServices:true,reconciledNativeResumed:true,publicEdgeClosed:true}));
 }else throw new Error('Use configure or start');
}finally{await pool.end();}
