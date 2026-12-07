import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { VM } from "@earendil-works/gondolin";
import { z } from "zod";

async function birth(pid:number){
  try {const stat=await readFile(`/proc/${pid}/stat`,'utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];}
  catch(error){if(error instanceof Error && 'code' in error && error.code==='ENOENT')return null;throw error;}
}
async function reaped(pid:number,original:string){
  for(let retry=0;retry<100 && await birth(pid)===original;retry++)await delay(10);
  assert.notEqual(await birth(pid),original);
}

/** Filesystem/lease experiment only. This does not import SQL generations,
 * validate old broker receipts or qualify a coordinated installation restore. */
export async function reopenColdWorkspace(input:{vm:VM;directory:string;prefix:string;pid:number;birth:string}){
  let restored:VM|null=null,pid:number|null=null,originalBirth:string|null=null,succeeded=false;
  const base='/var/lib/crew-candidate-allocator-proof',pool=base+'/pool',backing=base+'/backing.img';
  const bytes=268435456;
  try {
    const sync=await input.vm.exec(['/bin/sync']);assert.equal(sync.exitCode,0,sync.stderr);
    const checkpoint=await input.vm.checkpoint(join(input.directory,'workspace-cold.qcow2'));
    await reaped(input.pid,input.birth);
    restored=await checkpoint.resume<VM>();await restored.start();
    pid=z.int().positive().parse(restored.getHostPid());originalBirth=await birth(pid);assert.ok(originalBirth);
    const vm=restored;
    async function command(args:string[]){const result=await vm.exec(args,{env:{},signal:AbortSignal.timeout(30000)});assert.equal(result.exitCode,0,result.stderr);return result.stdout.trim();}
    const saved=z.object({bootId:z.uuid(),stateInode:z.string()}).parse(JSON.parse(await vm.fs.readFile(base+'/cold.json',{encoding:'utf8'})));
    const bootId=await command(['/bin/cat','/proc/sys/kernel/random/boot_id']);assert.notEqual(bootId,saved.bootId);
    // Deliberately change both journal and backing-file inodes. Preserve raw
    // workspace filesystem bytes, not the source VM's Root-directory identity.
    await command(['/bin/mv',base+'/state',base+'/state-before-copy']);
    await command(['/bin/cp','-a',base+'/state-before-copy',base+'/state']);
    assert.notEqual(String((await vm.fs.stat(base+'/state')).ino),saved.stateInode);
    const oldBacking=String((await vm.fs.stat(backing)).ino);
    await command(['/bin/mv',backing,backing+'.before-copy']);
    await command(['/bin/cp',backing+'.before-copy',backing]);await command(['/bin/chmod','0600',backing]);
    await command(['/usr/bin/fallocate','-l',String(bytes),backing]);
    assert.notEqual(String((await vm.fs.stat(backing)).ino),oldBacking);
    await command(['/bin/sync']);await command(['/sbin/modprobe','loop']);
    const inspect=()=>vm.exec([input.prefix+'/bin/capabilities',input.prefix+'/bin/job-workspace','serve',pool,
      input.prefix+'/bin/node',input.prefix+'/tests/proof/workspace-cold-restore-guest.mts',base+'/config.json'],
      {env:{CREW_CANDIDATE_ALLOCATOR_FIXTURE:'1'},signal:AbortSignal.timeout(30000)});
    async function mount(loop:string){
      await command(['/sbin/losetup',loop,backing]);
      await vm.fs.writeFile('/sys/block/'+loop.split('/').at(-1)+'/queue/discard_max_bytes','0');
      await command(['/bin/mount','-t','ext4','-o','nodev,nosuid,prjquota',loop,pool]);
    }
    async function unmount(loop:string){await command(['/bin/umount',pool]);await command(['/sbin/losetup','-d',loop]);}
    await mount('/dev/loop0');
    let positive:z.infer<typeof positiveSchema>;
    try {const result=await inspect();assert.equal(result.exitCode,0,result.stderr);positive=positiveSchema.parse(JSON.parse(result.stdout));}
    finally {await unmount('/dev/loop0');}
    await mount('/dev/loop1');
    try {const refused=await inspect();assert.notEqual(refused.exitCode,0,'Changed device must not inherit old lease authority');assert.match(refused.stderr,/host_unqualified/);}
    finally {await unmount('/dev/loop1');}
    const evidence={...positive,sourceVmReaped:true,distinctKernelBootIds:true,logicalJournalCopyNewInode:true,
      rawBackingCopyNewInode:true,changedDeviceRefused:true,networkEnabled:false,
      productionSqlRestore:'not_exercised',brokerGenerationImport:'not_exercised',sourceFencingProtocol:'not_exercised'};
    succeeded=true;return {vm,pid,birth:originalBirth,evidence};
  } finally {
    if(!succeeded && restored){await restored.close();if(pid && originalBirth)await reaped(pid,originalBirth);}
  }
}
const positiveSchema=z.strictObject({actualAllocatorReopened:z.literal(true),exactWorkspaceLease:z.literal(true),
  exactBrokerLease:z.literal(true),uncommittedBytesPreserved:z.literal(true)});
