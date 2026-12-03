import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile,writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { z } from 'zod';

assert.equal(process.pid,1); assert.equal(process.getuid(),1000); assert.equal(process.getgid(),1000);
assert.deepEqual(process.getgroups(),[1000]); assert.equal(process.env.CREW_BROKER_PROOF_SECRET,undefined);
assert.equal(process.cwd(),'/');
const status=await readFile('/proc/self/status','utf8');
for(const field of ['CapEff','CapPrm','CapBnd','CapInh','CapAmb']) assert.match(status,new RegExp(`^${field}:\\s+0000000000000000$`,'m'));
assert.match(status,/^NoNewPrivs:\s+1$/m);
const mounts=(await readFile('/proc/self/mountinfo','utf8')).split('\n').filter(line=>line.includes(' - cgroup2 '));
assert.equal(mounts.length,1); assert.equal(mounts[0].split(' ')[4],'/sys/fs/cgroup'); assert.ok(mounts[0].split(' ')[5].split(',').includes('ro'));
let text='';for await(const bytes of process.stdin) { text+=bytes.toString();assert.ok(Buffer.byteLength(text)<=4096); }
const plan=z.strictObject({root:z.literal('/var/lib/crew-broker-scope-proof'),credential:z.literal('/var/lib/crew-broker-scope-proof/credential'),
  escape:z.literal('/sys/fs/cgroup/crew-broker-escape-fixture'),peerPid:z.int().positive()}).parse(JSON.parse(text));
const secret=await readFile(plan.credential);
await assert.rejects(writeFile(plan.escape+'/cgroup.procs','1'),{code:'EROFS'});
await assert.rejects(readFile(`/proc/${plan.peerPid}/root${plan.escape}/cgroup.procs`),{code:'ENOENT'});
await assert.rejects(readFile(`/proc/${plan.peerPid}/mountinfo`),{code:'ENOENT'});
await writeFile(plan.root+'/output/worker.json',JSON.stringify({credentialRead:true,credentialDigest:createHash('sha256').update(secret).digest('hex'),
  ancestorMigrationDenied:true,outsideSameUidProcHidden:true,pidNamespaceInit:true,cgroupMountReadonly:true,allCapabilitiesDropped:true}));
const heartbeat=`const fs=require('node:fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(plan.root+'/output/heartbeat')},'x'),20)`;
const doubleFork=`const {spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(heartbeat)}],{detached:true,stdio:'ignore',env:{}}).unref()`;
const child=spawn(process.execPath,['-e',doubleFork],{detached:true,stdio:'ignore',env:{}});child.unref();
setInterval(()=>{},1000);
