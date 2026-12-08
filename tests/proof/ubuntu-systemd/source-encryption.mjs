/** A real key disappearance after quiescence must leave the Source available. */
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {watch} from 'node:fs';
import {readFile,readdir,rename,link,unlink,open,lstat} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execute=promisify(execFile),root='/var/lib/crew/backup-capture/runs';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function syncDirectory(path){const file=await open(path,'r');try{await file.sync();}finally{await file.close();}}
const exists=path=>lstat(path).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
export async function exercisePendingEncryption({service,base,signingKey,previousBundle,runtimeClient,brokerClient}){
 assert.equal(process.getuid(),0);assert.equal(base,'/opt/crew-owned-proof');assert.equal(signingKey,base+'/signing.pem');
 const original=await readFile(signingKey),held=signingKey+'.owned-held-'+randomUUID();
 const known=new Set(await readdir(root)),priorCipher=hash(await readFile(join(previousBundle,'archive.age')));
 let injection,injectedRun;
 const watcher=watch(root,{recursive:true,encoding:'utf8'},(_event,name)=>{
  if(injection || !name)return;
  const match=/^([a-f0-9-]{36})\/quiescence\.json$/.exec(name);
  if(!match || known.has(match[1]))return;
  injectedRun=match[1];injection=(async()=>{
   const observation=JSON.parse(await readFile(join(root,name),'utf8'));
   assert.equal(observation.runId,injectedRun);
   assert.equal(await exists(held),false);await rename(signingKey,held);await syncDirectory(dirname(signingKey));
  })();
  void injection.catch(()=>{});
 });
 let pending,raw,manifestBefore;
 try{
  pending=await service.run('scheduled');assert.ok(injection,'Owned key fault must occur after actual quiescence');await injection;
  assert.equal(pending.kind,'raw');assert.equal(pending.encryption,'pending');assert.equal(pending.availability,'active');
  const run=JSON.parse(await readFile(join(root,injectedRun,'request.json'),'utf8'));assert.equal(run.generation,pending.generation);
  raw=JSON.parse(await readFile(join(root,injectedRun,'raw.json'),'utf8'));manifestBefore=await readFile(join(raw.directory,'manifest.json'));
  assert.equal(hash(manifestBefore),raw.manifestSha256);assert.ok(await exists(join(root,injectedRun,'source-released.json')));
  assert.equal(await exists(join(root,injectedRun,'sealed.json')),false);
  const status=await service.status();assert.equal(status.phase,'active');assert.equal(status.maintenance,'open');
  assert.equal(status.pendingEncryption,1);assert.equal(status.unfinished,0);
  await runtimeClient.inventory();await brokerClient.inventory();
  assert.equal(hash(await readFile(join(previousBundle,'archive.age'))),priorCipher);
  const failed=await execute('/usr/bin/systemctl',['start','crew-backup-status.service'],{timeout:30000})
   .then(()=>false,error=>{assert.equal(error.code,1);return true;});assert.equal(failed,true);
  const statusUnit=await execute('/usr/bin/systemctl',['show','crew-backup-status.service','--property=Result,ExecMainStatus'],{timeout:30000});
  assert.ok(statusUnit.stdout.includes('Result=exit-code'));assert.ok(statusUnit.stdout.includes('ExecMainStatus=2'));
 }finally{
  watcher.close();
  try{if(injection)await injection;}finally{
   if(await exists(held)){
    // Publish the original key without overwriting an unexpected replacement.
    await link(held,signingKey);await unlink(held);await syncDirectory(dirname(signingKey));
   }
  }
 }
 assert.ok((await readFile(signingKey)).equals(original),'Owned signing key restored unchanged');
 assert.equal((await service.run('recover')).availability,'active');
 const after=await service.status();assert.equal(after.phase,'active');assert.equal(after.maintenance,'open');
 assert.equal(after.pendingEncryption,0);assert.equal(after.unfinished,0);
 const sealed=JSON.parse(await readFile(join(root,injectedRun,'sealed.json'),'utf8'));assert.equal(sealed.generation,pending.generation);
 assert.ok((await readFile(join(raw.directory,'manifest.json'))).equals(manifestBefore));
 assert.equal((await readdir(root)).length,known.size+1,'Encryption recovery must not capture another generation');
 assert.equal(hash(await readFile(join(previousBundle,'archive.age'))),priorCipher);
 return {actualKeyRemovedAfterQuiescence:true,sourceResumedBeforeEncryptionSucceeded:true,
  pendingRawPreserved:true,priorGoodCipherPreserved:true,actualInstalledStatusReportedPending:true,
  sameRawGenerationEncryptedOnRecovery:true};
}
