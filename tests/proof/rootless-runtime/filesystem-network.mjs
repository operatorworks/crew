import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,accessSync,constants} from 'node:fs';
import {networkInterfaces,hostname} from 'node:os';
import {createConnection} from 'node:net';
const expected=process.env.CREW_EXPECTED_JOB;
assert.ok(expected==='A'||expected==='B');
assert.equal(readFileSync('/workspace/source.txt','utf8'),expected);
for(const path of [process.env.CREW_HOST_SENTINEL,process.env.CREW_SIBLING_PATH,'/workspace/escape','/var/run/docker.sock',process.env.CREW_ROOTLESS_SOCKET]){
 assert.ok(path);
 assert.throws(()=>accessSync(path,constants.R_OK),'unexpected host/sibling/socket access');
}
for(const path of ['/etc/crew-root-write','/sys/fs/cgroup/cgroup.procs']){
 assert.throws(()=>writeFileSync(path,'1'),'unexpected writable root/cgroup filesystem');
}
const status=readFileSync('/proc/self/status','utf8');
assert.match(status,/^CapEff:\s+0+$/m);
assert.match(status,/^NoNewPrivs:\s+1$/m);
assert.notEqual(process.getuid(),0);
assert.ok(Object.values(networkInterfaces()).flat().every(address=>address.internal),'non-loopback interface present');
async function denied(host,port){
 const outcome=await new Promise(resolve=>{
  const socket=createConnection({host,port});
  let done=false;
  const finish=result=>{if(done)return;done=true;socket.destroy();resolve(result);};
  socket.setTimeout(750,()=>finish('timeout'));
  socket.once('connect',()=>finish('connected'));
  socket.once('error',error=>finish(error.code));
 });
 assert.notEqual(outcome,'connected',`unexpected network access to ${host}`);
 assert.notEqual(outcome,'timeout',`denial not established for ${host}`);
 return {host,port,outcome};
}
const refused=await Promise.all([['127.0.0.1',5432],['::1',5432],['169.254.169.254',80],['192.0.2.1',443],['2001:db8::1',443]].map(([host,port])=>denied(host,port)));
writeFileSync('/workspace/source.txt',expected+'-edited');
console.log(JSON.stringify({job:expected,hostname:hostname(),uid:process.getuid(),filesystem:'isolated',network:'none',refused}));
