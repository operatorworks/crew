/** Transactional SQL activation on an owned target whose consumers remain
 * inhibited. A supplied activation callback qualifies the owned remote
 * resolution variant; neither variant opens public ingress. */
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFile,writeFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {z} from 'zod';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {DeviceAuth,sha256} from '../../../src/service/device-auth.ts';
import {createDeviceGateway} from '../../../src/service/device-api.ts';
import {JobNotificationDelivery} from '../../../src/service/job-notification-delivery.ts';
import {JobNotifications} from '../../../src/service/job-notifications.ts';
import {InstallationRecovery,readRecoveryManifest} from '../../../src/service/recovery.ts';
import {FileRecoveryFence} from '../../../src/service/recovery-fence.ts';
import {MemberStore} from '../../../src/service/store.ts';

export async function qualifyRestoredAuth(inputOperationId:string,
 activate?:(recovery:InstallationRecovery,manifest:Awaited<ReturnType<typeof readRecoveryManifest>>)=>Promise<void>){
assert.equal(process.getuid?.(),0);
const base='/opt/crew-owned-proof',operationId=z.uuid().parse(inputOperationId);
const fixture=z.object({ownerId:z.string(),deviceId:z.uuid(),header:z.string(),unusedInvitation:z.string()})
 .parse(JSON.parse(await readFile(base+'/restored-auth-fixture.json','utf8')));
const sourceRevocation=z.object({deviceId:z.uuid(),revoked:z.literal(true)})
 .parse(JSON.parse(await readFile(base+'/post-rpo-device-revocation.json','utf8')));
assert.equal(sourceRevocation.deviceId,fixture.deviceId);
const manifest=await readRecoveryManifest('/var/lib/crew/restore/'+operationId+'/raw');
const pool=new Pool({host:'/run/postgresql',user:'root',database:'crew_capture_live'});
const store=new MemberStore(pool),auth=new DeviceAuth(store);
const fence=new FileRecoveryFence('/recovery-authority/fence'),recovery=new InstallationRecovery(pool,fence);
const server=createDeviceGateway(store);
let listening=false,apnsCalls=0;
try{
 const accepted=await recovery.acceptedRestore();assert(accepted);assert.equal(accepted.record.history.kind,'bound');
 assert.equal((await recovery.status()).control.phase,'restored');
 assert.equal((await fence.observeOwnership(manifest.installation)).instance,accepted.record.transfer.targetInstance);
 const physical=z.object({generation:z.uuid(),noDedicatedAccountProcesses:z.literal(true),
  apisPreviouslyResponsiveNowUnavailable:z.literal(true),oldSqlStillActive:z.literal(true)})
  .parse(JSON.parse(await readFile(base+'/source-physical-fence.json','utf8')));
 assert.equal(physical.generation,manifest.generation);
 const old=(await pool.query('SELECT revoked_at FROM birbcrew_ts.devices WHERE device_id=$1',[fixture.deviceId])).rows[0];
 assert(old);assert.equal(old.revoked_at,null,'The actual capture predates Source device revocation');
 assert.equal((await pool.query('SELECT active FROM birbcrew_ts.device_push_registrations WHERE device_id=$1',[fixture.deviceId])).rows[0].active,true);
 const before=(await pool.query('SELECT status FROM birbcrew_ts.job_notification_deliveries ORDER BY status')).rows;
 assert.deepEqual(before,[{status:'pending'},{status:'sending'}]);
 assert.equal((await pool.query('SELECT outcome FROM birbcrew_ts.job_notification_attempts')).rows[0].outcome,null);
 assert.equal(await auth.validForStream(fixture.header),false,'Held target rejects even captured active credentials');
 await assert.rejects(recovery.resume({reconcile:async()=>{throw new Error('Owned reconciliation interruption');}},manifest),/Owned reconciliation interruption/);
 assert.equal((await recovery.status()).control.phase,'restored');
 assert.equal((await fence.observeOwnership(manifest.installation)).phase,'restored');
 assert.equal((await pool.query('SELECT revoked_at FROM birbcrew_ts.devices WHERE device_id=$1',[fixture.deviceId])).rows[0].revoked_at,null);
 if(activate)await activate(recovery,manifest);
 else{
 // This controlled fixture has no remote destination, including after capture.
 // Record that explicit catalog review; never infer it from restored SQL alone.
 await recovery.inventoryRestoredGitHub([],async()=>{throw new Error('No remote destination in this owned fixture');});
 await recovery.resume({reconcile:async observed=>{
  assert.equal(observed?.generation,manifest.generation);
  // This closed fixture owns all effects and has never configured a remote
  // destination. These checks are not a remote inventory for a real deployment.
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.job_repository_bindings')).rows[0].n,0);
  assert.equal((await recovery.acceptedRestore())?.key,accepted.key);
 }},manifest);
 }
 assert.equal((await recovery.status()).control.phase,'active');
 assert.equal((await fence.observeOwnership(manifest.installation)).phase,'active');
 assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.devices WHERE revoked_at IS NULL")).rows[0].n,0);
 assert.deepEqual((await pool.query('SELECT active,token FROM birbcrew_ts.device_push_registrations')).rows,[{active:false,token:null}]);
 assert.deepEqual((await pool.query('SELECT DISTINCT status,token,lease_id,lease_until FROM birbcrew_ts.job_notification_deliveries')).rows,
  [{status:'cancelled',token:null,lease_id:null,lease_until:null}]);
 assert.deepEqual((await pool.query('SELECT outcome FROM birbcrew_ts.job_notification_attempts')).rows,[{outcome:'cancelled'}]);
 assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.device_pairings')).rows[0].n,0);
 const invalidPair={invitation:fixture.unusedInvitation,deviceId:randomUUID(),bearerDigest:sha256('owned-invalidated-invitation').toString('hex'),
  name:'Owned old invitation',platform:'ios'};
 await assert.rejects(auth.redeem(invalidPair,'owned-restore'),{status:401,code:'invalid_invitation'});
 assert.equal(await auth.validForStream(fixture.header),false);
 const delivery=new JobNotificationDelivery(store,{send:async()=>{apnsCalls++;throw new Error('No APNs in owned restore');}});
 assert.equal(await delivery.fanout(),0);assert.equal(await delivery.claim(),null);assert.equal(apnsCalls,0);
 // Exercise the real gateway only on a new private loopback listener.
 server.listen(0,'127.0.0.1');await once(server,'listening');listening=true;
 const address=server.address();assert(address&&typeof address!=='string');
 const url='http://127.0.0.1:'+address.port;
 assert.equal((await fetch(url+'/v1/devices',{headers:{Authorization:fixture.header}})).status,401);
 const invitation=await store.transaction(db=>auth.invitation(db,fixture.ownerId));
 const deviceId=randomUUID(),bearer='crewd.'+deviceId+'.'+randomBytes(32).toString('base64url');
 const pairing=await fetch(url+'/v1/devices/pair',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({invitation:invitation.invitation,deviceId,bearerDigest:sha256(bearer).toString('hex'),name:'Owned restored owner',platform:'ios'})});
 assert.equal(pairing.status,201);await pairing.arrayBuffer();
 await writeFile(base+'/restored-owner.json',JSON.stringify({ownerId:fixture.ownerId,deviceId,header:'Bearer '+bearer}),{mode:0o600,flag:'wx',flush:true});
 assert.equal((await fetch(url+'/v1/devices',{headers:{Authorization:'Bearer '+bearer}})).status,200);
 const inbox=await auth.within('Bearer '+bearer,(db,actor)=>new JobNotifications().inbox(db,actor,{}));
 assert.equal(inbox.items.length,activate?3:2);assert.equal(inbox.unreadCount,activate?3:2);
 // Verify restored object access under the actual separately provisioned app
 // role, not only the Root restore connection.
 await store.transaction(async db=>{
  await db.query('SET LOCAL ROLE crew_live_app');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM birbcrew_ts.coding_jobs')).rows[0].n,2);
 });
 assert.equal((await pool.query('SELECT phase FROM birbcrew_ts.installation_maintenance')).rows[0].phase,'held');
 const inhibit=z.object({operationId:z.uuid(),kind:z.literal('restore')})
  .parse(JSON.parse(await readFile('/var/lib/crew/backup-capture/inhibit','utf8')));
 assert.equal(inhibit.operationId,operationId);
 await writeFile(base+'/restore-auth-evidence.json',JSON.stringify({capturedDeviceWasRevokedAfterRpo:true,
  heldAuthenticationRefused:true,interruptedReconciliationRetainedHold:true,allCapturedDevicesRevoked:true,
  unusedInvitationInvalidated:true,pushTokensErased:true,pendingAndSendingNotificationsCancelled:true,
  inFlightPushAttemptCancelled:true,actualLoopbackGatewayRejectsOldBearer:true,ownerRepairedThroughGateway:true,
  inAppUnreadHistoryPreserved:true,restoredApplicationRoleCanRead:true,apnsCalls:0,restoreInhibitRetained:true,
  scope:'sql_activation_with_consumers_inhibited',remoteReconciliationAndExecution:activate?'operator_resolution_before_execution':'not_exercised'}),{mode:0o600,flag:'wx'});
 console.log(JSON.stringify({restoredCredentialsInvalidated:true,ownerRepaired:true,consumersInhibited:true}));
}finally{
 if(listening){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
 await pool.end();
}

}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await qualifyRestoredAuth(process.argv[2]);
