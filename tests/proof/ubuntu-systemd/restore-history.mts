/** Closed-target history binding using restored SQL and native imports. The
 * live path uses the external authority after the host closes the Source. */
import assert from 'node:assert/strict';
import {configureAuthorityFixture} from './authority-configuration.mts';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod,chown,lstat,open,readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {Pool} from 'pg';
import {z} from 'zod';
import {canonicalDigest} from '../../../src/service/canonical-json.ts';
import {InstallationRecovery,readRecoveryManifest} from '../../../src/service/recovery.ts';
import {FileRecoveryFence} from '../../../src/service/recovery-fence.ts';
import {jobBrokerConfiguration,jobBrokerPolicyDigest} from '../../../src/service/job-broker-configuration.ts';
import {jobRuntimeConfiguration,jobRuntimePolicyDigest} from '../../../src/service/job-runtime-service.ts';
import {brokerRegistryIdentity} from '../../../src/service/job-broker-process-contract.ts';
import {runtimeRegistry} from '../../../src/service/job-runtime-contract.ts';
import {restoredAuthorityImport} from '../../../src/service/job-authority-import-contract.ts';

const base='/opt/crew-owned-proof',operationId=z.uuid().parse(process.argv[2]);
const root='/var/lib/crew/restore/'+operationId;
const deployment=z.object({release:z.string(),runtime:z.string()}).parse(JSON.parse(await readFile('/var/lib/crew/deployment.json','utf8')));
assert.equal(fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,''),deployment.release);
const manifest=await readRecoveryManifest(root+'/raw');
const request=z.object({postgres:z.object({port:z.number()}),manifestSha256:z.string()}).parse(JSON.parse(await readFile(base+'/restore-request.json','utf8')));
const transfer=z.object({kind:z.literal('live').optional(),postgres:z.object({application:z.string().regex(/^[a-z][a-z0-9_]{0,62}$/)}),
 bootId:z.uuid(),jobs:z.array(z.object({jobId:z.uuid()})).optional()}).parse(JSON.parse(await readFile(base+'/restore-transfer.json','utf8')));
const live=transfer.kind==='live',phase=z.enum(['before-fence','bind']).parse(process.argv[3]??'bind');
assert(live||phase==='bind');
const pool=new Pool({host:'/run/postgresql',user:'root',database:transfer.postgres.application});
const fenceDirectory=live?'/recovery-authority/fence':'/var/lib/crew/owned-history-binding-fence';
const fence=new FileRecoveryFence(fenceDirectory),recovery=new InstallationRecovery(pool,fence);
const pins={applicationCommit:manifest.applicationCommit,lockfileSha256:manifest.lockfileSha256,
 temporal:manifest.temporal,logicalNativeRoot:manifest.logicalNativeRoot};
const helper=deployment.release+'/deploy/vm/restore-target.py';
const operatorPath='/etc/crew/owned-history-binding-operator.mjs';
const bindCommand=['/usr/bin/python3',helper,'--request',base+'/restore-request.json','--bind-history','--operator',operatorPath];
const sourceDirectory=root+'/history';
async function originalFiles(directory:string):Promise<Array<unknown>> {
 const entries:Array<unknown>=[];
 for(const name of (await readdir(directory)).sort()){
  const path=join(directory,name),info=await lstat(path,{bigint:true});
  const metadata={path,device:String(info.dev),inode:String(info.ino),uid:String(info.uid),gid:String(info.gid),mode:String(info.mode),
   mtime:String(info.mtimeNs),ctime:String(info.ctimeNs)};
  if(info.isDirectory())entries.push(metadata,...await originalFiles(path));
  else {
   assert(info.isFile());const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NOATIME);
   try{entries.push({...metadata,digest:canonicalDigest((await file.readFile()).toString('base64'))});}finally{await file.close();}
  }
 }
 return entries;
}
async function executeBind(success:boolean){
 const result=spawnSync(bindCommand[0],bindCommand.slice(1),{encoding:'utf8',timeout:60000});
 assert.equal(result.status===0,success,result.stderr);
 if(success)return z.object({status:z.literal('bound'),historyBound:z.literal(true),generation:z.uuid(),acceptanceKey:z.string()}).parse(JSON.parse(result.stdout));
 assert.equal((await recovery.acceptedRestore())?.record.history.kind,'unbound');
}
async function run(){try{
 if(!live)await configureAuthorityFixture();
 else if(phase==='before-fence')execFileSync(deployment.runtime+'/node',
  [deployment.release+'/tests/proof/ubuntu-systemd/restore-services.mjs','configure'],{timeout:120000});
 const originals=await originalFiles(sourceDirectory);
 const sourceBroker=brokerRegistryIdentity.parse(JSON.parse(await readFile(sourceDirectory+'/broker/broker-instance.json','utf8')));
 const sourceRuntime=runtimeRegistry.parse(JSON.parse(await readFile(sourceDirectory+'/runtime/runtime.json','utf8')));
 const configurationPath='/etc/crew/broker.json';
 const previous=jobBrokerConfiguration.parse(JSON.parse(await readFile(configurationPath,'utf8')));
 const sqlUrl=new URL(previous.databaseUrl);sqlUrl.hostname='127.0.0.1';sqlUrl.port=String(request.postgres.port);sqlUrl.pathname='/'+transfer.postgres.application;
 const broker=jobBrokerConfiguration.parse({...previous,instanceId:live?previous.instanceId:randomUUID(),databaseUrl:sqlUrl.href,
  history:{restoreOperationId:operationId,brokerRootId:'broker',runtimeRootId:'runtime'}});
 const target={installationId:broker.installationId,instanceId:broker.instanceId,policyDigest:jobBrokerPolicyDigest(broker)};
 const oldRuntime=jobRuntimeConfiguration.parse(JSON.parse(await readFile('/etc/crew/runtime.json','utf8')));assert.equal(oldRuntime.version,3);
 const runtime=jobRuntimeConfiguration.parse({...oldRuntime,version:3,checkout:{broker:{...oldRuntime.checkout.broker,identity:target}}});
 assert.equal(runtime.version,3);
 await writeFile(configurationPath,JSON.stringify(broker));await chmod(configurationPath,0o600);
 await writeFile('/etc/crew/runtime.json',JSON.stringify(runtime));await chmod('/etc/crew/runtime.json',0o640);
 await chown('/etc/crew/runtime.json',0,runtime.api.executionGid);
 if(live){
  const observed=await fence.observeOwnership(manifest.installation);
  assert.equal(observed.instance,manifest.sourceInstance);
  if(phase==='before-fence'){
   assert.equal(observed.phase,'active');
   await assert.rejects(recovery.acceptRestore(root+'/raw',pins,target.instanceId),/Restore overlap or source not held/);
   assert.equal(await recovery.acceptedRestore(),null);
   assert.equal((await recovery.status()).control.phase,'frozen');
   assert.deepEqual(await fence.observeOwnership(manifest.installation),observed);
   await writeFile(base+'/live-before-fence.json',JSON.stringify({targetAcceptanceRefused:true,sourceStillOwnsAuthority:true,targetHeld:true}));
   return;
  }
  const physical=z.object({sourceInstance:z.uuid(),generation:z.uuid(),bootId:z.uuid(),noDedicatedAccountProcesses:z.literal(true),
   apisPreviouslyResponsiveNowUnavailable:z.literal(true),oldSqlStillActive:z.literal(true),kernelStillReachable:z.literal(true)})
   .parse(JSON.parse(await readFile(base+'/source-physical-fence.json','utf8')));
  assert.equal(physical.sourceInstance,manifest.sourceInstance);assert.equal(physical.generation,manifest.generation);assert.equal(physical.bootId,transfer.bootId);
  await fence.selectRestoreGeneration({expected:observed,generation:manifest.generation});
 }else{
  await fence.initialize(manifest.installation,manifest.sourceInstance);
  await fence.hold(manifest.installation,manifest.sourceInstance,manifest.generation);
  await fence.seal(manifest.installation,manifest.sourceInstance,manifest.generation);
 }
 await recovery.acceptRestore(root+'/raw',pins,target.instanceId);
 const accepted=await recovery.acceptedRestore();assert(accepted);assert.equal(accepted.record.history.kind,'unbound');
 assert.equal(accepted.record.transfer.sqlFloors.length,live?transfer.jobs?.length:1);
 if(live)assert.deepEqual(accepted.record.transfer.sqlFloors.map(value=>value.jobId).sort(),transfer.jobs?.map(value=>value.jobId).sort());
 const restoration=restoredAuthorityImport.parse({version:1,installationId:manifest.installation,generation:manifest.generation,
  manifestSha256:request.manifestSha256,epoch:accepted.record.transfer.epoch,sourceBroker,targetBroker:target,
  sourceRuntimePolicyDigest:sourceRuntime.policyDigest,targetRuntimePolicyDigest:jobRuntimePolicyDigest(runtime),floors:accepted.record.transfer.sqlFloors});
 const releaseUrl=pathToFileURL(deployment.release+'/src/service/');
 const module=`import {createRequire} from 'node:module';
import {InstallationRecovery} from ${JSON.stringify(new URL('recovery.ts',releaseUrl).href)};
import {FileRecoveryFence} from ${JSON.stringify(new URL('recovery-fence.ts',releaseUrl).href)};
const {Pool}=createRequire(${JSON.stringify(deployment.release+'/package.json')})('pg');
const pool=new Pool({host:'/run/postgresql',user:'root',database:${JSON.stringify(transfer.postgres.application)}});
const refuse=async()=>{throw new Error('No activation in this qualification');};
export const operator={recovery:new InstallationRecovery(pool,new FileRecoveryFence(${JSON.stringify(fenceDirectory)})),
pins:${JSON.stringify(pins)},hooks:{quiesce:refuse,snapshot:refuse,reconcile:refuse},close:()=>pool.end()};\n`;
 await writeFile(operatorPath,module,{mode:0o600,flag:'wx'});
 // Before either producer import, no current authority can be bound.
 await executeBind(false);
 for(const backend of ['broker','runtime']){
  const directory=backend==='broker'?broker.directory:runtime.directory;
  const state=backend==='broker'?{...target,directory}:{directory,installationId:manifest.installation,policyDigest:jobRuntimePolicyDigest(runtime),protocolVersion:4};
  const task={version:1,backend,state,restoration,...(backend==='runtime'?{executionUid:runtime.api.executionUid}:{})};
  const path=base+'/history-import-'+backend+'.json';await writeFile(path,JSON.stringify(task),{mode:0o640,flag:'wx'});await chown(path,0,2101);await chmod(path,0o640);
  const command=[deployment.runtime+'/'+(backend==='broker'?'job-broker-service-launch':'job-runtime-launch'),directory,deployment.runtime+'/node',deployment.release+'/src/service/job-authority-import.ts',path];
  if(backend==='runtime')command.unshift('runuser','--user','crew-execution','--');
  const result=JSON.parse(execFileSync(command[0],command.slice(1),{encoding:'utf8',timeout:60000}));
  assert.equal(result.status,'imported');assert.equal(result.digest,canonicalDigest(restoration));
  if(backend==='broker')await executeBind(false);
 }
 // A protected configuration selecting another operation cannot bind these files.
 await writeFile(configurationPath,JSON.stringify({...broker,history:{...broker.history,restoreOperationId:randomUUID()}}));
 await executeBind(false);await writeFile(configurationPath,JSON.stringify(broker));
 // A separate process owns the actual broker singleton lock, so the operator
 // must refuse before SQL mutation. The Python parent releases only its own FD.
 const concurrent=spawnSync('/usr/bin/python3',['-c',
  'import fcntl,os,subprocess,sys; f=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB); r=subprocess.run(sys.argv[2:],capture_output=True); sys.exit(0 if r.returncode else 1)',
  broker.directory,...bindCommand],{encoding:'utf8',timeout:60000});
 assert.equal(concurrent.status,0,concurrent.stderr);assert.equal((await recovery.acceptedRestore())?.record.history.kind,'unbound');
 const currentBefore=await originalFiles(broker.directory),runtimeBefore=await originalFiles(runtime.directory);
 // The helper commits and exits successfully; discard its receipt, then retry
 // with a new process against the persisted SQL and original journals.
 await executeBind(true);
 const bound=await recovery.acceptedRestore();assert(bound);assert.equal(bound.record.history.kind,'bound');
 const receipt=await executeBind(true);assert(receipt);assert.equal(receipt.acceptanceKey,bound.key);
 assert.deepEqual(await recovery.acceptedRestore(),bound);
 assert.deepEqual(await originalFiles(sourceDirectory),originals);
 assert.deepEqual(await originalFiles(broker.directory),currentBefore);assert.deepEqual(await originalFiles(runtime.directory),runtimeBefore);
 assert.equal((await recovery.status()).control.phase,'restored');
 await writeFile(base+'/restore-history-evidence.json',JSON.stringify({actualRestoredSqlFloors:true,actualRootAndRuntimeUidImports:true,
  incompleteImportsAndWrongSelectorRefused:true,actualSingletonLockConflictRefused:true,committedReplyLostAndReplayPreserved:true,
  sourceHistoryAndCurrentJournalsUnchanged:true,historyBoundWhileTargetHeld:true,
  scope:'closed_target_history_binding',fence:live?'shared_external_posix':'controlled_local_fixture_only',
  physicalSourceFencingAndActivation:live?'source_closed_by_host_target_activation_not_exercised':'not_exercised'}));
 console.log(JSON.stringify({historyBound:true,scope:'closed_target_history_binding'}));
}finally{await pool.end();}}
await run();
