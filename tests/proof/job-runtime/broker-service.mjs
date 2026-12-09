import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { chmod, chown, lstat, mkdir, readFile, readdir, rmdir, symlink, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

/** Only the existing owned, disposable CI VM may install this fixture. It
 * starts the production Root service and uses generated credentials exclusively. */
export async function startOwnedBroker({ workspaces, installationId, executionUid, databaseUrl, node, output, publicationFault }) {
  assert.equal(process.getuid(), 0); assert.equal(process.env.CREW_EPHEMERAL_ROOTLESS_PROBE, '1');
  assert.equal(process.env.GITHUB_ACTIONS, 'true'); assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(process.env.ImageOS, 'ubuntu24'); assert.match(databaseUrl, /^postgres:\/\/postgres:fixture-only@127\.0\.0\.1:/);
  const source = '/usr/lib/crew-broker-proof', root = '/var/lib/crew/broker-proof', state = join(root, 'state');
  const apiDirectory = '/var/lib/crew/broker-api-proof', cgroupRoot = '/sys/fs/cgroup/crew-broker-native-proof';
  const configPath = '/etc/crew/proof-broker.json', credentialsPath = '/etc/crew/proof-broker-hosts.yml';
  const command = (file, args) => execFileSync(file, args, { env: {}, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
  for (const path of [source, root, apiDirectory, cgroupRoot, configPath, credentialsPath])
    await assert.rejects(lstat(path), error => error.code === 'ENOENT');
  // /opt is world-writable on the hosted image. Root executables use a
  // separate protected copy; the existing application fixture keeps its path.
  command('/usr/bin/cp', ['-a', '--reflink=auto', '--', '/opt/crew-relay-proof-source', source]);
  command('/usr/bin/chown', ['-R', '-h', '0:0', source]);
  command('/usr/bin/chmod', ['-R', 'go-w', source]);
  const { initializeBrokerDatabase } = await import(pathToFileURL(join(source, 'tests/proof/job-runtime/broker-database.mts')).href);
  const epoch = await initializeBrokerDatabase({ databaseUrl, installationId });
  const bin = join(source, '.proof/broker-bin'); await mkdir(bin, { mode: 0o755 });
  const brokerNode = join(bin, 'node'); command('/usr/bin/install', ['-m', '0555', node, brokerNode]);
  assert.throws(() => command('/usr/bin/getent', ['group', '4000']));
  command('/usr/sbin/groupadd', ['--gid', '4000', 'crew-proof-broker-clients']);
  command('/usr/sbin/usermod', ['--append', '--groups', 'crew-proof-broker-clients', 'crew-runtime-proof-client']);
  command('/usr/sbin/usermod', ['--append', '--groups', 'crew-proof-broker-clients', 'crew-rootless-probe']);
  // Load SQL in the trusted runtime from the protected dependency closure.
  // This package never enters the unprivileged helper image.
  await symlink(join(source, 'node_modules/pg'), '/opt/crew-rootless-probe-29.10.1/quota-fixtures/app/node_modules/pg');
  const executionGroups = command('/usr/bin/id', ['-G', 'crew-rootless-probe']).trim().split(/\s+/).map(Number);
  assert.ok(executionGroups.includes(4000)); assert.equal(executionGroups.includes(2000), false);
  await mkdir(root, { mode: 0o700 }); await mkdir(state, { mode: 0o700 });
  await mkdir(apiDirectory, { mode: 0o750 }); await chown(apiDirectory, 0, 4000);
  await mkdir(cgroupRoot, { mode: 0o700 }); await chmod(cgroupRoot, 0o700);
  await writeFile(join(cgroupRoot, 'cgroup.subtree_control'), '+cpu +memory +pids');
  const ownerUid = (await lstat(process.env.GITHUB_WORKSPACE)).uid;
  assert.ok(ownerUid >= 1000 && ownerUid !== 2000);
  await writeFile(credentialsPath, 'github.com:\n  user: fixture\n  oauth_token: fixture_only_never_a_live_operator_token_123456\n', { mode: 0o600 });
  await chown(credentialsPath, ownerUid, ownerUid);
  const hooks = join(source, '.proof/broker-hooks'); await mkdir(hooks, { mode: 0o755 });
  command('/usr/bin/install', ['-m', '0555', join(process.env.GITHUB_WORKSPACE, '.proof/bin/job-git-push-guard'), join(hooks, 'pre-push')]);
  for (const name of ['job-broker-service-launch', 'job-broker-launch', 'job-git-credential'])
    command('/usr/bin/install', ['-m', '0555', join(process.env.GITHUB_WORKSPACE, '.proof/bin', name), join(bin, name)]);
  const programs = [brokerNode, ...['job-broker-service-launch', 'job-broker-launch', 'job-git-credential'].map(name => join(bin, name)),
    join(hooks, 'pre-push'), ...(await readdir(join(source, 'src/service'))).filter(name => name.endsWith('.ts')).map(name => join(source, 'src/service', name))];
  await writeFile(join(output, 'broker-source-and-binary-hashes.txt'), command('/usr/bin/sha256sum', programs));
  const { ownedCheckoutReceiver } = await import(pathToFileURL(join(source, 'tests/proof/job-runtime/ssh-receiver.mts')).href);
  // Fetch the verified public release before the owned SSH fixture maps github.com.
  const { pinnedGitHubCli } = await import(pathToFileURL(join(source, 'tests/proof/broker-gh-cli.mts')).href);
  const gh = await pinnedGitHubCli();
  const receiver = await ownedCheckoutReceiver({ ownerUid, output });
  let publication;
  try {
    const { startOwnedPublicationGitHub } = await import(pathToFileURL(join(source, 'tests/proof/job-runtime/publication-github.mts')).href);
    publication = await startOwnedPublicationGitHub({ token: 'fixture_only_never_a_live_operator_token_123456', port: 443, output,
      interruptMetadata: Boolean(publicationFault), base: receiver.commit.hex, branch: ref => receiver.branch(ref) },gh);
    const config = { version: 1, ...epoch, directory: state, databaseUrl, executionUid, workspaces,clientUids:[61001],
      credentials: { credentialUid: 2000, github: { kind: 'gh_hosts_file', path: credentialsPath, ownerUid, account: 'fixture' }, ssh: receiver.credentialSource },
      dispatch: { cgroupRoot, credentialUid: 2000, credentialGid: 2000, launcher: join(bin, 'job-broker-launch'), node: brokerNode,
        worker: join(source, 'src/service/job-broker-worker.ts'), readWorker: join(source, 'src/service/job-push-read-worker.ts'), watchWorker: join(source, 'src/service/job-watch-worker.ts'), programs: { credentialHelper: join(bin, 'job-git-credential'), hooksDirectory: hooks } },
      api: { socket: join(apiDirectory, 'broker.sock'), clientGid: 4000 } };
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    const paths = new Set();
    for (const file of [brokerNode, join(source, 'src/service/job-broker-initialize.ts'), configPath]) {
      let path = file;
      for (;;) { paths.add(path); if (path === '/') break; path = dirname(path); }
    }
    const permissions = [];
    for (const path of paths) { const stat = await lstat(path); permissions.push({ path, uid: stat.uid, gid: stat.gid, mode: (stat.mode & 0o7777).toString(8) }); }
    await writeFile(join(output, 'broker-program-paths.json'), JSON.stringify(permissions));
    const launcher = join(bin, 'job-broker-service-launch');
    const initialized = JSON.parse(command(launcher, [state, brokerNode, join(source, 'src/service/job-broker-initialize.ts'), configPath]));
    assert.equal(initialized.event, 'crew.broker.initialized');
    const client = { ...config.api, identity: initialized.identity };
    const managers = [];
    const startManager = () => {
      const child = spawn(launcher, [state, brokerNode, join(source, 'src/service/job-broker-service.ts'), configPath],
        { env: {}, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const manager = { child, stdout: '', stderr: '', closed: false, done: null };
      child.stdout.on('data', bytes => { manager.stdout += bytes.toString(); });
      child.stderr.on('data', bytes => { manager.stderr += bytes.toString(); });
      manager.done = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => { manager.closed = true; resolve({ code, signal }); });
      });
      manager.done.catch(() => {}); managers.push(manager); return manager;
    };
    const ready = async (manager, signal) => {
      for (let count = 0; count < 300; count++) {
        signal?.throwIfAborted();
        if (manager.closed) throw new Error('Owned broker exited before ready: ' + manager.stderr);
        if (manager.stderr.includes('"event":"crew.broker.ready"')) return;
        await delay(100, undefined, { signal });
      }
      throw new Error('Owned broker readiness timeout');
    };
    let manager = startManager(), fault;
    let closing;
    const close = () => closing ??= (async () => {
      try {
        await fault?.close();
        if (!manager.closed) process.kill(-manager.child.pid, 'SIGTERM');
        const result = await Promise.race([manager.done, delay(15000, undefined, { ref: false }).then(() => { throw new Error('Owned broker did not stop'); })]);
        assert.equal(result.code, 0, manager.stderr); assert.equal(result.signal, null);
        for (const instance of managers) assert.equal(instance.stdout, '');
        assert.equal((await readFile(join(cgroupRoot, 'cgroup.procs'), 'utf8')).trim(), '');
        assert.match(await readFile(join(cgroupRoot, 'cgroup.events'), 'utf8'), /^populated 0$/m);
        const { BrokerProcesses } = await import(pathToFileURL(join(source, 'src/service/job-broker-processes.ts')).href);
        const { brokerOwnedPhysicalScopes } = await import(pathToFileURL(join(source, 'src/service/job-broker-contract.ts')).href);
        const { brokerPrivateRegistry, brokerPublicRegistry } = await import(pathToFileURL(join(source, 'src/service/job-broker-history-contract.ts')).href);
        const retained = brokerPublicRegistry(brokerPrivateRegistry.parse(JSON.parse(await readFile(join(state, 'broker.json'), 'utf8'))));
        const processes = await BrokerProcesses.open({ cgroupRoot, credentialUid: 2000 });
        let scopes;
        try {
          scopes = await processes.inventory();
          // Retain failure evidence before the success-only cleanup assertions.
          await writeFile(join(output, 'broker-registry-before-cleanup.json'), JSON.stringify(retained));
          await writeFile(join(output, 'broker-scopes-before-cleanup.json'), JSON.stringify(scopes));
          for (const scope of scopes) {
            const physical = brokerOwnedPhysicalScopes(retained).find(record => record.attemptId === scope.attemptId);
            const attempt = retained.attempts.find(attempt => attempt.attemptId === physical?.owner.attemptId);
            assert.ok(attempt?.phase.kind === 'retired' && physical && !physical.unproven && physical.physical,
              'Only a proven scope of a known retired operation can lose its retained fixture cgroup');
            assert.equal(physical.physical.cgroupInode, scope.cgroupInode);
            assert.deepEqual(scope.pids, []); assert.equal(scope.populated, false);
          }
        } finally { await processes.close(); }
        for (const scope of scopes) await rmdir(join(cgroupRoot, `crew-attempt-${scope.attemptId}`));
        for (const entry of await readdir(cgroupRoot)) assert.equal((await lstat(join(cgroupRoot, entry))).isDirectory(), false);
        await rmdir(cgroupRoot);
        await writeFile(join(output, 'broker-lifecycle.json'), JSON.stringify({ actualRootBrokerService: true, productionNativeLock: true,
          client, ownedServiceReaped: true, emptyOwnedCgroupRemoved: true, generatedCredentialsOnly: true, brokerDispatchQualification: 'separate_proof' }));
      } finally {
        try {
          for (const instance of managers) {
            if (!instance.closed) { try { process.kill(-instance.child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
            await instance.done;
          }
          // Failed assertions must still reap this fixture's native scopes.
          // Successful qualification above removes the root before this runs.
          try {
            await writeFile(join(cgroupRoot, 'cgroup.kill'), '1');
            for (let count = 0;; count++) {
              if (/^populated 0$/m.test(await readFile(join(cgroupRoot, 'cgroup.events'), 'utf8'))) break;
              assert.ok(count < 1000, 'Owned broker scope teardown deadline'); await delay(10);
            }
            for (const entry of await readdir(cgroupRoot)) {
              if ((await lstat(join(cgroupRoot, entry))).isDirectory()) {
                assert.match(entry, /^crew-attempt-[a-f0-9-]{36}$/); await rmdir(join(cgroupRoot, entry));
              }
            }
            await rmdir(cgroupRoot);
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        } finally {
          try { await writeFile(join(output, 'broker-service-stderr.log'), managers.map(instance => instance.stderr).join('')); }
          finally { try { await publication.close(); } finally { await receiver.close(); } }
        }
      }
    })();
    try {
      await ready(manager);
      if (publicationFault) {
        const { startPublicationFault } = await import(pathToFileURL(join(source, 'tests/proof/job-runtime/publication-fault.mts')).href);
        fault = await startPublicationFault({ fault: publicationFault, registryPath: join(state, 'broker.json'), cgroupRoot, output, receiver, publication,
          async crashManager(signal) {
            signal.throwIfAborted(); assert.equal(manager.closed, false);
            process.kill(manager.child.pid, 'SIGKILL');
            const result = await manager.done;
            assert.equal(result.code, null); assert.equal(result.signal, 'SIGKILL');
          },
          async restartManager(signal) {
            signal.throwIfAborted(); assert.equal(manager.closed, true);
            manager = startManager(); await ready(manager, signal);
          } });
      }
      return { client, close, seedCommit: receiver.commit,
        async verifyPublished(input) { await fault?.verify(); await publication.verify(input); return receiver.verifyPublished(input); } };
    } catch (error) { await close(); throw error; }
  } catch (error) { try { await publication?.close(); } finally { await receiver.close(); } throw error; }
}
