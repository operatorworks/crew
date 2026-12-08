import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {readFileSync,writeFileSync,statSync,mkdirSync,readlinkSync,rmSync} from 'node:fs';
import {withReferenceCaptureLock,describeReferenceHost} from '../../../src/service/reference-capture-host.ts';
const root='/opt/crew-owned-proof/authority-programs',deployment=z.object({installationId:z.uuid(),runtime:z.string(),release:z.string()})
 .parse(JSON.parse(readFileSync('/var/lib/crew/deployment.json','utf8')));
const configFile=root+'/config.json',runFile=root+'/request.json',foreignFile=root+'/foreign.json';
// Explicit owned proof overlay changes only the helper's staging path. It
// never overwrites an immutable installed release or relabels its source SHA.
const dropin='/etc/systemd/system/crew-workspace-filesystem.service.d/owned-proof.conf';
writeFileSync(dropin,'[Service]\nExecStart=\nExecStart=/usr/bin/python3 '+root+'/deploy/vm/workspace-filesystem.py mount --plan /etc/crew/public/workspace-filesystem.json --apply\nExecStop=\nExecStop=/usr/bin/python3 '+root+'/deploy/vm/workspace-filesystem.py unmount --plan /etc/crew/public/workspace-filesystem.json --apply\n',{mode:0o644});
// This fixture qualifies PID1 cleanup-unit control, not the SQL/model drainer.
// Keep the real account, credentials, restrictions and environment-file path.
writeFileSync('/etc/crew/coding.json','{}\n',{mode:0o600});
writeFileSync('/etc/crew/coding.env','',{mode:0o600});
writeFileSync('/etc/systemd/system/crew-backup-drain.service.d/owned-proof.conf',
 '[Unit]\nRequires=\nAfter=\n[Service]\nWorkingDirectory=/var/lib/crew/worker\nExecStart=\nExecStart=/bin/sleep 8\n',{mode:0o644});
const unit='/etc/systemd/system/crew-owned-member.service';
writeFileSync(unit,'[Unit]\nDescription=Owned additional SDK service\n[Service]\nUser=crew-worker\nExecStart=/bin/sleep 600\nExecStop=/bin/sleep 2\nKillMode=control-group\n',{mode:0o644});
execFileSync('/usr/bin/systemctl',['daemon-reload']);
execFileSync('/usr/bin/python3',[root+'/deploy/vm/workspace-filesystem.py','unmount','--plan','/etc/crew/public/workspace-filesystem.json','--apply']);
execFileSync('/usr/bin/systemctl',['start','crew-workspace-filesystem.service']);
execFileSync('/usr/bin/systemctl',['start','crew-owned-member.service']);
writeFileSync(configFile,JSON.stringify({version:1,installationId:deployment.installationId,
 workspacePlan:'/etc/crew/public/workspace-filesystem.json',stateRoots:[{path:'/var/lib/crew/broker'},{path:'/var/lib/crew/runtime-state'},{path:'/var/lib/crew/workspace-state'}],
 additionalConsumers:[{unit:'crew-owned-member.service',account:'crew-worker'}]}),{mode:0o600});
const host=await describeReferenceHost(configFile);
const request={version:1,id:randomUUID(),holdId:randomUUID(),generation:randomUUID(),installationId:deployment.installationId,
 sourceInstance:randomUUID(),configurationFile:configFile,host};
writeFileSync(runFile,JSON.stringify(request),{mode:0o600});
writeFileSync(foreignFile,JSON.stringify({...request,id:randomUUID()}),{mode:0o600});
const plan=z.object({poolPath:z.string()}).parse(JSON.parse(readFileSync('/etc/crew/public/workspace-filesystem.json','utf8')));
const privatePath=plan.poolPath+'/uncommitted-private',expected=readFileSync(privatePath),inode=statSync(privatePath).ino;
await withReferenceCaptureLock(async scoped=>{
 await scoped.action('inhibit',runFile);await scoped.action('inhibit',runFile);
 const marker=readFileSync('/var/lib/crew/backup-capture/inhibit');
 await assert.rejects(scoped.action('inhibit',foreignFile));
 await assert.rejects(scoped.action('uninhibit',foreignFile));
 assert.deepEqual(readFileSync('/var/lib/crew/backup-capture/inhibit'),marker);
 await assert.rejects(scoped.action('start',runFile));
 const firstDrain=scoped.action('drain',runFile),drainDeadline=Date.now()+5000;
 while(execFileSync('/usr/bin/systemctl',['show','crew-backup-drain.service','--property=ActiveState','--value'],{encoding:'utf8'}).trim()!=='activating'){
  assert.ok(Date.now()<drainDeadline,'Owned cleanup did not enter its one-shot control job');await delay(10);
 }
 const holdEnvironment=readFileSync('/run/crew-backup-capture/hold.env');
 writeFileSync('/run/crew-backup-capture/hold.env','CREW_BACKUP_HOLD_ID='+randomUUID()+'\n',{mode:0o600});
 await assert.rejects(scoped.action('drain',runFile));
 await assert.rejects(scoped.action('prepare-backends',runFile));
 writeFileSync('/run/crew-backup-capture/hold.env',holdEnvironment,{mode:0o600});
 await Promise.all([firstDrain,scoped.action('drain',runFile)]);
 await scoped.action('stop-applications',runFile);
 assert.deepEqual(readFileSync(privatePath),expected);
 assert.equal(execFileSync('/usr/bin/systemctl',['is-active','crew-workspace-filesystem.service'],{encoding:'utf8'}).trim(),'active');
 await scoped.action('stop',runFile);
 assert.throws(()=>readFileSync('/run/crew-backup-capture/hold.env'),{code:'ENOENT'});
 writeFileSync('/run/crew-backup-capture/hold.env',holdEnvironment,{mode:0o600});
 await assert.rejects(scoped.action('closed',runFile));
 rmSync('/run/crew-backup-capture/hold.env');
 await scoped.action('closed',runFile);
 for(const target of [{program:'/usr/bin/setpriv',args:['--reuid=2002','--regid=2002','--clear-groups','/bin/sleep','600'],kind:'worker'},
   {program:deployment.runtime+'/node',args:['-e','setInterval(()=>{},1000)'],kind:'root'}]){
  const child=spawn(target.program,target.args,{stdio:'ignore'});const done=once(child,'exit');
  try{
   await once(child,'spawn');
   assert.ok(child.pid);
   const deadline=Date.now()+5000;
   while(true){
    assert.equal(child.exitCode,null);
    const ready=target.kind==='worker'
      ? /\nUid:\s+2002\s+2002\s+2002\s+2002\s/.test(readFileSync('/proc/'+child.pid+'/status','utf8'))
      : readlinkSync('/proc/'+child.pid+'/exe')===deployment.runtime+'/node';
    if(ready)break;
    assert.ok(Date.now()<deadline,'Owned probe process did not establish its identity');await delay(10);
   }
   await assert.rejects(scoped.action('closed',runFile));
  }finally{child.kill('SIGTERM');await done;}
  await scoped.action('closed',runFile);
 }
 const unrelated=spawn('/usr/bin/python3',['-c',
  'import mmap,os,sys,time; p=sys.argv[1].encode()+b"\\xff"; f=os.open(p,os.O_RDWR|os.O_CREAT|os.O_EXCL,0o600); '+
  'os.ftruncate(f,4096); m=mmap.mmap(f,4096); os.unlink(p); print("ready",flush=True); time.sleep(600)',
  '/tmp/crew-unrelated-map-'+randomUUID()],{stdio:['ignore','pipe','pipe']});
 const unrelatedExit=once(unrelated,'exit'),ready=once(unrelated.stdout,'data');
 try{
  await ready;assert.ok(unrelated.pid);
  assert.ok(readFileSync('/proc/'+unrelated.pid+'/maps').includes(Buffer.from([255])));
  await scoped.action('closed',runFile);
 }finally{unrelated.kill('SIGTERM');await unrelatedExit;}
 await scoped.action('uninhibit',runFile);
 await scoped.action('start',runFile);
 assert.deepEqual(readFileSync(privatePath),expected);assert.equal(statSync(privatePath).ino,inode);
 assert.equal(execFileSync('/usr/bin/systemctl',['is-active','crew-owned-member.service'],{encoding:'utf8'}).trim(),'active');
});
// Returning from the parent scope closes its FD while an owned helper is
// still stopping a unit. The helper must retain the same kernel lock.
const pendingStop=await withReferenceCaptureLock(async scoped=>{
 await scoped.action('inhibit',runFile);
 const stopped=scoped.action('stop',runFile),deadline=Date.now()+5000;
 while(execFileSync('/usr/bin/systemctl',['show','crew-owned-member.service','--property=ActiveState','--value'],{encoding:'utf8'}).trim()!=='deactivating'){
  assert.ok(Date.now()<deadline,'Owned stop did not enter its observable control operation');await delay(10);
 }
 return {stopped};
});
await assert.rejects(withReferenceCaptureLock(async()=>{}),/Another reference capture/);
await pendingStop.stopped;
await withReferenceCaptureLock(async scoped=>{
 await scoped.action('closed',runFile);await scoped.action('uninhibit',runFile);await scoped.action('start',runFile);
});
execFileSync('/usr/bin/systemctl',['stop','crew-owned-member.service']);
execFileSync('/usr/bin/systemctl',['stop','crew-workspace-filesystem.service']);
execFileSync('/usr/bin/python3',[root+'/deploy/vm/workspace-filesystem.py','mount','--plan','/etc/crew/public/workspace-filesystem.json','--apply']);
writeFileSync('/opt/crew-owned-proof/host-lifecycle-evidence.json',JSON.stringify({physicalHostPrimitive:true,sqlHoldOrchestrator:'not_exercised',ownInhibitReplay:true,foreignInhibitPreserved:true,
 actualPid1WorkspaceStopAndStart:true,uncommittedBytesAndInodePreserved:true,additionalDedicatedServiceStoppedAndResumed:true,
 unregisteredWorkerAccountRefused:true,unregisteredRootRuntimeRefused:true,unrelatedOpaqueMappingAllowed:true,sourceLockHeldThroughout:true,
 helperRetainsLockAfterParentScopeCloses:true,cleanupControlJobJoined:true,foreignActiveCleanupEnvironmentRefused:true,
 foreignActiveBackendPermissionRefused:true,backendPermissionRemovedBeforeClosure:true,applicationStopLeavesStorageAvailable:true}),{mode:0o600});
