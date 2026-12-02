import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {constants as osConstants} from 'node:os';
assert.ok(Number.isInteger(osConstants.errno.EDQUOT)&&osConstants.errno.EDQUOT>0);
function quotaError(error){
 assert.ok(error instanceof Error);
 assert.equal(error.errno,-osConstants.errno.EDQUOT);
 return {code:'EDQUOT',errno:error.errno,nodeCode:error.code};
}
const project=Number(process.env.CREW_PROJECT);
const phase=process.env.CREW_PHASE;
const marker=process.env.CREW_MARKER;
assert.ok(project===10001||project===10002);
assert.ok(typeof marker==='string'&&/^[a-z0-9-]{1,64}$/.test(marker));
assert.equal(process.getuid(),65534);assert.notEqual(fs.readlinkSync('/proc/self/ns/user'),process.env.CREW_INITIAL_USER_NAMESPACE);
const status=fs.readFileSync('/proc/self/status','utf8');
assert.match(status,/^CapEff:\s+0+$/m);assert.match(status,/^NoNewPrivs:\s+1$/m);
assert.equal(fs.readFileSync('/workspace/.quota-marker','utf8'),`${marker}:${project}\n`);
for(const path of [process.env.CREW_RAW_DEVICE,process.env.CREW_SIBLING_PATH,'/workspace/sibling-escape']){
 assert.ok(typeof path==='string'&&path.startsWith('/'));
 assert.throws(()=>fs.openSync(path,'r'),error=>error?.code==='ENOENT'||error?.code==='EACCES');
}
const output={project,phase,userNamespace:fs.readlinkSync('/proc/self/ns/user')};
const boundary=mode=>JSON.parse(execFileSync('/probe/project-boundary',[String(project),process.env.CREW_DEVICE,process.env.CREW_LOOP_MINOR,mode],{encoding:'utf8',timeout:5000}));
const syncDir=path=>{const fd=fs.openSync(path,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}};
const save=()=>fs.writeFileSync('/state/result.json',JSON.stringify({...output,passed:true},null,2));
if(phase==='metadata'){
 output.boundary=boundary('initialize');
}else if(phase==='inode-fill'){
 fs.mkdirSync('/workspace/cache/inode-probe');let count=0;let quota=false;
 for(;count<256;count++){
  try{const fd=fs.openSync(`/workspace/cache/inode-probe/inode-${String(count).padStart(3,'0')}`,'wx',0o600);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
  catch(error){output.inodeError=quotaError(error);quota=true;break;}
 }
 assert.ok(quota&&count>0&&count<256);syncDir('/workspace/cache/inode-probe');output.inodeEDQUOT=true;output.created=count;
}else if(phase==='inode-reclaim'){
 const names=fs.readdirSync('/workspace/cache/inode-probe');assert.ok(names.length>0&&names.length<256);
 for(const name of names){assert.match(name,/^inode-\d{3}$/);fs.unlinkSync('/workspace/cache/inode-probe/'+name);}
 syncDir('/workspace/cache/inode-probe');output.reclaimed=names.length;
}else if(['write-before','write-after','fill','retry'].includes(phase)){
 const expectQuota=phase==='fill'||phase==='retry';
 const paths=phase==='fill'?['workspace/fill.bin','home/fill.bin','cache/fill.bin']:phase==='retry'?['workspace/retry.bin']:phase==='write-before'?['workspace/before.bin']:['home/after.bin'];
 const chunks=phase==='write-before'?2:phase==='write-after'?8:phase==='retry'?4:96;
 const opened=paths.map(path=>({path,fd:fs.openSync('/workspace/'+path,'wx',0o600)}));
 const chunk=Buffer.alloc(1024*1024,project===10001?0x41:0x42);let written=0,durable=0,syncs=0;let quota;
 try{
  outer:for(let i=0;i<chunks;i++){
   const current=opened[i%opened.length];let offset=0;
   while(offset<chunk.length){
    try{const n=fs.writeSync(current.fd,chunk,offset,chunk.length-offset,null);assert.ok(n>0);offset+=n;written+=n;}
    catch(error){quota={...quotaError(error),at:'write'};break outer;}
   }
   try{fs.fsyncSync(current.fd);durable=written;syncs++;}
   catch(error){quota={...quotaError(error),at:'fsync'};break;}
  }
  for(const item of opened){try{fs.fsyncSync(item.fd);}catch(error){const failure=quotaError(error);assert.ok(expectQuota);quota??={...failure,at:'final-fsync'};}}
 }finally{for(const item of opened)fs.closeSync(item.fd);}
 assert.ok(syncs>0||phase==='retry');assert.equal(Boolean(quota),expectQuota);
 if(expectQuota)assert.ok(written<chunks*chunk.length);else assert.equal(written,chunks*chunk.length);
 for(const path of ['workspace','home','cache'])syncDir('/workspace/'+path);
 Object.assign(output,{bytesWritten:written,durableBytes:durable,fsyncSuccesses:syncs,quota:quota??null});
}else if(phase==='persistent-verify'){
 output.boundary=boundary('verify');let total=0;let files=0;
 for(const path of ['workspace/fill.bin','home/fill.bin','cache/fill.bin','workspace/retry.bin','workspace/before.bin','home/after.bin']){
  const full='/workspace/'+path;if(!fs.existsSync(full))continue;const fd=fs.openSync(full,'r');
  try{const info=fs.fstatSync(fd);assert.ok(info.isFile()&&info.size<=96*1024*1024);total+=info.size;files++;
   if(info.size){const b=Buffer.alloc(1);assert.equal(fs.readSync(fd,b,0,1,0),1);assert.equal(b[0],project===10001?0x41:0x42);assert.equal(fs.readSync(fd,b,0,1,info.size-1),1);assert.equal(b[0],project===10001?0x41:0x42);}
  }finally{fs.closeSync(fd);}
 }
 assert.ok(files>=3&&total>=(project===10001?24:12)*1024*1024);Object.assign(output,{persistedBytes:total,files});
}else throw new Error('unknown fixed quota phase');
save();
