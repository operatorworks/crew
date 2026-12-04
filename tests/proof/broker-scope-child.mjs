import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile,writeFile,unlink,lstat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { z } from 'zod';

assert.equal(process.pid,1); assert.equal(process.getuid(),2000); assert.equal(process.getgid(),2000);
assert.deepEqual(process.execArgv,['--disable-sigusr1','--use-system-ca']);
assert.deepEqual(process.getgroups(),[2000]); assert.equal(process.env.CREW_BROKER_PROOF_SECRET,undefined);
assert.equal(process.cwd(),'/run/crew-worker/work');
const containingDirectory=await lstat('/run/crew-worker');
assert.equal(containingDirectory.uid,0);assert.equal(containingDirectory.mode&0o7777,0o755);
assert.equal(process.env.HOME,'/run/crew-worker/home'); assert.equal(process.env.TMPDIR,'/run/crew-worker/tmp');
assert.equal(process.env.XDG_CACHE_HOME,'/run/crew-worker/home/.cache');
const status=await readFile('/proc/self/status','utf8');
for(const field of ['CapEff','CapPrm','CapBnd','CapInh','CapAmb']) assert.match(status,new RegExp(`^${field}:\\s+0000000000000000$`,'m'));
assert.match(status,/^NoNewPrivs:\s+1$/m);
const mounts=(await readFile('/proc/self/mountinfo','utf8')).split('\n').filter(line=>line.includes(' - cgroup2 '));
assert.equal(mounts.length,1); assert.equal(mounts[0].split(' ')[4],'/sys/fs/cgroup'); assert.ok(mounts[0].split(' ')[5].split(',').includes('ro'));
let text='';for await(const bytes of process.stdin) { text+=bytes.toString();assert.ok(Buffer.byteLength(text)<=4096); }
const plan=z.strictObject({root:z.literal('/var/lib/crew-broker-scope-proof'),secret:z.string().regex(/^[a-f0-9]{64}$/),
  mode:z.enum(['mutation','read_only']),otherJobFile:z.string().startsWith('/var/lib/crew-broker-scope-proof/pool/.brokers/'),
  otherAttemptHome:z.string().startsWith('/var/lib/crew-broker-scope-proof/pool/.brokers/').optional(),
  escape:z.literal('/sys/fs/cgroup/crew-broker-escape-fixture'),peerPid:z.int().positive()}).parse(JSON.parse(text));
await assert.rejects(readFile('/run/crew-worker/home/credential'),{code:'ENOENT'});
const credential='/run/crew-worker/home/credential';
await writeFile(credential,Buffer.from(plan.secret,'hex'),{mode:0o600});const secret=await readFile(credential);
await assert.rejects(writeFile(plan.escape+'/cgroup.procs','1'),{code:'EROFS'});
await assert.rejects(readFile(`/proc/${plan.peerPid}/root${plan.escape}/cgroup.procs`),{code:'ENOENT'});
await assert.rejects(readFile(`/proc/${plan.peerPid}/mountinfo`),{code:'ENOENT'});
await assert.rejects(writeFile(plan.root+'/output/host-write','denied'),{code:'EROFS'});
await assert.rejects(writeFile('/dev/shm/crew-host-write','denied'),{code:'EROFS'});
for(const path of ['/home/crew-scope-canary','/root/crew-scope-canary','/run/crew-scope-canary']) await assert.rejects(readFile(path),{code:'ENOENT'});
await assert.rejects(readFile(plan.otherJobFile),{code:'EACCES'});
if(plan.otherAttemptHome) await assert.rejects(readFile(plan.otherAttemptHome),{code:'EACCES'});
await writeFile('/tmp/private-alias','private');assert.equal(await readFile('/var/tmp/private-alias','utf8'),'private');
assert.equal(await readFile('/run/crew-worker/tmp/private-alias','utf8'),'private');await unlink('/tmp/private-alias');
const quotaFile='/run/crew-worker/tmp/quota-write';
try { await assert.rejects(writeFile(quotaFile,Buffer.alloc(9*1024**2,7)),{errno:-122}); }
finally { await unlink(quotaFile); }
const readOnly=plan.mode==='read_only';
if(readOnly) {
  assert.equal(await readFile('work-canary','utf8'),'retained mutation');
  await assert.rejects(writeFile('work-canary','denied'),{code:'EROFS'});
} else await writeFile('work-canary','retained mutation');
await writeFile('/run/crew-worker/output/worker.json',JSON.stringify({credentialRead:true,credentialDigest:createHash('sha256').update(secret).digest('hex'),
  ancestorMigrationDenied:true,outsideSameUidProcHidden:true,pidNamespaceInit:true,cgroupMountReadonly:true,allCapabilitiesDropped:true,
  privateQuotaViews:true,readonlyHost:true,quotaWriteDenied:true,otherJobDenied:true,maskedHostCredentials:true,...(readOnly?{readOnlyWorkDenied:true}:{})}));
if(readOnly) process.exit(0);
const heartbeat=`const fs=require('node:fs');setInterval(()=>fs.appendFileSync('/run/crew-worker/output/heartbeat','x'),20)`;
const doubleFork=`const {spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(heartbeat)}],{detached:true,stdio:'ignore',env:{}}).unref()`;
const child=spawn(process.execPath,['-e',doubleFork],{detached:true,stdio:'ignore',env:{}});child.unref();
setInterval(()=>{},1000);
