import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, chownSync, renameSync, rmdirSync, statSync, unlinkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { request } from 'node:http';
import { startDnsCapture } from './dns-capture.mjs';
import { startOwnedBroker } from './broker-service.mjs';
import { startPublicFreezeFault, stopAllocatorAbruptly } from './public-freeze-fault.mjs';

assert.equal(process.getuid(), 0); assert.equal(process.env.CREW_EPHEMERAL_ROOTLESS_PROBE, '1');
const base = process.env.CREW_ALLOCATOR_PROOF_ROOT, output = process.env.CREW_ALLOCATOR_PROOF_OUTPUT;
assert.equal(base, '/opt/crew-rootless-probe-29.10.1/quota-fixtures');
assert.ok(output.endsWith('/crew-workspace-allocator'));
const configPath = '/etc/crew/workspaces.json', config = JSON.parse(readFileSync(configPath, 'utf8'));
const realHelper = '/opt/crew/runtime/bin/job-workspace', node = '/opt/crew/runtime/bin/node';
const jobA = randomUUID(), jobB = randomUUID(), deniedJob = randomUUID();
const scenario = process.env.CREW_RUNTIME_SCENARIO ?? 'baseline';
assert.ok(['baseline', 'retained-stop'].includes(scenario));
const jobs = join(config.stateDirectory, 'jobs');
const childScript = '/opt/crew/current/tests/proof/rootless-quota/allocator-child.mts', control = '/etc/crew/test-request.json';
const pauseMode = join(base, 'pause-mode'), observed = join(base, 'pause-observed');
const original = readFileSync(configPath);
const children = new Map(); let unitStarted = false, evidence, childSequence = 0, dnsCapture, ownedBroker, freezeFault;
const command = (file, args, options = {}) => execFileSync(file, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, ...options });
function configured(helper = realHelper) { writeFileSync(configPath, JSON.stringify({ ...config, helper }), { mode: 0o600 }); }
function begin(kind, jobId) {
  const sequence = ++childSequence;
  if (existsSync('/etc/crew/child-diagnostic.json')) unlinkSync('/etc/crew/child-diagnostic.json');
  writeFileSync(control, JSON.stringify({ kind, jobId }), { mode: 0o600 });
  const child = spawn(realHelper, ['serve', config.pool.path, node, childScript, configPath], { detached: true, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
  const done = new Promise((resolveDone, reject) => { child.once('error', reject); child.once('close', (code, signal) => {
    children.delete(child); const result = { code, signal, stdout, stderr };
    writeFileSync(join(output, `child-${sequence}.json`), JSON.stringify(result));
    const diagnostic = '/etc/crew/child-diagnostic.json';
    if (existsSync(diagnostic)) writeFileSync(join(output, `child-${sequence}-descriptor.json`), readFileSync(diagnostic));
    resolveDone(result);
  }); });
  children.set(child, done); return { child, done };
}
async function call(kind, jobId, expected = 0) {
  const { done } = begin(kind, jobId); const result = await done;
  assert.equal(result.code, expected, result.stderr + result.stdout);
  return JSON.parse(result.stdout.trim());
}
async function until(check, timeoutMs = 10000) { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (check()) return; await new Promise(resolveDone => setTimeout(resolveDone, 30)); } throw new Error('allocator fixture deadline'); }
function usage(projectId) { return JSON.parse(command(realHelper, ['usage', config.pool.path, config.pool.device, String(projectId)])); }
function registry() { return JSON.parse(readFileSync(join(config.stateDirectory, 'registry.json'), 'utf8')); }
function reservation(jobId) { return JSON.parse(readFileSync(join(jobs, jobId + '.json'), 'utf8')); }
function kernelGroupGone(pid) { try { process.kill(-pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } }
async function crash(jobId, mode) {
  writeFileSync(pauseMode, mode);
  configured(join(base, 'pause-helper'));
  const { child, done } = begin('allocate', jobId);
  await Promise.race([until(() => existsSync(observed) && readFileSync(observed, 'utf8').trim() === mode),
    done.then(result => { throw new Error(`Allocator child exited before ${mode} pause: ${JSON.stringify(result)}`); })]);
  const saved = reservation(jobId); assert.equal(saved.phase, 'intent');
  const before = usage(saved.projectId);
  if (mode === 'before') assert.equal(before.hardBytes, 0); else { assert.equal(before.hardBytes, config.limits.bytes); assert.ok(existsSync(join(config.pool.path, jobId, 'workspace'))); }
  // While this real owner is alive, another process cannot acquire the pool lock.
  const collision = spawn(realHelper, ['serve', config.pool.path, node, childScript, configPath], { env: {}, stdio: ['ignore', 'ignore', 'pipe'] });
  let collisionError = ''; collision.stderr.on('data', value => { collisionError += value; });
  const collisionCode = await new Promise((resolveDone, reject) => { collision.once('error', reject); collision.once('close', resolveDone); });
  assert.equal(collisionCode, 1); assert.match(collisionError, /allocator_already_running/);
  process.kill(-child.pid, 'SIGKILL'); const stopped = await done; assert.equal(stopped.signal, 'SIGKILL');
  await until(() => kernelGroupGone(child.pid));
  configured();
  const resumed = (await call('allocate', jobId)).result;
  assert.equal(resumed.projectId, saved.projectId); assert.equal(resumed.phase, 'ready');
  writeFileSync(join(output, `${mode}-crash.json`), JSON.stringify({ jobId, projectId: saved.projectId, intent: saved, kernelBefore: before, resumed, killedGroupGone: true, competingOwnerRefused: true }, null, 2));
  return resumed;
}
const containers = [];
function docker(...args) {
  return command('/usr/sbin/runuser', ['--user', 'crew-rootless-probe', '--', '/usr/bin/env', '-i',
    'HOME=/home/crew-rootless-probe', 'PATH=/opt/crew-rootless-probe-29.10.1/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    `XDG_RUNTIME_DIR=/run/user/${config.execution.uid}`, `DOCKER_HOST=unix:///run/user/${config.execution.uid}/docker.sock`,
    '/opt/crew-rootless-probe-29.10.1/bin/docker', ...args]);
}
function container(lease, fill) {
  const script = `import assert from 'node:assert/strict';import fs from 'node:fs';import {constants} from 'node:os';
assert.equal(process.getuid(),65534);for(const path of ['/workspace','/home/job','/cache'])assert.equal(fs.statSync(path).uid,65534);
assert.equal(fs.existsSync('/run/crew-workspace/allocator.sock'),false);assert.equal(fs.existsSync('${config.backing.path}'),false);
fs.writeFileSync('/workspace/identity','${lease.jobId}');let count=0,quota=false;const block=Buffer.alloc(1048576,0x73);
for(let i=0;i<${fill ? 64 : 1};i++){const dir=['/workspace','/home/job','/cache'][i%3];const fd=fs.openSync(dir+'/fill','a');try{fs.writeSync(fd,block);fs.fsyncSync(fd);count++;}catch(error){if(error.errno!==-constants.errno.EDQUOT)throw error;quota=true;break;}finally{fs.closeSync(fd);}}
assert.equal(quota,${fill});console.log(JSON.stringify({writes:count,quota,uid:process.getuid(),privateSocketAbsent:true,backingAbsent:true}));`;
  const id = docker('create', '--name', `crew-allocator-${fill ? 'a' : 'b'}`, '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', '65534:65534', '--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--pids-limit', '64', '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m',
    '--env', 'HOME=/home/job', '--env', 'NODE_OPTIONS=', '--env', 'NODE_PATH=',
    '--mount', `type=bind,source=${lease.root}/workspace,target=/workspace`, '--mount', `type=bind,source=${lease.root}/home,target=/home/job`, '--mount', `type=bind,source=${lease.root}/cache,target=/cache`,
    'node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496', 'node', '--input-type=module', '-e', script).trim();
  assert.match(id, /^[a-f0-9]{64}$/); containers.push(id); docker('start', id);
  assert.equal(docker('wait', id).trim(), '0');
  const inspect = JSON.parse(docker('inspect', id))[0]; assert.equal(inspect.State.Running, false); assert.equal(inspect.State.Pid, 0);
  writeFileSync(join(output, `${fill ? 'a' : 'b'}-container.json`), JSON.stringify(inspect));
  return JSON.parse(docker('logs', id));
}
function socketCall(jobId, body = '{}', route = `/v1/workspaces/${jobId}`) {
  return new Promise((resolveDone, reject) => {
    const req = request({ socketPath: '/run/crew-workspace/allocator.sock', path: route, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, response => {
      let text = ''; response.on('data', bytes => { text += bytes; }); response.on('end', () => resolveDone({ status: response.statusCode, body: JSON.parse(text) }));
      response.once('aborted', () => reject(new Error('Unix API reply lost'))); response.once('error', reject);
    }); req.on('error', reject); req.setTimeout(10000, () => req.destroy(new Error('Unix API deadline'))); req.end(body);
  });
}
try {
  const a = await crash(jobA, 'before'), b = await crash(jobB, 'after');
  assert.notEqual(a.projectId, b.projectId); assert.equal(registry().nextProjectId, b.projectId + 1);
  const repeated = (await call('parallel', jobA)).result; assert.equal(repeated.length, 6); assert.ok(repeated.every(item => item.projectId === a.projectId));
  const beforeCapacity = readFileSync(join(config.stateDirectory, 'registry.json'));
  assert.equal((await call('allocate', deniedJob, 1)).code, 'workspace_capacity');
  assert.deepEqual(readFileSync(join(config.stateDirectory, 'registry.json')), beforeCapacity); assert.equal(existsSync(join(jobs, deniedJob + '.json')), false);
  const fillA = container(a, true), siblingB = container(b, false); assert.equal(fillA.quota, true); assert.equal(siblingB.quota, false);
  const quotaA = usage(a.projectId), quotaB = usage(b.projectId); assert.equal(quotaA.hardBytes, config.limits.bytes); assert.ok(quotaA.spaceBytes <= quotaA.hardBytes); assert.ok(quotaB.spaceBytes < quotaB.hardBytes);
  for (const directory of [config.stateDirectory, jobs, config.pool.path]) writeFileSync(join(directory, '.allocator-' + randomUUID()), '{incomplete', { mode: 0o600 });
  await call('allocate', jobA); assert.equal(registry().nextProjectId, b.projectId + 1);
  const unknown = join(config.pool.path, 'unknown-workspace'); mkdirSync(unknown, { mode: 0o700 });
  assert.equal((await call('preflight', undefined, 1)).code, 'allocator_recovery_required'); rmdirSync(unknown);
  const savedRegistry = join(config.stateDirectory, 'registry.saved'); renameSync(join(config.stateDirectory, 'registry.json'), savedRegistry);
  assert.equal((await call('preflight', undefined, 1)).code, 'allocator_recovery_required'); renameSync(savedRegistry, join(config.stateDirectory, 'registry.json'));
  assert.deepEqual(readFileSync(join(config.stateDirectory, 'registry.json')), beforeCapacity);
  configured();
  command('/usr/bin/systemctl', ['daemon-reload']); unitStarted = true; command('/usr/bin/systemctl', ['start', 'crew-workspace-allocator.service']);
  await until(() => existsSync('/run/crew-workspace/allocator.sock'));
  const api = await socketCall(jobA); assert.equal(api.status, 200); assert.equal(api.body.projectId, a.projectId);
  assert.equal((await socketCall(jobA, '{"bytes":1}')).status, 400);
  assert.equal((await socketCall(deniedJob)).status, 429);
  const socket = statSync('/run/crew-workspace/allocator.sock'); assert.equal(socket.uid, 0); assert.equal(socket.gid, config.execution.gid); assert.equal(socket.mode & 0o777, 0o660);
  const allowed = JSON.parse(command('/usr/sbin/runuser', ['--user', 'crew-rootless-probe', '--', '/usr/bin/env', '-i', node, '-e',
    `require('node:http').request({socketPath:'/run/crew-workspace/allocator.sock',path:'/v1/workspaces/${jobA}',method:'POST'},r=>{let text='';r.on('data',b=>text+=b);r.on('end',()=>{if(r.statusCode!==200)process.exit(44);console.log(text)})}).on('error',()=>process.exit(45)).end('{}')`]));
  assert.equal(allowed.projectId, a.projectId);
  const rejected = command('/usr/sbin/runuser', ['--user', 'nobody', '--', node, '-e', `require('node:net').createConnection('/run/crew-workspace/allocator.sock').on('connect',()=>process.exit(42)).on('error',e=>{if(e.code!=='EACCES')process.exit(43);console.log('private socket denied')})`]); assert.match(rejected, /private socket denied/);
  writeFileSync(join(output, 'unit-security.txt'), command('/usr/bin/systemctl', ['show', 'crew-workspace-allocator.service', '-p', 'NoNewPrivileges', '-p', 'ProtectSystem', '-p', 'ProtectHome', '-p', 'CapabilityBoundingSet', '-p', 'RestrictAddressFamilies']));
  writeFileSync(join(output, 'api.json'), JSON.stringify(api));
  writeFileSync(join(output, 'quota-observations.json'), JSON.stringify({ quotaA, quotaB, fillA, siblingB }));
  // The full-quota write test is finished. Free only its three known fixture
  // files so the following coding job has space for its own source changes.
  for (const directory of ['workspace', 'home', 'cache']) unlinkSync(join(a.root, directory, 'fill'));
  assert.ok(usage(a.projectId).spaceBytes < quotaA.spaceBytes);
  const runtimeRoot = '/home/crew-rootless-probe/runtime-operation-proof';
  mkdirSync(runtimeRoot, { mode: 0o700 }); chownSync(runtimeRoot, config.execution.uid, config.execution.gid);
  for (const directory of ['state', 'output']) { mkdirSync(join(runtimeRoot, directory), { mode: 0o700 }); chownSync(join(runtimeRoot, directory), config.execution.uid, config.execution.gid); }
  const runtimeConfig = { protocolVersion: 4, directory: join(runtimeRoot, 'state'), installationId: config.installationId, policyDigest: registry().policyDigest,
    effectsSocket: '/run/crew-job-runtime-proof/effects/control.sock', overflowJobId: randomUUID(),
    api: { socket: '/run/crew-job-runtime-proof/api/runtime.sock', executionUid: config.execution.uid, executionGid: config.execution.gid, clientGid: 61001 },
    namespace: { rootlessDirectory: '/opt/crew-rootless-probe-29.10.1', helper: '/opt/crew-rootless-probe-29.10.1/egress-fixtures/job-network-guard', home: '/home/crew-rootless-probe' },
    docker: { socket: `/run/user/${config.execution.uid}/docker.sock`, imageId: readFileSync('/home/crew-rootless-probe/crew-coding-tools/image-id.txt', 'utf8').trim() },
    workspaces: { socket: '/run/crew-workspace/allocator.sock', poolPath: config.pool.path, poolUuid: config.pool.uuid, device: config.pool.device,
      policyDigest: registry().policyDigest, executionGid: config.execution.gid, writableUid: config.execution.writableUid, writableGid: config.execution.writableGid },
    jobs: [jobA, jobB], output: join(runtimeRoot, 'output'), scenario,
    initialWorkspaceTree: { version: 1, rootMode: statSync(join(b.root, 'workspace')).mode & 0o7777,
      entries: ['fill', 'identity'].map(path => { const contents = readFileSync(join(b.root, 'workspace', path));
        return { kind: 'file', path, mode: statSync(join(b.root, 'workspace', path)).mode & 0o7777, bytes: contents.length, digest: createHash('sha256').update(contents).digest('hex') }; }) } };
  runtimeConfig.egress = { namespace: runtimeConfig.namespace, imageId: readFileSync(join(output, '..', 'crew-rootless-egress/proxy-image-id.txt'), 'utf8').trim(),
    ipv4Prefix: '10.240', ipv6Prefix: 'fd69:7:6372', dns: '10.240.255.12', controls: ['8.8.8.8', '2606:4700:4700::1111'] };
  ownedBroker = await startOwnedBroker({ workspaces: runtimeConfig.workspaces, installationId: config.installationId, executionUid: config.execution.uid,
    databaseUrl: process.env.CREW_RELAY_DATABASE_URL, node, output,
    publicationFault: { jobId: jobA, kind: scenario === 'baseline' ? 'worker' : 'manager' } });
  const productionConfig = { version: 3, installationId: runtimeConfig.installationId, directory: runtimeConfig.directory, docker: runtimeConfig.docker,
    clientUids:[61001],
    workspaces: runtimeConfig.workspaces, egress: runtimeConfig.egress, api: runtimeConfig.api,
    checkout: { broker: ownedBroker.client } };
  runtimeConfig.policyDigest = (await import('./app/src/service/job-runtime-service.ts')).jobRuntimePolicyDigest(productionConfig);
  runtimeConfig.runtimeConfigurationPath = join(runtimeRoot, 'runtime.json');
  writeFileSync(runtimeConfig.runtimeConfigurationPath, JSON.stringify(productionConfig), { mode: 0o640 }); chownSync(runtimeConfig.runtimeConfigurationPath, 0, config.execution.gid);
  const checkoutAccess = JSON.parse(command('/usr/sbin/runuser', ['--user', 'crew-rootless-probe', '--', '/usr/bin/env', '-i', node,
    join(base, 'app/tests/proof/job-runtime/runtime2-access.mts'), runtimeConfig.runtimeConfigurationPath]));
  assert.equal(checkoutAccess.checkoutConfigurationVersion, 3); assert.equal(checkoutAccess.runtimeConfigurationContainsNoDatabaseUrl, true);
  assert.equal(checkoutAccess.runtimeLoadsWithSqlImportsDenied,true);
  writeFileSync(join(runtimeRoot, 'output/checkout-runtime-access.json'), JSON.stringify(checkoutAccess));
  const runtimeConfigPath = join(runtimeRoot, 'config.json'); writeFileSync(runtimeConfigPath, JSON.stringify(runtimeConfig), { mode: 0o600 }); chownSync(runtimeConfigPath, config.execution.uid, config.execution.gid);
  dnsCapture = await startDnsCapture(output);
  const runtimeProbe = spawn('/usr/sbin/runuser', ['--user', 'crew-rootless-probe', '--', '/usr/bin/env', '-i', node, join(base, 'app/tests/proof/job-runtime/controller.mts'), runtimeConfigPath], { detached: true, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  let runtimeStdout = '', runtimeStderr = '';
  runtimeProbe.stdout.on('data', bytes => { runtimeStdout += bytes.toString(); }); runtimeProbe.stderr.on('data', bytes => { runtimeStderr += bytes.toString(); });
  const runtimeDone = new Promise((resolveDone, reject) => { runtimeProbe.once('error', reject); runtimeProbe.once('close', (code, signal) => {
    children.delete(runtimeProbe);
    writeFileSync(join(runtimeRoot, 'output/runtime-controller-stdout.log'), runtimeStdout);
    writeFileSync(join(runtimeRoot, 'output/runtime-controller-stderr.log'), runtimeStderr);
    resolveDone({ code, signal, stdout: runtimeStdout, stderr: runtimeStderr });
  }); });
  children.set(runtimeProbe, runtimeDone);
  await Promise.race([until(() => existsSync(join(runtimeRoot, 'output/api-ready')), 30000), runtimeDone.then(result => { throw new Error(`Runtime exited before API ready: ${JSON.stringify(result)}`); })]);
  const effectsDirectory = '/run/crew-job-runtime-proof/effects';
  mkdirSync(effectsDirectory, { mode: 0o750 }); chownSync(effectsDirectory, 61001, 61001);
  const effectsConfig = '/run/crew-job-runtime-proof/worker/effects.json';
  writeFileSync(effectsConfig, JSON.stringify({ api: runtimeConfig.api, broker: ownedBroker.client, installationId: config.installationId,
    socket: runtimeConfig.effectsSocket, jobs: [jobA, jobB, runtimeConfig.overflowJobId] }), { mode: 0o600 }); chownSync(effectsConfig, 61001, 61002);
  const effectsControl = spawn('/usr/sbin/runuser', ['--user', 'crew-runtime-proof-client', '--', '/usr/bin/env', '-i', node,
    join(base, 'app/tests/proof/job-runtime/effects-control.mts'), effectsConfig], { detached: true, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  let effectsStderr = ''; effectsControl.stderr.on('data', bytes => { effectsStderr += bytes.toString(); });
  const effectsDone = new Promise((resolveDone, reject) => { effectsControl.once('error', reject); effectsControl.once('close', (code, signal) => {
    children.delete(effectsControl); writeFileSync(join(runtimeRoot, 'output/effects-control-stderr.log'), effectsStderr); resolveDone({ code, signal });
  }); }); children.set(effectsControl, effectsDone);
  await Promise.race([until(() => effectsStderr.includes('"event":"crew.proof.effects_ready"'), 30000), effectsDone.then(result => { throw new Error('Application lifecycle control exited before ready: ' + JSON.stringify(result) + effectsStderr); })]);
  // The adversarial execution-account controller can call these fixed fixture
  // scopes. Confined model processes have neither this group nor file ownership.
  chownSync(effectsDirectory, 0, config.execution.gid); chownSync(runtimeConfig.effectsSocket, 0, config.execution.gid);
  const clientAccess = command('/usr/sbin/runuser', ['--user', 'crew-runtime-proof-client', '--', '/usr/bin/env', '-i', node, '-e',
    `const assert=require('node:assert/strict');const fs=require('node:fs');const net=require('node:net');for(const path of ['${runtimeConfig.directory}/runtime.json','${runtimeConfig.runtimeConfigurationPath}'])assert.throws(()=>fs.readFileSync(path),e=>e.code==='EACCES');const denied=path=>new Promise((ok,bad)=>{const s=net.createConnection(path);s.once('connect',()=>{s.destroy();bad(new Error('private control socket reachable'))});s.once('error',e=>e.code==='EACCES'?ok():bad(e))});Promise.all([denied('${runtimeConfig.docker.socket}'),denied('/run/crew-workspace/allocator.sock')]).then(()=>{require('node:http').request({socketPath:'${runtimeConfig.api.socket}',path:'/v1/fixture-no-effects',method:'POST'},r=>{r.resume();r.once('end',()=>{assert.equal(r.statusCode,404);process.stdout.write('worker_api_only')})}).on('error',e=>{throw e}).end('{}')})`]);
  assert.equal(clientAccess, 'worker_api_only');
  const beforeProxyProjectId = JSON.parse(readFileSync(join(config.stateDirectory, 'registry.json'))).nextProjectId;
  const candidateAccess = JSON.parse(command('/usr/sbin/runuser', ['--user', 'crew-runtime-proof-client', '--', '/usr/bin/env', '-i', node,
    join(base, 'app/tests/proof/job-runtime/candidate-client.mts'), JSON.stringify(runtimeConfig.api), runtimeConfig.installationId, scenario === 'baseline' ? jobB : 'none', JSON.stringify(ownedBroker.client)]));
  assert.equal(candidateAccess.allocatorControlViaRuntime, true); assert.equal(candidateAccess.executionGroupAbsent, true); assert.equal(candidateAccess.actualThreeBackendLifecycle, true);
  if (scenario === 'baseline') {
    assert.equal(candidateAccess.captureEvidence.kind, 'legacy_capture_refused');
    assert.equal(candidateAccess.captureEvidence.sqlStartRequired, true);
  }
  assert.equal(JSON.parse(readFileSync(join(config.stateDirectory, 'registry.json'))).nextProjectId, beforeProxyProjectId, 'Control proxy cannot reserve workspace capacity');
  writeFileSync(join(runtimeRoot, 'output/candidate-client-access.json'), JSON.stringify(candidateAccess));
  writeFileSync(join(runtimeRoot, 'output/client-access.json'), JSON.stringify({ runtimeApiReachable: true, runtimeStateDenied: true, dockerSocketDenied: true,
    rootAllocatorSocketDenied: true, allocatorControlViaRuntime: true, allocatorEpochChecked: true, clientUid: 61001 }));
  writeFileSync(join(runtimeRoot, 'output/client-verified'), 'verified');
  await Promise.race([until(() => existsSync(join(runtimeRoot, 'output/relay-ready')), 30000), runtimeDone.then(result => { throw new Error(`Runtime exited before relay ready: ${JSON.stringify(result)}`); })]);
  const relayConfigPath = '/run/crew-job-runtime-proof/worker/config.json';
  const relayDirectory = '/run/crew-job-runtime-proof/worker/models';
  mkdirSync(relayDirectory, { mode: 0o700 }); chownSync(relayDirectory, 61001, 61002);
  writeFileSync(relayConfigPath, JSON.stringify({ database: process.env.CREW_RELAY_DATABASE_URL, ownerId: randomUUID(), jobId: jobA, api: runtimeConfig.api, broker: ownedBroker.client,
    installationId: config.installationId, directory: relayDirectory, scenario, seedCommit: ownedBroker.seedCommit,
    ...(scenario === 'retained-stop' ? { secondaryJobId: jobB } : {}) }), { mode: 0o600 });
  chownSync(relayConfigPath, 61001, 61002);
  command('/usr/sbin/runuser', ['--user', 'crew-rootless-probe', '--', node, '-e', `require('node:assert/strict').throws(()=>require('node:fs').readFileSync('${relayConfigPath}'),e=>e.code==='EACCES')`]);
  const { checkoutRelayFinishTimeoutMs,checkoutRelayBootstrapTimeoutMs } = await import('/opt/crew-relay-proof-source/tests/proof/job-runtime/checkout-journey-counts.mts');
  async function relayRun(mode, expectedStatus) {
    const timeoutMs = mode === 'finish' ? checkoutRelayFinishTimeoutMs : checkoutRelayBootstrapTimeoutMs, started = performance.now();
    let exit = { kind: 'pending' };
    const args = ['--user', 'crew-runtime-proof-client', '--', '/usr/bin/env', '-i', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', node,
      '/opt/crew-relay-proof-source/tests/proof/job-runtime/relay.mts', relayConfigPath, mode];
    try {
      // The Root fixture's post-receive observer must run while the relay is
      // awaiting owner recovery. A synchronous child would block that observer.
      const { stdout, stderr } = await promisify(execFile)('/usr/sbin/runuser', args, { encoding: 'utf8', maxBuffer: 1024 * 1024,
        timeout: timeoutMs, cwd: '/opt/crew-relay-proof-source' });
      writeFileSync(join(runtimeRoot, `output/relay-${mode}-stderr.txt`), stderr, { mode: 0o600 });
      exit = { kind: 'exited', code: 0 }; assert.equal(expectedStatus, 0); return stdout;
    } catch (error) {
      exit = { kind: 'failed', code: error.code ?? null, signal: error.signal ?? null, killed: Boolean(error.killed) };
      writeFileSync(join(runtimeRoot, `output/relay-${mode}-stderr.txt`), String(error.stderr ?? error.message));
      assert.equal(error.code, expectedStatus, `Relay ${mode}: ${error.stderr ?? error.message}`); return String(error.stdout ?? '');
    } finally {
      writeFileSync(join(output, `relay-${mode}-lifecycle.json`), JSON.stringify({ mode, timeoutMs, elapsedMs: Math.round(performance.now() - started), exit }));
    }
  }
  await relayRun('start', 73); await relayRun('resume', 74);
  freezeFault = await startPublicFreezeFault(output);
  const relayResultPath = join(relayDirectory, 'relay-result.json'); assert.equal(existsSync(relayResultPath), false);
  const relayStdout = await relayRun('finish', 0);
  writeFileSync(join(output, 'relay-finish-stdout.log'), relayStdout);
  // SDK diagnostics may use stdout. Only the trusted fixture's fresh, private
  // result file carries its protocol; require the producer to have exited first.
  const relayMetadata = lstatSync(relayResultPath);
  assert.ok(relayMetadata.isFile()); assert.equal(relayMetadata.uid, 61001);
  assert.equal(relayMetadata.mode & 0o7777, 0o600); assert.equal(relayMetadata.nlink, 1); assert.ok(relayMetadata.size <= 1024 * 1024);
  const relayResult = JSON.parse(readFileSync(relayResultPath, 'utf8')); assert.equal(relayResult.codingRuntimeRelay, 'passed');
  assert.equal(relayResult.checkout.actualBrokerPush,true);
  assert.equal(relayResult.checkout.publishedBranch,`codex/crew-${jobA}`);
  await ownedBroker.verifyPublished({jobId:jobA,target:relayResult.checkout.publishedTarget});
  const freezeEvidence = await freezeFault.done;
  assert.equal(freezeEvidence.actualRootCopy,true);assert.equal(freezeEvidence.originalNonceRetained,true);
  assert.equal(freezeEvidence.copySettledAfterRestart,true);assert.equal(freezeEvidence.originalCandidateSurvivedWorkspaceChange,true);
  assert.equal(relayResult.temporalWorkflowIntegration, 'passed'); assert.equal(relayResult.actualModelProcessReceiptAndScopedCleanup, true);
  assert.equal(relayResult.actualOwnerAdoptedVerifiedResult, true); assert.equal(relayResult.lostDispatchReplyHeldForOwnerDecision, true);
  assert.equal(relayResult.scenario, scenario);
  assert.equal(relayResult.linkedOperation.kind, scenario === 'baseline' ? 'passed' : 'not_requested');
  if (scenario === 'baseline') {
    assert.equal(relayResult.linkedOperation.exactNamedOperationCompleted, true);
    assert.equal(relayResult.linkedOperation.realCustomReferenceReachedLaterModel, true);
  }
  if (scenario === 'retained-stop') {
    assert.equal(relayResult.retainedStop.kind, 'passed');
    assert.equal(relayResult.retainedStop.ownerRetainedUnknownAfterActualTermination, true);
    assert.equal(relayResult.retainedStop.secondJobUsedReleasedCapacity, true);
  }
  writeFileSync(join(runtimeRoot, 'output/relay-result.json'), JSON.stringify({ ...relayResult, workerDatabaseConfigDeniedToExecutionAccount: true }));
  writeFileSync(join(runtimeRoot, 'output/relay-verified'), 'verified');
  const runtimeResult = await runtimeDone;
  command('/usr/bin/cp', ['-a', join(runtimeRoot, 'output'), join(output, 'coding-runtime')]);
  writeFileSync(join(output, 'coding-runtime-controller.json'), JSON.stringify(runtimeResult));
  assert.equal(runtimeResult.code, 0, runtimeResult.stderr);
  const runtimeEvidence = JSON.parse(readFileSync(join(output, 'coding-runtime/result.json')));
  assert.equal(runtimeEvidence.codingRuntime, 'passed');
  if (scenario === 'baseline') {
    assert.equal(runtimeEvidence.explicitLinkedRuntimeScope, true); assert.equal(runtimeEvidence.originalUnknownPreservedAfterLinkedAttempt, true);
    assert.equal(runtimeEvidence.linkedAttemptCannotAuthorizeFurtherRetry, true);
    assert.equal(runtimeEvidence.linkedAuthorizationSurvivedUnstartedGeneration, true);
  }
  // The runtime controller has stopped all of its producers and released its
  // kernel lock. Exercise the allocator protocol using only this owned fixture.
  const { prepareCandidateTree } = await import('./app/src/service/job-candidate-tree.ts');
  const { canonicalDigest } = await import('./app/src/service/canonical-json.ts');
  const { workspaceAllocatorConfig, workspaceAllocatorPolicyDigest } = await import('./app/src/service/job-workspace-allocation.ts');
  const { candidateServiceCoverage } = await import('./app/src/service/job-candidate-lifecycle.ts');
  const expectedPool = { poolUuid: config.pool.uuid, device: config.pool.device, policyDigest: workspaceAllocatorPolicyDigest(workspaceAllocatorConfig.parse(config)) };
  const candidateCall = input => JSON.stringify({ version: 1, expectedPool, input });
  const candidateControl = async value => {
    const response = await socketCall(undefined,candidateCall(value),'/v1/candidate-control');
    if (response.status !== 200) return response;
    const coverage = candidateServiceCoverage.parse(response.body);
    assert.equal(coverage.identity.installationId, config.installationId);
    assert.equal(coverage.identity.registryId, authorities.registryId);
    assert.equal(coverage.identity.policyDigest, expectedPool.policyDigest);
    assert.equal(coverage.identity.poolUuid, expectedPool.poolUuid);
    assert.equal(coverage.identity.device, expectedPool.device);
    return { ...response, body: coverage.registry };
  };
  const captureCandidate = value => socketCall(undefined,candidateCall(value),'/v1/capture-candidate');
  const authorities = JSON.parse(readFileSync(join(config.stateDirectory,'candidates.json')));
  const previous = authorities.jobs.find(job => job.authority.jobId === jobA).authority;
  assert.equal((await candidateControl({ action: 'seal', scope: { jobId: jobA, generation: previous.generation } })).status,200);
  const adoption = { jobId: jobA, previousGeneration: previous.generation, adoptionId: randomUUID() };
  const adopted = await candidateControl({ action: 'adopt', adoption }); assert.equal(adopted.status,200);
  const generation = adopted.body.authority.generation, parent = prepareCandidateTree({ format: 'sha1', entries: [] });
  const candidatePath = join(a.root,'workspace/candidate-private'), bytes = Buffer.alloc(256 * 1024,0x79);
  writeFileSync(candidatePath,bytes,{ mode: 0o600 }); chownSync(candidatePath,config.execution.writableUid,config.execution.writableGid); chmodSync(candidatePath,0);
  const capture = { jobId: jobA, generation, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(), bindingRevision: 1,
    parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree, format: 'sha1', tracked: [], newPaths: ['candidate-private'] };
  const priorReadback = JSON.parse(command(realHelper,['verify-candidates',config.pool.path,config.pool.device,jobA,String(a.projectId)]));
  const quotaBeforeCapture = usage(a.projectId), captured = await captureCandidate(capture); assert.equal(captured.status,200);
  assert.equal(captured.body.phase.kind,'completed'); const receipt = captured.body.phase.receipt;
  assert.equal(receipt.bytes,bytes.length); assert.equal(captured.body.phase.settlement.noActiveCopy,true);
  const manifest = JSON.parse(readFileSync(join(a.root,'candidates',capture.candidateId + '.json')));
  assert.deepEqual(readFileSync(join(a.root,'candidates/objects',manifest.entries[0].digest)),bytes);
  assert.equal(statSync(candidatePath).mode & 0o7777,0); assert.equal(statSync(candidatePath).uid,config.execution.writableUid);
  const quotaAfterCapture = usage(a.projectId); assert.ok(quotaAfterCapture.spaceBytes >= quotaBeforeCapture.spaceBytes + bytes.length);
  const projectReadback = JSON.parse(command(realHelper,['verify-candidates',config.pool.path,config.pool.device,jobA,String(a.projectId)]));
  assert.equal(projectReadback.projectId,a.projectId); assert.equal(projectReadback.projectQuota,true); assert.equal(projectReadback.manifests,priorReadback.manifests+1);
  writeFileSync(candidatePath,'Later mutable workspace');
  assert.deepEqual((await captureCandidate(capture)).body,captured.body);
  assert.equal((await candidateControl({ action: 'acknowledge', acknowledgment: { jobId: jobA, generation, operationId: capture.operationId,
    attemptId: capture.attemptId, candidateId: capture.candidateId, receiptDigest: canonicalDigest(receipt) } })).status,200);
  await candidateControl({ action: 'seal', scope: { jobId: jobA, generation } });
  assert.equal((await candidateControl({ action: 'adopt', adoption })).body.authority.phase,'quiesced');
  const delayed = { ...capture, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID() };
  assert.equal((await captureCandidate(delayed)).status,409);

  const second = await candidateControl({ action: 'adopt', adoption: { jobId: jobA, previousGeneration: generation, adoptionId: randomUUID() } });
  assert.equal(second.status,200);
  const interrupted = { ...delayed, generation: second.body.authority.generation };
  const interruptedBytes = Buffer.from('Retained before the allocator lost its reply'); writeFileSync(candidatePath,interruptedBytes); chmodSync(candidatePath,0);
  const candidateHelper = join(base,'candidate-pause-helper'), candidateObserved = join(config.stateDirectory,'candidate-pause-observed');
  writeFileSync(candidateHelper,`#!/bin/sh
set -eu
if [ "$1" = verify-candidates ];then
 /opt/crew/runtime/bin/job-workspace "$@" > ${config.stateDirectory}/candidate-project-readback.json
 printf ready > ${candidateObserved}
 while :;do sleep 1;done
fi
exec /opt/crew/runtime/bin/job-workspace "$@"
`,{ mode: 0o555 });
  configured(candidateHelper); command('/usr/bin/systemctl',['restart','crew-workspace-allocator.service']);
  await until(() => existsSync('/run/crew-workspace/allocator.sock'));
  const lostReply = captureCandidate(interrupted).then(() => ({ lost: false }),() => ({ lost: true }));
  await until(() => existsSync(candidateObserved),8000);
  await stopAllocatorAbruptly(); assert.equal((await lostReply).lost,true);
  const beforeRecovery = JSON.parse(readFileSync(join(config.stateDirectory,'candidates.json'))).jobs.find(job => job.authority.jobId === jobA);
  assert.equal(beforeRecovery.attempts.find(attempt => attempt.attemptId === interrupted.attemptId).phase.kind,'intent');
  writeFileSync(candidatePath,'Changes after the daemon died');
  configured(); command('/usr/bin/systemctl',['start','crew-workspace-allocator.service']); await until(() => existsSync('/run/crew-workspace/allocator.sock'));
  const recovered = await candidateControl({ action: 'status', scope: { jobId: jobA, generation: interrupted.generation } }); assert.equal(recovered.status,200);
  const recoveredAttempt = recovered.body.attempts.find(attempt => attempt.attemptId === interrupted.attemptId);
  assert.equal(recoveredAttempt.phase.kind,'completed'); assert.equal(recoveredAttempt.phase.receipt.bytes,interruptedBytes.length);
  assert.notEqual(recoveredAttempt.actor.pid,recoveredAttempt.phase.settlement.observedBy.pid);
  const recoveredManifest = JSON.parse(readFileSync(join(a.root,'candidates',interrupted.candidateId + '.json')));
  assert.deepEqual(readFileSync(join(a.root,'candidates/objects',recoveredManifest.entries[0].digest)),interruptedBytes);
  const registryFile = join(config.stateDirectory,'candidates.json'), movedRegistry = join(config.stateDirectory,'candidates.saved');
  renameSync(registryFile,movedRegistry);
  try { assert.equal((await candidateControl({ action: 'status', scope: { jobId: jobA, generation: interrupted.generation } })).status,503); }
  finally { renameSync(movedRegistry,registryFile); }
  writeFileSync(join(output,'candidate-protocol.json'),JSON.stringify({ candidateAllocatorProtocol: 'passed', privateZeroPermissionBytes: true,
    sourcePermissionsUnchanged: true, retainedBytesChargedToActualProjectQuota: true, projectReadback, quotaBeforeCapture, quotaAfterCapture,
    immutableReplay: true, delayedFirstDispatchFenced: true, adoptionReplayCannotReactivate: true,
    daemonDeathAfterManifestRecoversOriginalBytes: true, recoveredAttempt, lostRegistryHeld: true }));
  await dnsCapture.finish();
  evidence = { privilegedWorkspaceAllocator: 'passed', actualKernelPoolLock: true, competingOwnerRefused: true, beforeAndAfterPhysicalSetupCrashRecovered: true, stableProjectIds: true, unusedByteReservationsEnforced: true, noCapacityOvercommitOnRetry: true, actualRootlessWritesUnderAssignedUid: true, actualProjectEDQUOT: true, siblingWritableAtQuota: true, unknownPhysicalDirectoryHeld: true, lostRegistryHeld: true, incompleteAtomicWritesDiscarded: true, actualSystemdUnitAndPrivateUnixApi: true, productionHostQualification: 'unrun', runtimeOperationIntegration: 'passed-offline' };
} finally {
  let brokerCleanupFailure;
  try { await freezeFault?.close(); } catch (error) { brokerCleanupFailure = error; }
  try { await ownedBroker?.close(); } catch (error) { brokerCleanupFailure ??= error; }
  if (unitStarted) command('/usr/bin/systemctl', ['stop', 'crew-workspace-allocator.service']);
  writeFileSync(join(output, 'allocator-unit-journal.log'), command('/usr/bin/journalctl', ['--no-pager', '--unit', 'crew-workspace-allocator.service', '--lines', '120']));
  const pending = [...children];
  for (const [child] of pending) { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
  await Promise.all(pending.map(([, done]) => done));
  await dnsCapture?.close();
  const runtimeOutput = '/home/crew-rootless-probe/runtime-operation-proof/output';
  if (existsSync(runtimeOutput) && !existsSync(join(output, 'coding-runtime'))) command('/usr/bin/cp', ['-a', runtimeOutput, join(output, 'coding-runtime')]);
  const qualificationEvidence = '/run/crew-job-runtime-proof/worker/models/checkout-qualification-evidence.json';
  if (existsSync(qualificationEvidence)) command('/usr/bin/cp', ['--', qualificationEvidence, join(output, 'checkout-qualification-evidence.json')]);
  const maintenanceEvidence = '/run/crew-job-runtime-proof/worker/models/maintenance-qualification-evidence.json';
  if (existsSync(maintenanceEvidence)) command('/usr/bin/cp', ['--', maintenanceEvidence, join(output, 'maintenance-qualification-evidence.json')]);
  for (const id of containers) docker('rm', '--force', id);
  writeFileSync(configPath, original, { mode: 0o600 });
  if (brokerCleanupFailure) throw brokerCleanupFailure;
}
assert.ok(evidence);
const brokerCleanup = JSON.parse(readFileSync(join(output, 'broker-lifecycle.json'), 'utf8'));
assert.equal(brokerCleanup.ownedServiceReaped, true); assert.equal(brokerCleanup.emptyOwnedCgroupRemoved, true);
writeFileSync(join(output, 'result.json'), JSON.stringify({ ...evidence, actualThreeBackendLifecycle: true, rootBrokerServiceStopped: true,
  allKnownContainersRemoved: true, allocatorUnitStopped: true, helperChildrenReaped: true }));
