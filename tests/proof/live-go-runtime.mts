import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,constants,readFile,stat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {VM,createHttpHooks} from '@earendil-works/gondolin';
import {z} from 'zod';
import {codingToolRequest,codingToolOutcome} from '../../src/service/job-tools.ts';
import {LiveGoStageFailure} from './live-go-policy.ts';

const toolReply=z.object({output:z.unknown(),exitCode:z.int().min(0).max(255)});
export type LiveGoRuntime=Awaited<ReturnType<typeof prepareLiveGoRuntime>>;
async function sha(path:string){const hash=createHash('sha256');for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest('hex');}
async function birth(pid:number){
 try{const text=await readFile('/proc/'+pid+'/stat','utf8');return text.slice(text.lastIndexOf(')')+2).split(' ')[19];}
 catch(error){if(error instanceof Error&&'code'in error&&error.code==='ENOENT')return null;throw error;}
}
/** The only runtime used by either the live journey or its synthetic provider
 * fixture. Host Docker assembles images; this guest owns job Docker and quotas. */
export async function prepareLiveGoRuntime(input:{imageDirectory:string;fixtureDirectory:string;qemu:string;signal:AbortSignal}){
 assert.equal(process.platform,'linux');assert.equal(process.versions.node,'24.22.3');assert.notEqual(process.getuid?.(),0);
 await access('/dev/kvm',constants.R_OK|constants.W_OK);
 const directory=resolve(input.imageDirectory),fixtures=resolve(input.fixtureDirectory),qemu=resolve(input.qemu);
 const provenance=z.object({fullRelease:z.literal(true),installationCommit:z.string().regex(/^[a-f0-9]{40}$/),
  inputs:z.record(z.string(),z.string().regex(/^[a-f0-9]{64}$/))}).parse(JSON.parse(await readFile(join(directory,'provenance.json'),'utf8')));
 const repository=new URL('../../',import.meta.url);
 for(const [path,digest] of Object.entries(provenance.inputs))assert.equal(await sha(new URL(path,repository).pathname),digest);
 const assets=z.object({assets:z.record(z.string(),z.string()),checksums:z.record(z.string(),z.string())})
  .parse(JSON.parse(await readFile(join(directory,'assets/manifest.json'),'utf8')));
 for(const name of ['kernel','initramfs','rootfs'])assert.equal(await sha(join(directory,'assets',assets.assets[name])),assets.checksums[name]);
 const image=z.object({imageId:z.string().regex(/^sha256:[a-f0-9]{64}$/),archive:z.string().startsWith('/'),archiveSha256:z.string(),
  inputs:z.record(z.string(),z.string()),checkoutInputs:z.object({inputs:z.array(z.object({path:z.string(),digest:z.string()}))})})
  .parse(JSON.parse(await readFile(join(fixtures,'tools-image.json'),'utf8')));
 assert.equal(await sha(image.archive),image.archiveSha256);
 for(const [path,digest] of [...Object.entries(image.inputs),...image.checkoutInputs.inputs.map(value=>[value.path,value.digest] satisfies [string,string])])
  assert.equal(await sha(new URL(path,repository).pathname),digest);
 process.env.PATH=dirname(qemu)+':'+(process.env.PATH??'');
 const {httpHooks}=createHttpHooks({allowedHosts:[]});
 const vm=await VM.create({sandbox:{vmm:'qemu',qemuPath:qemu,accel:'kvm',cpu:'host',imagePath:join(directory,'assets'),netEnabled:false,autoRestart:false,
  append:`console=${process.arch==='arm64'?'ttyAMA0':'ttyS0'} initramfs_async=1 lsm=lockdown,capability,landlock,yama,apparmor apparmor=1`},
  httpHooks,vfs:null,rootfs:{mode:'cow'},tmpfs:{},env:{},cpus:2,memory:'3G',startTimeoutMs:60000});
 let pid:number|null=null,started:string|null=null,closed=false;
 async function close(){
  if(closed)return;closed=true;await vm.close();
  if(pid&&started){for(let attempt=0;attempt<100&&await birth(pid)===started;attempt++)await delay(10);assert.notEqual(await birth(pid),started);}
 }
 try{
  input.signal.throwIfAborted();await vm.start();pid=z.int().positive().parse(vm.getHostPid());started=await birth(pid);assert(started);
  assert.equal((await stat('/proc/'+pid)).uid,process.getuid?.());
  await vm.fs.writeFile('/opt/crew-owned-proof/storage.py',await readFile(new URL('ubuntu-systemd/storage.py',import.meta.url)));
  await vm.fs.writeFile('/opt/crew-owned-proof/live-go-tool.mjs',await readFile(new URL('live-go-tool.mjs',import.meta.url)));
  await vm.fs.writeFile('/opt/crew-owned-proof/live-go-image',image.imageId);
  await vm.fs.writeFile('/opt/crew-owned-proof/tools.tar',createReadStream(image.archive));
  const deployment=z.object({runtime:z.string()}).parse(JSON.parse((await vm.fs.readFile('/var/lib/crew/deployment.json')).toString('utf8')));
  async function execute(mode:string,body?:unknown){
   input.signal.throwIfAborted();
   const work=vm.exec([deployment.runtime+'/node','/opt/crew-owned-proof/live-go-tool.mjs',mode],{stdin:body!==undefined,signal:input.signal});
   if(body!==undefined){work.write(JSON.stringify(body));work.end();}
   const result=await work;
   // Discard raw child stdout/stderr on every failure. The only retained data
   // is a schema-validated success receipt, never provider/credential errors.
   if(result.exitCode!==0){
    let detail:unknown;try{detail=JSON.parse(result.stdout);}catch{}
    const failed=z.object({stage:z.enum(['accounts','storage','rootless','image','quota','seed','baseline','invoke','verify'])}).safeParse(detail);
    throw new LiveGoStageFailure('runtime_'+(failed.success?failed.data.stage:mode));
   }
   let value:unknown;try{value=JSON.parse(result.stdout);}catch{throw new Error('runtime_verification_failed');}return value;
  }
  const preflight=z.object({rootlessDocker:z.literal(true),productionToolImage:z.literal(true),actualQuotaWorkspace:z.literal(true),
   actualContainerLimits:z.literal(true),failingBaseline:z.literal(true)}).parse(await execute('prepare'));
  return {preflight,installationRevision:provenance.installationCommit,close,
   async invoke(value:unknown){
    const request=codingToolRequest.parse(value),reply=toolReply.parse(await execute('invoke',request));
    return {output:reply.output,...codingToolOutcome(reply.output,request.kind,reply.exitCode)};
   },
   async verify(){return z.object({testPassed:z.literal(true),testUnchanged:z.literal(true),sourceChanged:z.literal(true),allContainersRemoved:z.literal(true)}).parse(await execute('verify'));}};
 }catch(error){await close();if(error instanceof LiveGoStageFailure)throw error;throw new LiveGoStageFailure('runtime_setup');}
}
