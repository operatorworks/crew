/** Complete installed services. Optional owned offline-provider jobs exercise
 * real Native inference and owner Pause through Source maintenance. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, chown, mkdir, readFile, readdir, rm, writeFile, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const base = '/opt/crew-owned-proof', deployment = JSON.parse(await readFile('/var/lib/crew/deployment.json', 'utf8'));
assert.equal(process.getuid(), 0);
assert.equal((await readFile('/proc/1/comm', 'utf8')).trim(), 'systemd');
const storageEvidence = JSON.parse(await readFile(base + '/storage-evidence.json', 'utf8'));
assert.equal(storageEvidence.productionPrepareTwice, true);
const images = JSON.parse(await readFile(base + '/live-images.json', 'utf8'));
for (const name of ['tools', 'proxy']) assert.match(images[name], /^sha256:[a-f0-9]{64}$/);
const release = deployment.release, runtime = deployment.runtime;
const module = path => import(pathToFileURL(join(release, path)).href);
const { default: pg } = await module('node_modules/pg/lib/index.js');
const { MemberStore } = await module('src/service/store.ts');
const { InstallationRecovery } = await module('src/service/recovery.ts');
const { z } = await module('node_modules/zod/index.js');
const { InstallationMaintenance } = await module('src/service/installation-maintenance.ts');
const { FileRecoveryFence } = await module('src/service/recovery-fence.ts');
const { openReferenceCapture } = await module('src/service/reference-capture.ts');
const { workspaceAllocatorPolicyDigest } = await module('src/service/job-workspace-allocation.ts');
const { jobBrokerPolicyDigest } = await module('src/service/job-broker-configuration.ts');
const { jobRuntimePolicyDigest } = await module('src/service/job-runtime-service.ts');
const { JobRuntimeClient } = await module('src/service/job-runtime-client.ts');
const { JobBrokerClient } = await module('src/service/job-broker-client.ts');
const execute = promisify(execFile);
async function command(program, arguments_, timeout = 180000) {
  const result = await execute(program, arguments_, { timeout, maxBuffer: 1024 * 1024, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' } });
  return result.stdout.trim();
}
async function json(path, value, mode = 0o600) {
  await writeFile(path, JSON.stringify(value) + '\n', { mode }); await chmod(path, mode);
}
async function until(check, label, milliseconds = 120000) {
  const deadline = Date.now() + milliseconds;
  while (true) {
    try { if (await check()) return; } catch (error) { if (Date.now() >= deadline) throw error; }
    assert.ok(Date.now() < deadline, label); await delay(250);
  }
}
const fenceDirectory=await readFile(base+'/shared-fence.json','utf8').then(
  bytes=>z.strictObject({directory:z.literal('/recovery-authority/fence')}).parse(JSON.parse(bytes)).directory,
  error=>{if(error.code==='ENOENT')return '/var/lib/crew/owned-live-source-fence';throw error;});
await command('/usr/bin/python3', [base + '/retire-metadata.py']);
const database = 'crew_capture_live', appUser = 'crew_live_app', password = randomUUID().replaceAll('-', '');
const admin = new pg.Pool({ host: '/run/postgresql', user: 'root', database: 'postgres' });
try {
  await admin.query(`CREATE ROLE crew_live_app LOGIN PASSWORD '${password}'`);
  await admin.query('CREATE DATABASE crew_capture_live OWNER crew_live_app');
} finally { await admin.end(); }
const pool = new pg.Pool({ host: '/run/postgresql', user: 'root', database,
  application_name: `crew-reference-capture:${process.pid}`, max: 12, statement_timeout: 15000 });
try {
  // Normal service startup migrates as the application role. Keep the same
  // ownership here; granting tables alone leaves its private helpers unusable.
  const application = new pg.Pool({ host: '127.0.0.1', user: appUser, password, database });
  try { await new MemberStore(application).migrate(); } finally { await application.end(); }
  const { rows: [identity] } = await pool.query('UPDATE birbcrew_ts.recovery_control SET installation_id=$1 RETURNING instance_id AS "instanceId"', [deployment.installationId]);
  const databaseUrl = `postgres://${appUser}:${password}@127.0.0.1:5432/${database}`;
  const plan = JSON.parse(await readFile('/etc/crew/public/workspace-filesystem.json', 'utf8'));
  // The restore-storage journey selected this owned outer volume. Mount it
  // at boot as a real reference VM does, without taking the workspace's loop0.
  const volumeImage = base + '/restored-data.img';
  assert.equal(await command('/usr/sbin/blkid', ['-p', '-s', 'UUID', '-o', 'value', volumeImage]), plan.volume.uuid);
  const mountEntry = volumeImage + ' /srv/crew-data ext4 loop=/dev/loop7,nofail,nodev,nosuid 0 0\n';
  const fstab = await readFile('/etc/fstab', 'utf8'); assert.ok(!fstab.includes('/srv/crew-data'));
  await writeFile('/etc/fstab', fstab + '\n# Owned qualification data volume\n' + mountEntry, { flush: true });
  await writeFile('/etc/crew/public/owned-data-volume.fstab', mountEntry, { mode: 0o644, flush: true });
  await chmod('/etc/crew/public/owned-data-volume.fstab', 0o644);
  // Retire only the named earlier storage probe after its bytes/inode and
  // restored-image checks have completed. The allocator owns the pool next.
  const probe = join(plan.poolPath, 'uncommitted-private');
  assert.equal(createHash('sha256').update(await readFile(probe)).digest('hex'), storageEvidence.privateSha256);
  await rm(probe);
  for (const unit of ['crew-backup-drain.service', 'crew-workspace-filesystem.service'])
    await rm(`/etc/systemd/system/${unit}.d/owned-proof.conf`);
  await mkdir('/var/lib/crew/install-logs', { mode: 0o700, recursive: true });
  await chmod('/var/lib/crew/install-logs', 0o700);
  await command('/usr/bin/systemctl', ['daemon-reload']);
  // The preparer refuses a live execution manager. Claim the already mounted
  // owned pool through its real unit before restarting that manager.
  await command('/usr/bin/systemctl', ['start', 'crew-workspace-filesystem.service']);
  await command('/usr/bin/python3', [base + '/rootless.py', '--subuid-start', '1048576', '--subgid-start', '1048576', '--apply']);
  async function execution(program, arguments_) {
    return command('/usr/sbin/runuser', ['--user', 'crew-execution', '--', '/usr/bin/env', '-i',
      'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/var/lib/crew/execution', 'XDG_RUNTIME_DIR=/run/user/2001',
      'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2001/bus', 'DOCKER_HOST=unix:///run/user/2001/docker.sock', program, ...arguments_]);
  }
  for (const name of ['tools', 'proxy']) {
    await execution(runtime + '/docker', ['load', '--input', base + '/' + name + '.tar']);
    assert.equal(await execution(runtime + '/docker', ['image', 'inspect', images[name], '--format', '{{.Id}}']), images[name]);
    await rm(base + '/' + name + '.tar');
  }
  async function mapped(kind) {
    const text = await execution(dirname(runtime) + '/bin/dockerd-rootless-setuptool.sh', ['--', 'nsenter', '/bin/cat', '/proc/self/' + kind + '_map']);
    const ranges = text.split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const selected = ranges.find(([inside, , count]) => 65534 >= inside && 65534 < inside + count);
    assert.ok(selected); return selected[1] + 65534 - selected[0];
  }
  const executionIdentity = { uid: 2001, gid: 2001, writableUid: await mapped('uid'), writableGid: await mapped('gid') };
  const allocator = { version: 3, installationId: deployment.installationId,
    pool: { path: plan.poolPath, uuid: plan.backing.uuid, device: String((await lstat(plan.poolPath)).dev) },
    backing: { path: plan.backing.path, bytes: plan.backing.bytes, loopDevice: plan.backing.loopDevice },
    stateDirectory: '/var/lib/crew/workspace-state', serviceDataPath: '/srv/crew-data', helper: runtime + '/job-workspace',
    execution: executionIdentity, broker: { uid: 2007, gid: 2007 }, databaseUrl,
    limits: { bytes: 32 * 1024 ** 2, inodes: 10000, reserveBytes: 64 * 1024 ** 2,
      reserveInodes: 1024, maxJobs: 3, serviceReserveBytes: 64 * 1024 ** 2 } };
  await json('/etc/crew/workspaces.json', allocator);
  // Explicitly provision the configured private child directory. New installs
  // also declare it in tmpfiles; custom state directories need the same shape.
  await mkdir(join(allocator.stateDirectory, 'jobs'), { mode: 0o700, recursive: true });
  const jobsDirectory = await lstat(join(allocator.stateDirectory, 'jobs'));
  assert.ok(jobsDirectory.isDirectory() && jobsDirectory.uid === 0 && (jobsDirectory.mode & 0o7777) === 0o700);
  const workspaces = { socket: '/run/crew-workspace/allocator.sock', poolPath: allocator.pool.path, poolUuid: allocator.pool.uuid,
    device: allocator.pool.device, policyDigest: workspaceAllocatorPolicyDigest(allocator), executionGid: 2001,
    writableUid: executionIdentity.writableUid, writableGid: executionIdentity.writableGid };
  // Use the installed boot policy and service confinement for command scopes.
  const cgroupRoot = '/sys/fs/cgroup/crew-broker';
  await command('/usr/bin/systemd-tmpfiles', ['--create', '/usr/lib/tmpfiles.d/crew-broker-scopes.conf']);
  const cgroup = await lstat(cgroupRoot);
  assert.equal(cgroup.uid, 0); assert.equal(cgroup.mode & 0o7777, 0o700);
  const controllers = (await readFile(cgroupRoot + '/cgroup.subtree_control', 'utf8')).trim().split(/\s+/);
  for (const controller of ['cpu', 'memory', 'pids']) assert.ok(controllers.includes(controller));
  const credentials = '/var/lib/crew/github/owned-hosts.yml';
  await writeFile(credentials, 'github.com:\n  user: fixture\n  oauth_token: owned_fixture_never_use_live_token_123456\n', { mode: 0o600 });
  await chown(credentials, 2008, 2008);
  await mkdir('/etc/crew/public/git-hooks', { mode: 0o755 });
  await writeFile('/etc/crew/public/git-hooks/pre-push', await readFile(runtime + '/job-git-push-guard'), { mode: 0o555 });
  await chmod('/etc/crew/public/git-hooks/pre-push', 0o555);
  const broker = { version: 1, installationId: deployment.installationId, instanceId: identity.instanceId,
    directory: '/var/lib/crew/broker', databaseUrl, executionUid: 2001, clientUids: [2002], workspaces,
    credentials: { credentialUid: 2007, github: { kind: 'gh_hosts_file', path: credentials, ownerUid: 2008, account: 'fixture' }, ssh: null },
    dispatch: { cgroupRoot, credentialUid: 2007, credentialGid: 2007, launcher: runtime + '/job-broker-launch', node: runtime + '/node',
      worker: release + '/src/service/job-broker-worker.ts', readWorker: release + '/src/service/job-push-read-worker.ts',
      watchWorker: release + '/src/service/job-watch-worker.ts', programs: { credentialHelper: runtime + '/job-git-credential', hooksDirectory: '/etc/crew/public/git-hooks' } },
    api: { socket: '/run/crew-broker/broker.sock', clientGid: 2102 } };
  await json('/etc/crew/broker.json', broker);
  const brokerApi = { ...broker.api, identity: { installationId: deployment.installationId, instanceId: broker.instanceId, policyDigest: jobBrokerPolicyDigest(broker) } };
  await command('/usr/bin/systemctl', ['daemon-reload']);
  await command('/usr/bin/systemctl', ['start', 'crew-workspace-allocator.service']);
  try { await until(async () => (await lstat(workspaces.socket)).isSocket(), 'Actual allocator API ready'); }
  catch (error) {
    await command('/usr/bin/systemctl', ['stop', 'crew-workspace-allocator.service']);
    const diagnostic = base + '/allocator-diagnostic.mjs';
    await writeFile(diagnostic, `import {writeFile} from 'node:fs/promises';\n` +
      `import {WorkspaceAllocator} from ${JSON.stringify(release + '/src/service/job-workspace-allocation.ts')};\n` +
      `let allocator;try{allocator=await WorkspaceAllocator.fromFile('/etc/crew/workspaces.json');` +
      `const result=await allocator.preflight();await writeFile('/var/lib/crew/install-logs/allocator-startup.private.log',JSON.stringify({directNativePreflight:result})+'\\n',{mode:0o600});}` +
      `catch(error){await writeFile('/var/lib/crew/install-logs/allocator-startup.private.log',String(error.stack).slice(-32768)+'\\n',{mode:0o600});}` +
      `finally{await allocator?.close();}\n`, { mode: 0o644 });
    try { await command(runtime + '/job-workspace', ['serve', plan.poolPath, runtime + '/node', diagnostic, '/etc/crew/workspaces.json']); }
    catch { /* Keep the original service failure and its bounded journal. */ }
    throw error;
  }
  let initialized;
  try {
    initialized = JSON.parse(await command(runtime + '/job-broker-service-launch', ['/var/lib/crew/broker', runtime + '/node',
      release + '/src/service/job-broker-initialize.ts', '/etc/crew/broker.json']));
  } catch (error) {
    try { await command(runtime + '/job-broker-service-launch', ['/var/lib/crew/broker', runtime + '/node',
      base + '/broker-diagnostic.mjs', '/etc/crew/broker.json']); }
    catch { /* Preserve the original failure. */ }
    throw error;
  }
  assert.deepEqual(initialized.identity, brokerApi.identity);
  const runtimeApi = { socket: '/run/crew-runtime/runtime.sock', executionUid: 2001, executionGid: 2001, clientGid: 2101 };
  const runtimeConfiguration = { version: 3, installationId: deployment.installationId, directory: '/var/lib/crew/runtime-state',
    docker: { socket: '/run/user/2001/docker.sock', imageId: images.tools }, workspaces, api: runtimeApi, clientUids: [2002],
    egress: { imageId: images.proxy, namespace: { rootlessDirectory: dirname(runtime), helper: runtime + '/job-network-guard', home: '/var/lib/crew/execution' },
      ipv4Prefix: '10.240', ipv6Prefix: 'fd69:7:6372', dns: '10.240.255.12', controls: ['8.8.8.8', '2606:4700:4700::1111'] },
    checkout: { broker: brokerApi } };
  await json('/etc/crew/runtime.json', runtimeConfiguration, 0o640); await chown('/etc/crew/runtime.json', 0, 2001);
  const coding = { version: 1, installationId: deployment.installationId, directory: '/var/lib/crew/worker/jobs',
    helper: runtime + '/job-worker-lock', runtime: runtimeApi, broker: brokerApi, go: { account: 'owned-source', models: [] } };
  await json('/etc/crew/coding.json', coding);
  await writeFile('/etc/crew/coding.env', 'BIRBCREW_DATABASE_URL=' + databaseUrl + '\n', { mode: 0o600 });
  await chmod('/etc/crew/coding.env', 0o600);
  await writeFile('/etc/crew/temporal-postgres.json', await readFile(base + '/temporal-owned.json'), { mode: 0o600 });
  await command('/usr/bin/systemctl', ['start', 'crew-broker.service', 'crew-runtime.service', 'crew-temporal.service']);
  const runtimeClient = new JobRuntimeClient(runtimeApi), brokerClient = new JobBrokerClient(brokerApi);
  try {
    await until(async () => { await runtimeClient.inventory(); await brokerClient.inventory(); return true; }, 'Actual backend APIs ready');
  } catch (error) {
    await command('/usr/bin/systemctl', ['stop', 'crew-runtime.service']);
    try {
      // Retain the installed unit's account, groups and namespace restrictions.
      // A plain runuser probe does not exercise that service boundary.
      await writeFile('/etc/systemd/system/crew-runtime.service.d/owned-diagnostic.conf',
        `[Service]\nType=oneshot\nRestart=no\nExecStart=\nExecStart=${runtime}/job-runtime-launch /var/lib/crew/runtime-state ${runtime}/node ${base}/runtime-diagnostic.mjs /etc/crew/runtime.json\n`, { mode: 0o644 });
      await command('/usr/bin/systemctl', ['daemon-reload']);
      await command('/usr/bin/systemctl', ['start', 'crew-runtime.service']);
    } catch { /* Preserve the original failed service gate. */ }
    throw error;
  }
  assert.equal((await runtimeClient.inventory()).registry.policyDigest, jobRuntimePolicyDigest(runtimeConfiguration));
  // Inspect the actual running unit's mount namespace. The execution socket
  // must be visible while other homes and users' runtime directories stay hidden.
  const hiddenDirectories = ['/home/crew-owned-runtime-hidden', '/run/user/2999'];
  for (const directory of hiddenDirectories) {
    await mkdir(directory, { mode: 0o755 });
    await writeFile(join(directory, 'public-sentinel'), 'owned namespace boundary\n', { mode: 0o644 });
    assert.equal(await command('/usr/sbin/runuser', ['--user', 'crew-execution', '--', '/usr/bin/cat', join(directory, 'public-sentinel')]),
      'owned namespace boundary');
  }
  const runtimePid = Number(await command('/usr/bin/systemctl', ['show', 'crew-runtime.service', '--property=MainPID', '--value']));
  assert.ok(Number.isSafeInteger(runtimePid) && runtimePid > 1);
  const runtimeRoot = `/proc/${runtimePid}/root`;
  const socket = await lstat(runtimeRoot + '/run/user/2001/docker.sock');
  assert.ok(socket.isSocket()); assert.equal(socket.uid, 2001);
  for (const directory of hiddenDirectories) {
    await assert.rejects(readFile(runtimeRoot + directory + '/public-sentinel'),
      error => error.code === 'ENOENT' || error.code === 'EACCES');
    await rm(directory, { recursive: true });
  }
  const captured = JSON.parse(await readFile(base + '/capture-request.json', 'utf8'));
  const configurationFile = '/etc/crew/backup-capture.json', verificationKey = '/etc/crew/public/backup-signing.pem';
  await writeFile(verificationKey, await readFile(base + '/verification.pem'), { mode: 0o644 });
  await json('/etc/crew/backup-upload.json', { version: 1, installationId: deployment.installationId,
    region: 'nyc3', bucket: 'crew-owned-fixture', credentialsFile: '/etc/crew/unused-spaces.json', verificationKeyFile: verificationKey,
    cryptoHelper: release + '/deploy/vm/backup-crypto.py', lockHelper: runtime + '/job-worker-lock',
    outbox: '/var/lib/crew/backup-outbox', receipts: '/var/lib/crew/backup/receipts' });
  await json(configurationFile, { version: 1, installationId: deployment.installationId, codingConfiguration: '/etc/crew/coding.json',
    workspacePlan: '/etc/crew/public/workspace-filesystem.json', uploadConfiguration: '/etc/crew/backup-upload.json', imageReference: 'owned-full-ubuntu-24.04',
    postgres: { ...captured.postgres, application: database }, temporal: { address: '127.0.0.1:7233' },
    stateRoots: [{ id: 'broker', path: '/var/lib/crew/broker', account: 'root' },
      { id: 'runtime', path: '/var/lib/crew/runtime-state', account: 'crew-execution' },
      { id: 'allocator', path: '/var/lib/crew/workspace-state', account: 'root' },
      { id: 'sdk', path: coding.directory, account: 'crew-worker' }], additionalConsumers: [],
    publicRoots: ['/etc/crew/public'], publicFiles: ['/usr/lib/sysusers.d/crew.conf', '/usr/lib/tmpfiles.d/crew.conf',
      '/usr/lib/tmpfiles.d/crew-broker-scopes.conf'],
    limits: captured.limits, reserveBytes: 64 * 1024 ** 2,
    encryption: { recipient: base + '/recipient', signingKey: base + '/signing.pem', verificationKey } });
  const fence = new FileRecoveryFence(fenceDirectory);
  const core = new InstallationRecovery(pool, fence); await core.initializeFence();
  const pins = { applicationCommit: deployment.applicationCommit,
    lockfileSha256: deployment.lockfileSha256, temporal: { mode: 'persistent', serverVersion: '1.32.2', persistenceFormat: 'postgresql/v12' },
    logicalNativeRoot: coding.directory };
  const active = await readFile(base + '/active-source-workload.json', 'utf8')
    .then(value => {
      const selected=JSON.parse(value);assert.deepEqual(selected,{version:1,remoteQuarantine:Boolean(selected.remoteQuarantine)});return selected;
    },
      error => { if (error.code === 'ENOENT') return false; throw error; });
  if (active) {
    await chmod(base + '/source-workload.mjs', 0o644);
    await command(runtime + '/node', [base + '/source-workload.mjs', 'prepare', active.remoteQuarantine ? 'remote' : 'local']);
    const dropin = '[Service]\nRestart=no\nExecStart=\nExecStart=' + runtime + '/node ' + base + '/source-workload.mjs worker\n';
    await mkdir('/etc/systemd/system/crew-coding.service.d', { recursive: true, mode: 0o755 });
    await writeFile('/etc/systemd/system/crew-coding.service.d/owned-source-workload.conf', dropin, { mode: 0o644 });
    await writeFile('/etc/crew/public/source-workload-dropin.conf', dropin, { mode: 0o644 });
    await command('/usr/bin/systemctl', ['daemon-reload']);
    await command('/usr/bin/systemctl', ['start', 'crew-coding.service']);
    await until(async () => {
      const progress = JSON.parse(await readFile(join(coding.directory, 'source-workload-progress.json'), 'utf8'));
      return Object.values(progress).length === 2 && Object.values(progress).every(value => value.held && value.requests === 2);
    }, 'Two actual Native responses held under the installed worker unit');
  }
  const goodConfiguration = JSON.parse(await readFile(configurationFile, 'utf8'));
  const maintenance = new InstallationMaintenance(pool);
  const beforeInvalid = await core.status(), admissionBeforeInvalid = await maintenance.status();
  const authorityBeforeInvalid = await fence.verifyOwner(beforeInvalid.control.installation, beforeInvalid.control.instance);
  await json(configurationFile, { ...goodConfiguration, publicFiles: [...goodConfiguration.publicFiles, '/etc/crew/coding.env'] });
  const invalid = await openReferenceCapture({ pool, fence, configurationFile, pins });
  await assert.rejects(invalid.run('scheduled'));
  assert.deepEqual(await core.status(), beforeInvalid);
  assert.deepEqual(await maintenance.status(), admissionBeforeInvalid);
  assert.deepEqual(await fence.verifyOwner(beforeInvalid.control.installation, beforeInvalid.control.instance), authorityBeforeInvalid);
  assert.deepEqual(await readdir('/var/lib/crew/backup-capture/runs'), []);
  await assert.rejects(lstat('/var/lib/crew/backup-capture/inhibit'), error => error.code === 'ENOENT');
  await json(configurationFile, goodConfiguration);
  if (active) await command(runtime + '/node', [base + '/source-workload.mjs', 'pause', active.remoteQuarantine ? 'remote' : 'local']);
  const service = await openReferenceCapture({ pool, fence, configurationFile, pins });
  const result = await service.run('scheduled'); assert.equal(result.kind, 'sealed'); assert.equal(result.availability, 'active');
  const status = await service.status(); assert.equal(status.phase, 'active'); assert.equal(status.maintenance, 'open');
  assert.equal(status.pendingEncryption, 0); assert.equal(status.unfinished, 0); assert.equal(status.missed, false);
  assert.equal((await service.run('recover')).kind, 'idle');
  await runtimeClient.inventory(); await brokerClient.inventory();
  const journal = await command('/usr/bin/journalctl', ['--no-pager', '-u', 'crew-backup-drain.service', '-o', 'cat']);
  assert.match(journal, /"status":"sql_drained"/);
  const runs = await readdir('/var/lib/crew/backup-capture/runs'); assert.equal(runs.length, 1);
  const record = JSON.parse(await readFile(join('/var/lib/crew/backup-capture/runs', runs[0], 'request.json'), 'utf8'));
  assert.equal(record.generation, result.generation);
  if (active) {
    await until(async () => {
      const progress = JSON.parse(await readFile(join(coding.directory, 'source-workload-progress.json'), 'utf8'));
      const counts = Object.values(progress).map(value => value.requests).sort();
      return JSON.stringify(counts) === '[2,3]' && !(await pool.query(
        "SELECT 1 FROM birbcrew_ts.job_executions WHERE state->>'kind'<>'released' LIMIT 1")).rowCount;
    }, 'One actual model reconciliation after Source resume; paused job stays paused');
    await command(runtime + '/node', [base + '/source-workload.mjs', 'check', record.holdId]);
  }
  // The shell runs the actual units only after this Node coordinator exits.
  // A second live Root runtime outside their ancestry must prevent closure.
  await writeFile('/etc/crew/backup-operator.mjs',
    `import pg from ${JSON.stringify(release + '/node_modules/pg/lib/index.js')};\n` +
    `import {openReferenceCapture} from ${JSON.stringify(release + '/src/service/reference-capture.ts')};\n` +
    `import {FileRecoveryFence} from ${JSON.stringify(release + '/src/service/recovery-fence.ts')};\n` +
    `const pool=new pg.Pool({host:'/run/postgresql',user:'root',database:${JSON.stringify(database)},application_name:'crew-reference-capture:'+process.pid,max:12,statement_timeout:15000});\n` +
    `export const {operator,run,status}=await openReferenceCapture({pool,fence:new FileRecoveryFence(${JSON.stringify(fenceDirectory)}),configurationFile:${JSON.stringify(configurationFile)},pins:${JSON.stringify(pins)}});\n`,
    { mode: 0o600 });
  const encryptionFailure = await readFile(base + '/encryption-failure.json', 'utf8')
    .then(value => {
      const selected=JSON.parse(value);assert.deepEqual(selected,{version:1,remoteQuarantine:Boolean(selected.remoteQuarantine)});return selected;
    },
      error => { if (error.code === 'ENOENT') return false; throw error; });
  if (encryptionFailure) {
    const { exercisePendingEncryption } = await import(pathToFileURL(base + '/source-encryption.mjs').href);
    const evidence = await exercisePendingEncryption({ service, base, signingKey: base + '/signing.pem',
      previousBundle: join('/var/lib/crew/backup-outbox', result.backupId), runtimeClient, brokerClient });
    await json(base + '/source-encryption-evidence.json', evidence);
  }
  await json(base + '/live-source-evidence.json', { installedSourceFactory: true, installationCommit: deployment.applicationCommit,
    actualBrokerRuntimeAllocatorAndTemporal: true, actualRuntimeDirectoryBoundary: true, privateExportRefusedBeforeMaintenance: true,
    actualWorkerUidSqlDrainer: true, matchingCaptureSealed: true,
    sourceAutomaticallyResumed: true, recoveryReplayIdle: true, missedAndPendingClear: true,
    workload: active ? 'active_native_jobs' : 'empty_coding_workload',
    activeNativeAndWatchWorkload: active ? 'native_running_and_pause_only' : 'not_exercised', generation: result.generation });
} finally { await pool.end(); }
