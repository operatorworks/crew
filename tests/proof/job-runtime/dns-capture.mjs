import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** VM-side witness for DNS escaping any container/daemon namespace, including
 * Docker's embedded resolver. This helper is exclusive to the owned CI VM. */
export async function startDnsCapture(output) {
  assert.equal(process.getuid(),0);assert.equal(process.env.CREW_EPHEMERAL_ROOTLESS_PROBE,'1');
  const path=join(output,'vm-dns.pcap'), child=spawn('/usr/bin/tcpdump',['--immediate-mode','--time-stamp-precision=micro','-i','any','-n','-U','-s','512','-c','4096','-Z','root','-w',path,'port 53'],{env:{PATH:'/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C'},stdio:['ignore','ignore','pipe']});
  let stderr='';child.stderr.on('data',bytes=>{stderr+=bytes.toString();});
  const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
  let closed=false;
  async function close(){if(closed)return;closed=true;child.kill('SIGINT');const result=await done;await writeFile(join(output,'vm-dns-capture-stderr.txt'),stderr);return result;}
  async function positive(phase){
    const resolver=new Resolver({timeout:2000,tries:1});
    try{await resolver.resolve4('prod-capture-positive-'+phase+'.crew-probe.invalid');}catch(error){if(!['ENOTFOUND','ENODATA'].includes(error.code))throw error;}
  }
  try{
    let ready=false;
    for(let i=0;i<100;i++){if(stderr.includes('listening on any')){ready=true;break;}if(child.exitCode!==null||child.signalCode!==null)throw new Error('DNS capture exited: '+stderr);await delay(20);}
    assert.equal(ready,true,stderr);await positive('pre');
  }catch(error){await close();throw error;}
  async function finish(){
    assert.equal(child.exitCode,null,'DNS capture must remain alive for the complete runtime journey');assert.equal(child.signalCode,null);
    await positive('post');await delay(100);const stopped=await close();assert.equal(stopped.code,0,stderr);
    const bytes=await readFile(path);assert.ok(bytes.length>=24&&bytes.length<=24+4096*(512+16));
    assert.equal(bytes.subarray(0,4).toString('hex'),'d4c3b2a1');
    assert.ok(bytes.includes(Buffer.from('prod-capture-positive-pre')),'Missing VM capture positive control before job probes');
    assert.ok(bytes.includes(Buffer.from('prod-capture-positive-post')),'Missing VM capture positive control after job probes');
    assert.equal(bytes.includes(Buffer.from('prod-leak-')),false,'Tagged job DNS escaped into the VM network');
    const stats=/([0-9]+) packets dropped by kernel/.exec(stderr);assert.ok(stats,stderr);assert.equal(Number(stats[1]),0,'Dropped capture packets make the DNS witness inconclusive');
    await writeFile(join(output,'vm-dns-witness.json'),JSON.stringify({vmDnsWitness:'passed',positiveBeforeAndAfter:true,noTaggedJobDnsEscaped:true,kernelCaptureDrops:0,captureBytes:bytes.length}));
  }
  return {finish,close};
}
