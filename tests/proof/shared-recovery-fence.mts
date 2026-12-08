/** Two actual kernels share production FileRecoveryFence outside both images.
 * This proves fence transport, not physical Source fencing or application DR. */
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {VM,createHttpHooks} from '@earendil-works/gondolin';
import {z} from 'zod';
import {sharedRecoveryAuthority} from './shared-recovery-authority.mts';

const [imageInput,qemuInput]=process.argv.slice(2);assert(imageInput&&qemuInput);
const image=resolve(imageInput),qemu=resolve(qemuInput);
assert.equal(process.versions.node,'24.22.3');process.env.PATH=dirname(qemu)+':'+process.env.PATH;
const provenance=z.object({installationCommit:z.string().regex(/^[a-f0-9]{40}$/),fullRelease:z.literal(true),inputs:z.record(z.string(),z.string())})
 .parse(JSON.parse(await readFile(join(image,'provenance.json'),'utf8')));
const manifest=z.object({assets:z.record(z.string(),z.string()),checksums:z.record(z.string(),z.string())})
 .parse(JSON.parse(await readFile(join(image,'assets/manifest.json'),'utf8')));
for(const key of ['kernel','initramfs','rootfs']){
 const hash=createHash('sha256');for await(const bytes of createReadStream(join(image,'assets',manifest.assets[key])))hash.update(bytes);
 assert.equal(hash.digest('hex'),manifest.checksums[key]);
}
const repository=new URL('../../',import.meta.url),inputs:Record<string,string>={};
for(const path of ['tests/proof/shared-recovery-authority.mts','tests/proof/shared-recovery-fence.mts','src/service/recovery-fence.ts',...Object.keys(provenance.inputs)]){
 const digest=createHash('sha256').update(await readFile(new URL(path,repository))).digest('hex');
 if(path in provenance.inputs)assert.equal(digest,provenance.inputs[path]);inputs[path]=digest;
}
const owner=await mkdtemp(join(image,'shared-fence-')),storage=join(owner,'authority');
const {mkdir}=await import('node:fs/promises');await mkdir(storage,{mode:0o700});
const authority=await sharedRecoveryAuthority(storage),guests:Array<{vm:VM;pid:number;birth:string}>=[];
async function birth(pid:number){try{return(await readFile('/proc/'+pid+'/stat','utf8')).split(')')[1].trim().split(' ')[19];}catch(error){if(error instanceof Error&&'code'in error&&error.code==='ENOENT')return null;throw error;}}
const installation=randomUUID(),source=randomUUID(),target=randomUUID(),generation=randomUUID();
const release='/opt/crew/releases/'+provenance.installationCommit,runtime='/opt/crew/runtime/'+provenance.installationCommit+'/bin';
async function call(index:number,method:string,args:unknown[],success=true){
 const script=`import {FileRecoveryFence} from ${JSON.stringify(pathToFileURL(release+'/src/service/recovery-fence.ts').href)};
try{const fence=new FileRecoveryFence('/recovery-authority/fence');const value=await fence[${JSON.stringify(method)}](...${JSON.stringify(args)});console.log(JSON.stringify({ok:true,value:value??null}));}
catch{console.log(JSON.stringify({ok:false}));process.exitCode=1;}`;
 const result=await guests[index].vm.exec([runtime+'/node','--input-type=module','-e',script],{signal:AbortSignal.timeout(30000)});
 assert.equal(result.exitCode===0,success,result.stderr);
 const value=z.object({ok:z.boolean(),value:z.unknown().optional()}).parse(JSON.parse(result.stdout));assert.equal(value.ok,success);return value.value;
}
let result:unknown;
try{
 for(let index=0;index<2;index++){
  const {httpHooks}=createHttpHooks({allowedHosts:[]});
  const vm=await VM.create({sandbox:{vmm:'qemu',qemuPath:qemu,accel:'kvm',cpu:'host',imagePath:join(image,'assets'),netEnabled:false,autoRestart:false},httpHooks,
   vfs:{mounts:{'/':authority.provider},fuseMount:'/recovery-authority'},rootfs:{mode:'cow'},tmpfs:{},env:{},cpus:1,memory:'1G',startTimeoutMs:60000});
  const guest={vm,pid:0,birth:''};guests.push(guest);await vm.start();guest.pid=z.int().positive().parse(vm.getHostPid());guest.birth=z.string().parse(await birth(guest.pid));
  const platform=await vm.exec(['/usr/bin/python3','-c',"from pathlib import Path;import subprocess,json; p=subprocess.run(['/usr/bin/systemd-detect-virt','--container'],capture_output=True,text=True);print(json.dumps({'container':p.returncode==0,'marker':Path('/.dockerenv').exists(),'boot':Path('/proc/sys/kernel/random/boot_id').read_text().strip()}))"]);
  assert.equal(platform.exitCode,0);const observed=z.object({container:z.literal(false),marker:z.literal(false),boot:z.uuid()}).parse(JSON.parse(platform.stdout));
  await writeFile(join(owner,'guest-'+index+'-platform.json'),JSON.stringify(observed)+'\n');
 }
 await call(0,'initialize',[installation,source]);
 const active=await call(1,'observeOwnership',[installation]);
 assert.deepEqual(active,{installation,instance:source,generation:null,phase:'active',epoch:0});
 await call(1,'transfer',[installation,source,target,generation,7],false);
 await call(0,'hold',[installation,source,generation]);await call(0,'seal',[installation,source,generation]);
 const held=await call(1,'observeOwnership',[installation]);assert.deepEqual(held,{installation,instance:source,generation,phase:'held',epoch:0});
 // A distinct process owns the actual external mkdir lock; neither guest steals it.
 await mkdir(join(storage,'fence/lock'),{mode:0o700});
 await call(0,'observeOwnership',[installation],false);await call(1,'transfer',[installation,source,target,generation,7],false);
 const {rmdir}=await import('node:fs/promises');await rmdir(join(storage,'fence/lock'));
 // Lose the first transfer receipt; a new guest process reads the committed epoch.
 await call(1,'transfer',[installation,source,target,generation,7]);
 const epoch=await call(1,'transfer',[installation,source,target,generation,7]);assert.equal(epoch,7);
 await call(0,'activate',[installation,source,generation],false);
 await call(0,'selectRestoreGeneration',[{expected:held,generation:randomUUID()}],false);
 assert.deepEqual(await call(0,'observeOwnership',[installation]),{installation,instance:target,generation,phase:'restored',epoch:7});
 await guests[0].vm.close();assert.notEqual(await birth(guests[0].pid),guests[0].birth);
 assert.deepEqual(await call(1,'observeOwnership',[installation]),{installation,instance:target,generation,phase:'restored',epoch:7});
 await call(1,'activate',[installation,target,generation]);
 assert.deepEqual(await call(1,'observeOwnership',[installation]),{installation,instance:target,generation,phase:'active',epoch:7});
 assert(authority.mutations.some(entry=>entry.operation==='write'&&entry.synchronized.some(path=>path.includes('.state-'))));
 assert(authority.mutations.some(entry=>entry.operation==='rename'&&entry.synchronized.includes('/fence/state.json')&&entry.synchronized.includes('/fence')));
 result={twoRealGuests:true,outsideBothImagesAndBackups:true,actualProductionFileFence:true,sourceOwnershipChangedObservedByBoth:true,
  liveLockNeverStolen:true,lostTransferReplyPreservedEpoch:true,staleSourceActivationAndSelectionRefused:true,
  sourceGuestRemovalPreservedAuthority:true,hostMutationsSynchronizedBeforeReply:true,scope:'shared_external_posix_fence',physicalSourceFencingAndApplicationRestore:'not_exercised'};
}finally{
 for(const guest of guests){await guest.vm.close();if(guest.pid)assert.notEqual(await birth(guest.pid),guest.birth);}
 await writeFile(join(owner,'resources.json'),JSON.stringify({guests:guests.map(({pid,birth})=>({pid,birth})),ownedGuestsReaped:true})+'\n');
}
for(const [path,digest] of Object.entries(inputs))assert.equal(createHash('sha256').update(await readFile(new URL(path,repository))).digest('hex'),digest,path);
await writeFile(join(owner,'qualification.json'),JSON.stringify({inputs,installationCommit:provenance.installationCommit,storage,mutations:authority.mutations,result,ownedGuestsReaped:true},null,2)+'\n');
console.log(JSON.stringify({owner,result,ownedGuestsReaped:true}));
