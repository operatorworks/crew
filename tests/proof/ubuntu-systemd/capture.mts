/** Real frozen SQL capture inside the owned Ubuntu guest; no source-fencing claim. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {z} from 'zod';
import {MemberStore} from '../../../src/service/store.ts';
import {InstallationRecovery} from '../../../src/service/recovery.ts';
import {FileRecoveryFence} from '../../../src/service/recovery-fence.ts';
import {InstallationMaintenance} from '../../../src/service/installation-maintenance.ts';
const execute=promisify(execFile),base='/opt/crew-owned-proof';
const deployment=z.object({installationId:z.uuid(),applicationCommit:z.string(),lockfileSha256:z.string()})
 .parse(JSON.parse(await readFile('/var/lib/crew/deployment.json','utf8')));
const pool=new Pool({host:'/run/postgresql',user:'root',database:'crew_source'});
try{
 const recovery=new InstallationRecovery(pool,new FileRecoveryFence('/var/lib/crew/owned-capture-fence'));
 if(process.argv[2]==='prepare'){
  const store=new MemberStore(pool);await store.migrate();
  await pool.query('UPDATE birbcrew_ts.recovery_control SET installation_id=$1',[deployment.installationId]);
  const member=await store.spawn({ownerId:'owned-private-owner',requestId:crypto.randomUUID(),engine:'pi',profile:'fixture'});
  await new InstallationMaintenance(pool).begin({holdId:crypto.randomUUID(),purpose:'backup'});
  await recovery.initializeFence();const generation=await recovery.freeze();
  await writeFile(base+'/capture-sql.json',JSON.stringify({generation,memberId:member.memberId}),{mode:0o600,flag:'wx'});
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
     return z.array(z.strictObject({kind:z.enum(['application-postgres','temporal-persistence','native-volumes','configuration']),file:z.string()})).parse(JSON.parse(result.stdout));
    },reconcile:async()=>{throw new Error('This qualification does not activate a source or target');},
   });
  await writeFile(base+'/capture-receipt.json',JSON.stringify(receipt),{mode:0o600,flag:'wx'});
 }
}finally{await pool.end();}
