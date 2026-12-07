import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFile, writeFile, access, stat, mkdir, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const base = '/opt/crew-rootless-probe-29.10.1/quota-fixtures';
const configPath = '/etc/crew/workspaces.json', unit = 'crew-workspace-allocator.service';
const helper = '/opt/crew/runtime/bin/job-workspace', node = '/opt/crew/runtime/bin/node';
const ready = join(base,'public-freeze-fault-ready'), finished = join(base,'public-freeze-fault-finished');
const observed = '/var/lib/crew/workspace-state/public-freeze-pause-observed';
const pauseHelper = join(base,'public-freeze-pause-helper');
const crashDirectory = '/run/systemd/system/crew-workspace-allocator.service.d';
const crashOverride = join(crashDirectory,'crew-public-freeze-crash.conf');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const command = (...args) => execFileSync('/usr/bin/systemctl',args,{ encoding:'utf8', timeout:30000, env:{} });
async function exists(path) { try { await access(path); return true; } catch(error) { if(error.code==='ENOENT')return false;throw error; } }
async function until(check,signal) {
  const deadline = Date.now()+180000;
  while(Date.now()<deadline) { signal.throwIfAborted();const result=await check();if(result)return result;await delay(20,undefined,{signal}); }
  throw new Error('Owned public-freeze fault deadline');
}
function ownedHost() {
  assert.equal(process.getuid(),0);assert.equal(process.env.CREW_EPHEMERAL_ROOTLESS_PROBE,'1');
  assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
}

export async function startPublicFreezeFault(output) {
  ownedHost();assert.ok(output.endsWith('/crew-workspace-allocator'));
  assert.equal(await exists(ready),false);assert.equal(await exists(finished),false);
  const child=spawn(node,[fileURLToPath(import.meta.url),'--watch',output],{ env:{ CREW_EPHEMERAL_ROOTLESS_PROBE:'1',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted' },stdio:['ignore','pipe','pipe'] });
  let stdout='',stderr='',closed=false;child.stdout.on('data',bytes=>stdout+=bytes);child.stderr.on('data',bytes=>stderr+=bytes);
  const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>{closed=true;resolve({code,signal});});});
  const done=(async()=>{const result=await exited;assert.equal(result.code,0,stderr);assert.equal(result.signal,null);assert.equal(stdout,'');return JSON.parse(await readFile(finished,'utf8'));})();
  void done.catch(()=>{});
  let closing;
  const close=()=>closing??=(async()=>{
    if(!closed)child.kill('SIGTERM');const result=await exited;
    await writeFile(join(output,'public-freeze-fault-stderr.log'),stderr.slice(-32768));
    await writeFile(join(output,'public-freeze-fault-lifecycle.json'),JSON.stringify({pid:child.pid,...result,ready:await exists(ready),finished:await exists(finished)}));
  })();
  try {
    await until(async()=>{if(closed)await done;return exists(ready);},AbortSignal.timeout(30000));
    return {done,close};
  } catch(error) {await close();throw error;}
}

if(process.argv[2]==='--watch') {
  ownedHost();const output=process.argv[3];assert.ok(output.endsWith('/crew-workspace-allocator'));
  const original=await readFile(configPath),config=JSON.parse(original);
  assert.equal(config.version,3);assert.equal(config.stateDirectory,'/var/lib/crew/workspace-state');
  assert.equal(config.pool.path,'/var/lib/crew/workspaces');assert.equal(config.helper,helper);
  assert.match(config.databaseUrl,/^postgres:\/\/postgres:fixture-only@127\.0\.0\.1:/);
  const abort=new AbortController();process.once('SIGTERM',()=>abort.abort());
  let changed=false,sourcePath,sourceBytes,crashConfigured=false,crashDirectoryCreated=false;
  async function clearCrashOverride() {
    if(!crashConfigured)return;
    await unlink(crashOverride);crashConfigured=false;
    if(crashDirectoryCreated)await rmdir(crashDirectory);
    command('daemon-reload');
  }
  try {
    await writeFile(pauseHelper,`#!/bin/sh
set -eu
if [ "$1" = verify-candidates ]; then
 ${helper} "$@" > /var/lib/crew/workspace-state/public-freeze-project-readback.json
 printf ready > ${observed}
 while :; do sleep 1; done
fi
exec ${helper} "$@"
`,{mode:0o555,flag:'wx'});
    await writeFile(configPath,JSON.stringify({...config,helper:pauseHelper}),{mode:0o600});changed=true;
    command('restart',unit);await until(()=>exists('/run/crew-workspace/allocator.sock'),abort.signal);
    await writeFile(ready,'ready');await until(()=>exists(observed),abort.signal);
    const registryPath=join(config.stateDirectory,'candidates.json');
    const pending=JSON.parse(await readFile(registryPath,'utf8')).jobs.flatMap(job=>job.attempts)
      .filter(attempt=>attempt.version===2&&attempt.phase.kind==='intent'&&attempt.phase.start);
    assert.equal(pending.length,1);const attempt=pending[0];
    assert.match(attempt.jobId,/^[a-f0-9-]{36}$/);assert.match(attempt.candidateId,/^[a-f0-9-]{36}$/);
    assert.equal(attempt.nonce,attempt.phase.start.nonce);assert.equal(attempt.authority.instanceId,attempt.phase.start.instanceId);
    assert.equal(Number(command('show',unit,'--property=MainPID','--value').trim()),attempt.actor.pid);
    assert.match(await readFile(`/proc/${attempt.actor.pid}/status`,'utf8'),/^Uid:\s+0\s+0\s+0\s+0$/m);
    const root=join(config.pool.path,attempt.jobId),manifestPath=join(root,'candidates',attempt.candidateId+'.json');
    const before=await readFile(manifestPath),manifest=JSON.parse(before);
    const project=JSON.parse(await readFile(join(config.stateDirectory,'public-freeze-project-readback.json'),'utf8'));
    assert.equal(project.projectQuota,true);assert.equal(project.manifests,1);
    for(const entry of manifest.entries) {
      assert.match(entry.digest,/^[a-f0-9]{64}$/);const blob=join(root,'candidates/objects',entry.digest),bytes=await readFile(blob),metadata=await stat(blob);
      assert.equal(hash(bytes),entry.digest);assert.equal(bytes.length,entry.bytes);assert.equal(metadata.uid,0);assert.equal(metadata.mode&0o7777,0o400);
    }
    sourcePath=join(root,'workspace/README.md');sourceBytes=await readFile(sourcePath);
    const readme=manifest.entries.find(entry=>entry.path==='README.md');assert.ok(readme);assert.equal(readme.digest,hash(sourceBytes));
    // A normal stop now drains and records the interrupted copy. This fault
    // specifically requires death before that record can be settled.
    crashDirectoryCreated=Boolean(await mkdir(crashDirectory,{recursive:true,mode:0o755}));
    await writeFile(crashOverride,'[Service]\nKillSignal=SIGKILL\n',{mode:0o644,flag:'wx'});crashConfigured=true;
    command('daemon-reload');command('stop',unit);await clearCrashOverride();
    assert.throws(()=>process.kill(attempt.actor.pid,0),error=>error.code==='ESRCH');
    const killed=JSON.parse(await readFile(registryPath,'utf8')).jobs.flatMap(job=>job.attempts).find(item=>item.attemptId===attempt.attemptId);
    assert.equal(killed.phase.kind,'intent');assert.deepEqual(killed.phase.start,attempt.phase.start);
    await writeFile(sourcePath,'Mutable workspace changed after the Root copy\n');
    await writeFile(configPath,original);changed=false;command('start',unit);
    await until(()=>exists('/run/crew-workspace/allocator.sock'),abort.signal);
    const recovered=await until(async()=>{
      const saved=JSON.parse(await readFile(registryPath,'utf8')).jobs.flatMap(job=>job.attempts).find(item=>item.attemptId===attempt.attemptId);
      return saved?.phase.kind==='completed'||saved?.phase.kind==='retired' ? saved : undefined;
    },abort.signal);
    assert.deepEqual(recovered.phase.start,attempt.phase.start);assert.equal(recovered.nonce,attempt.nonce);
    assert.equal(recovered.phase.settlement.actor.pid,attempt.actor.pid);
    assert.notEqual(recovered.phase.settlement.observedBy.pid,attempt.actor.pid);assert.equal(recovered.phase.settlement.noActiveCopy,true);
    assert.equal(hash(await readFile(manifestPath)),hash(before));
    assert.notEqual(hash(await readFile(sourcePath)),readme.digest);
    await writeFile(sourcePath,sourceBytes);sourceBytes=undefined;
    const evidence={actualRootCopy:true,originalNonceRetained:true,actualServiceDeath:true,copySettledAfterRestart:true,
      originalCandidateSurvivedWorkspaceChange:true,actualKernelProjectInheritance:true,project,attemptId:attempt.attemptId,candidateId:attempt.candidateId,
      oldActor:attempt.actor,newObserver:recovered.phase.settlement.observedBy};
    await writeFile(join(output,'public-freeze-fault.json'),JSON.stringify(evidence));await writeFile(finished,JSON.stringify(evidence));
  } finally {
    await clearCrashOverride();
    if(sourceBytes)await writeFile(sourcePath,sourceBytes);
    if(changed){await writeFile(configPath,original);command('restart',unit);}
  }
}
