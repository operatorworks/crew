/** Real frozen SQL capture inside the owned Ubuntu guest; no source-fencing claim. */
import assert from 'node:assert/strict';
import {configureAuthorityFixture} from './authority-configuration.mts';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {z} from 'zod';
import {MemberStore} from '../../../src/service/store.ts';
import {InstallationRecovery} from '../../../src/service/recovery.ts';
import {FileRecoveryFence} from '../../../src/service/recovery-fence.ts';
import {InstallationMaintenance} from '../../../src/service/installation-maintenance.ts';
import {JobStore} from '../../../src/service/job-store.ts';
import {JobOperations} from '../../../src/service/job-operations.ts';
import {DeviceAuth,sha256} from '../../../src/service/device-auth.ts';
import {jobBrokerConfiguration} from '../../../src/service/job-broker-configuration.ts';
import {referenceHostDescription} from '../../../src/service/reference-capture-host.ts';
const execute=promisify(execFile),base='/opt/crew-owned-proof';
const deployment=z.object({installationId:z.uuid(),applicationCommit:z.string(),lockfileSha256:z.string()})
 .parse(JSON.parse(await readFile('/var/lib/crew/deployment.json','utf8')));
const pool=new Pool({host:'/run/postgresql',user:'root',database:'crew_source'});
try{
 const recovery=new InstallationRecovery(pool,new FileRecoveryFence('/var/lib/crew/owned-capture-fence'));
 if(process.argv[2]==='prepare'){
  await configureAuthorityFixture();
  const store=new MemberStore(pool);await store.migrate();
  const broker=jobBrokerConfiguration.parse(JSON.parse(await readFile('/etc/crew/broker.json','utf8')));
  await pool.query('UPDATE birbcrew_ts.recovery_control SET installation_id=$1,instance_id=$2',[deployment.installationId,broker.instanceId]);
  const member=await store.spawn({ownerId:'owned-private-owner',requestId:crypto.randomUUID(),engine:'pi',profile:'fixture'});
  const auth=new DeviceAuth(store),deviceId=crypto.randomUUID(),bearer=`crewd.${deviceId}.${randomBytes(32).toString("base64url")}`,jobId=crypto.randomUUID(),adoptionId=crypto.randomUUID();
  const {invitation}=await store.transaction(db=>auth.invitation(db,'owned-private-owner'));
  await auth.redeem({invitation,deviceId,bearerDigest:sha256(bearer).toString('hex'),name:'Owned capture fixture',platform:'ios'},crypto.randomUUID());
  await auth.within('Bearer '+bearer,(db,actor)=>new JobStore().create(db,actor,member.memberId,{jobId,commandId:crypto.randomUUID(),title:'Preserved authority',text:'No execution is dispatched by this fixture.'}));
  const authority=await store.transaction(db=>new JobOperations().adopt(db,{ownerId:'owned-private-owner',jobId,previousGeneration:0,adoptionId}));
  assert.equal(authority,1);
  await new InstallationMaintenance(pool).begin({holdId:crypto.randomUUID(),purpose:'backup'});
  await recovery.initializeFence();const generation=await recovery.freeze();
  await writeFile(base+'/capture-sql.json',JSON.stringify({generation,memberId:member.memberId,floor:{jobId,generation:authority,adoptionId}}),{mode:0o600,flag:'wx'});
 }else{
  assert.equal(process.argv[2],'capture');
  const receipt=await recovery.capture('/var/lib/crew/backup-capture/owned/generation',{
   applicationCommit:deployment.applicationCommit,lockfileSha256:deployment.lockfileSha256,
   temporal:{mode:'persistent',serverVersion:'1.32.2',persistenceFormat:'postgresql/v12'},
   logicalNativeRoot:'/var/lib/crew/worker/jobs'}, {
    quiesce:async()=>{
     const result=await execute('/usr/bin/findmnt',['--mountpoint','/var/lib/crew/workspaces']).then(()=>false,()=>true);
     assert(result,'Fixture must detach the workspace before copying');
    },snapshot:async directory=>{
     const result=await execute('/usr/bin/python3',[base+'/capture-files.py','--request',base+'/capture-request.json','--destination',directory],{maxBuffer:8192,timeout:180000});
     const artifacts=z.array(z.strictObject({kind:z.enum(['application-postgres','temporal-persistence','native-volumes','configuration']),file:z.string()})).parse(JSON.parse(result.stdout));
    // This primitive producer authenticates the actual earlier PID1 lifecycle
    // observation and declared consumer. It does not claim a live Source run.
    const {host}=z.object({host:referenceHostDescription}).parse(JSON.parse(await readFile(base+'/authority-programs/request.json','utf8')));
    const configuration=z.object({additionalConsumers:z.array(z.strictObject({unit:z.string(),account:z.string()}))})
     .parse(JSON.parse(await readFile(base+'/authority-programs/config.json','utf8')));
    const {generation}=z.object({generation:z.uuid()}).parse(JSON.parse(await readFile(base+'/capture-sql.json','utf8')));
    const broker=jobBrokerConfiguration.parse(JSON.parse(await readFile('/etc/crew/broker.json','utf8')));
    const file='consumers.json';
    await writeFile(directory+'/'+file,JSON.stringify({version:1,generation,sourceInstance:broker.instanceId,host,configuration}),{mode:0o600,flag:'wx',flush:true});
    return [...artifacts,{kind:'consumer-state',file}];
    },reconcile:async()=>{throw new Error('This qualification does not activate a source or target');},
   });
  await writeFile(base+'/capture-receipt.json',JSON.stringify(receipt),{mode:0o600,flag:'wx'});
 }
}finally{await pool.end();}
