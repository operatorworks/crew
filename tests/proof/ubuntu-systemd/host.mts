import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { VM, createHttpHooks } from '@earendil-works/gondolin';
import { z } from 'zod';
import { createProofPackageStager, stageServiceImports } from '../service-imports.mts';

const [directory, qemuPath] = process.argv.slice(2).map(value => resolve(value));
assert.ok(directory && qemuPath); assert.equal(process.versions.node, '24.22.3');
process.env.PATH = dirname(qemuPath) + ':' + (process.env.PATH ?? '');
const runDirectory=await mkdtemp(join(directory,'qualification-'));
const hashBytes=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const names=['Dockerfile','build.py','assemble.mjs','host.mts','guest.sh','storage.py','restore-storage.py','authority-import.py','authority-adopt.mts','capture.py','capture.mts'];
const inputs=new Map(await Promise.all(names.map(async name=>[name,await readFile(new URL(name,import.meta.url))] as const)));
const provenance=z.object({installationCommit:z.string().regex(/^[a-f0-9]{40}$/),
  inputs:z.record(z.string().regex(/^(?:deploy\/vm|tests\/proof\/ubuntu-systemd)\/[a-zA-Z0-9._-]+$/),z.string().regex(/^[a-f0-9]{64}$/))})
  .parse(JSON.parse(await readFile(join(directory,'provenance.json'),'utf8')));
for(const [path,digest] of Object.entries(provenance.inputs))
  assert.equal(hashBytes(await readFile(new URL('../../../'+path,import.meta.url))),digest,'Image input changed: '+path);
const manifest = z.object({ buildId:z.uuid(),assets:z.record(z.string(),z.string()),
  checksums:z.record(z.string(),z.string()) }).parse(JSON.parse(await readFile(join(directory,'assets/manifest.json'),'utf8')));
for (const key of ['kernel','initramfs','rootfs']) {
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(join(directory,'assets',manifest.assets[key])))hash.update(chunk);
  assert.equal(hash.digest('hex'),manifest.checksums[key]);
}
async function birth(pid:number) {
  try {const text=await readFile(`/proc/${pid}/stat`,'utf8');return text.slice(text.lastIndexOf(')')+2).split(' ')[19];}
  catch(error){if(error instanceof Error && 'code' in error && error.code==='ENOENT')return null;throw error;}
}
const guests:Array<{vm:VM;pid:number|null;birth:string|null}>=[];
const authorityObservation=z.object({realLauncherUid:z.int(),closedFloorImported:z.literal(true),sameTaskReplayNoWrite:z.literal(true),
  ordinarySuccessorAdopted:z.literal(true),staleImportPreservedNewerBytes:z.literal(true),lineageDigest:z.string().regex(/^[a-f0-9]{64}$/)});
const evidence=z.object({bootId:z.uuid(),workerSocketDenied:z.literal(true),
  capture:z.object({actualThreeDatabaseRestore:z.literal(true),officialTemporalSchemas:z.literal(true),
    rawImageBytesAndInnerInodePreserved:z.literal(true),closedSdkWalRestored:z.literal(true),
    frozenTimestampPreserved:z.literal(true),sourceRemainsFrozen:z.literal(true),generation:z.uuid(),
    postgresSystemIdentifier:z.string().regex(/^[0-9]+$/),manifestSha256:z.string().regex(/^[a-f0-9]{64}$/)}),
  authorities:z.object({metadataFixture:z.literal(true),sqlRestore:z.literal('not_exercised'),
    backends:z.object({broker:authorityObservation.extend({realLauncherUid:z.literal(0)}),runtime:authorityObservation.extend({realLauncherUid:z.literal(2001)})})}),
  runtime:z.object({
  actualRootlessContainer:z.literal(true),actualSystemdProcessScope:z.string(),actualResourceLimits:z.literal(true),actualSeccomp:z.literal(true)}),
  storage:z.object({productionPrepareTwice:z.literal(true),productionUnmountTwice:z.literal(true),unexpectedMountAliasPreserved:z.literal(true),
    unmountReopenPreservedPrivateBytesAndInode:z.literal(true),
    privateSha256:z.string().regex(/^[a-f0-9]{64}$/),poolDevice:z.int(),dataDevice:z.int(),rootDevice:z.int(),loopDevice:z.literal('/dev/loop0'),
    rawRestoreOnDifferentVolumeUuid:z.literal(true),restoredBackingInodeChanged:z.literal(true),restoredPrivateBytesAndInodePreserved:z.literal(true),
    invalidReceiptsPreservedUnclaimedBytes:z.literal(true),sparseRestoredImageRefusedWithoutRepair:z.literal(true),
    interruptedRestorationResumed:z.literal(true),ordinaryPreparationRefusedDuringRestore:z.literal(true),
    sameReceiptReplay:z.literal(true),changedGenerationRefused:z.literal(true)})});
const observations:Array<z.infer<typeof evidence>>=[];
const stagedInputs=new Map<string,string>(),repository=new URL('../../../',import.meta.url);
const pipelineInputs=Object.fromEntries(await Promise.all(['tests/proof/service-imports.mts','package-lock.json']
  .map(async path=>[path,hashBytes(await readFile(new URL(path,repository)))] as const)));
try {
  for(let index=0;index<2;index++){
    const {httpHooks}=createHttpHooks({allowedHosts:[]});
    const vm=await VM.create({sandbox:{vmm:'qemu',qemuPath,accel:'kvm',cpu:'host',imagePath:join(directory,'assets'),
      netEnabled:false,autoRestart:false,debug:true,
      append:`console=${process.arch==='arm64'?'ttyAMA0':'ttyS0'} initramfs_async=1 lsm=lockdown,capability,landlock,yama,apparmor apparmor=1`},
      httpHooks,vfs:null,rootfs:{mode:'cow'},tmpfs:{},env:{},cpus:2,memory:'3G',startTimeoutMs:60000,
      debugLog:(component,message)=>{if(component==='error')process.stderr.write(message+'\n');}});
    const guest:{vm:VM;pid:number|null;birth:string|null}={vm,pid:null,birth:null};guests.push(guest);
    await vm.start();
    guest.pid=z.int().positive().parse(vm.getHostPid());guest.birth=await birth(guest.pid);assert.ok(guest.birth);
  }
  for(const {vm} of guests){
    for(const name of ['guest.sh','storage.py','restore-storage.py','authority-import.py','capture.py']){const bytes=inputs.get(name);assert.ok(bytes);await vm.fs.writeFile('/opt/crew-owned-proof/'+name,bytes);}
    const prefix='/opt/crew-owned-proof/authority-programs';
    const stage=async(path:string,bytes:Buffer)=>{
      const digest=hashBytes(bytes),previous=stagedInputs.get(path);
      if(previous)assert.equal(previous,digest,'Staged input changed between guests');stagedInputs.set(path,digest);
      await vm.fs.mkdir(dirname(join(prefix,path)),{recursive:true});await vm.fs.writeFile(join(prefix,path),bytes);
    };
    await stage('package.json',await readFile(new URL('package.json',repository)));
    const stagePackage=createProofPackageStager({repository,stage});
    const paths=['src/service/job-authority-import.ts','tests/proof/ubuntu-systemd/authority-adopt.mts','tests/proof/ubuntu-systemd/capture.mts'];
    for(const path of paths)await stage(path,await readFile(new URL(path,repository)));
    await stageServiceImports({repository,paths,stage,stagePackage});
    for(const name of await readdir(new URL('src/service/sql/',repository))){
      assert.match(name,/^[0-9]{3}-[a-z0-9-]+\.sql$/);
      const path='src/service/sql/'+name;await stage(path,await readFile(new URL(path,repository)));
    }
    const result=await vm.exec(['/bin/bash','/opt/crew-owned-proof/guest.sh'],{signal:AbortSignal.timeout(420000)});
    await writeFile(join(runDirectory,`guest-${observations.length}.log`),result.stdout+'\n'+result.stderr,{mode:0o600,flag:'wx'});
    if(result.exitCode!==0){
      for(const [label,path] of [['capture','/opt/crew-owned-proof/capture-private.log'],
        ['postgres','/var/log/postgresql/postgresql-16-main.log']]){
        try{
          const bytes=await vm.fs.readFile(path);
          assert.ok(bytes.length<=1024*1024,'Private guest diagnostic exceeds its bound');
          await writeFile(join(runDirectory,`guest-${observations.length}-${label}.private.log`),bytes,{mode:0o600,flag:'wx'});
        }catch{
          // Diagnostic collection must not replace the original failed gate.
          await writeFile(join(runDirectory,`guest-${observations.length}-${label}.unavailable`),'Private diagnostic unavailable\n',{mode:0o600,flag:'wx'});
        }
      }
    }
    assert.equal(result.exitCode,0,`Inspect owned guest log in ${runDirectory}`);
    observations.push(evidence.parse(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '')));
  }
  assert.notEqual(observations[0].bootId,observations[1].bootId);
  assert.notEqual(observations[0].storage.privateSha256,observations[1].storage.privateSha256);
  assert.notEqual(observations[0].capture.postgresSystemIdentifier,observations[1].capture.postgresSystemIdentifier);
  assert.equal(observations[0].storage.poolDevice,observations[1].storage.poolDevice);
  for(const {vm} of guests){const result=await vm.exec(['findmnt','-n','/var/lib/crew/workspaces']);assert.equal(result.exitCode,0);}
} finally {
  const cleanup=await Promise.allSettled(guests.map(async guest=>{
    const {vm}=guest,pid=guest.pid??vm.getHostPid(),original=guest.birth??(pid?await birth(pid):null);
    await vm.close();
    if(pid && original){
      for(let attempt=0;attempt<100 && await birth(pid)===original;attempt++)await delay(10);
      assert.notEqual(await birth(pid),original,'Owned QEMU process must be reaped');
    }
  }));
  for(const result of cleanup)if(result.status==='rejected')throw new Error('Owned guest cleanup failed',{cause:result.reason});
  await writeFile(join(runDirectory,'resources.json'),JSON.stringify({
    guests:guests.map(({pid,birth})=>({pid,birth})),ownedGuestsReaped:true})+'\n',{mode:0o600,flag:'wx'});
}
for(const [name,bytes] of inputs)assert.equal(hashBytes(await readFile(new URL(name,import.meta.url))),hashBytes(bytes),'Proof source changed during execution');
for(const [path,digest] of stagedInputs)assert.equal(hashBytes(await readFile(new URL(path,repository))),digest,'Staged source changed during execution');
for(const [path,digest] of Object.entries(pipelineInputs))assert.equal(hashBytes(await readFile(new URL(path,repository))),digest,'Staging pipeline changed during execution');
const result={evidenceDirectory:runDirectory,buildId:manifest.buildId,installationCommit:provenance.installationCommit,
  inputs:Object.fromEntries([...inputs].map(([name,bytes])=>[name,hashBytes(bytes)])),
  stagedInputs:Object.fromEntries(stagedInputs),
  pipelineInputs,
  guests:guests.map(({pid,birth})=>({pid,birth})),observations,twoIndependentKernels:true,bothPoolsMountedWhileBothGuestsAlive:true,
  ownedGuestsReaped:true,networkEnabled:false,coordinatedInstallationRestore:'not_exercised',jobAdmission:'not_enabled'};
await writeFile(join(runDirectory,'qualification.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600,flag:'wx'});
console.log(JSON.stringify(result));
