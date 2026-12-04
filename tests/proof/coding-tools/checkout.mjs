import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Owned image proof. The host fixture creates local Git data; only the fixed
 * production launcher imports it, using actual rootless namespace ownership. */
export async function qualifyCheckoutContainer({ root, image, output, docker, owned }) {
  const helpers = new URL('./image/checkout/src/service/', import.meta.url);
  const { canonical } = await import(new URL('canonical-json.ts', helpers));
  const { checkoutImport, checkoutWorkerResult } = await import(new URL('job-checkout-contract.ts', helpers));
  const { prepareCandidateTree } = await import(new URL('job-candidate-tree.ts', helpers));
  const { gitSourceTree, gitSourceTreeReceiptFor, parseGitSourceListing } = await import(new URL('job-git-source-tree.ts', helpers));
  const seed = join(root, 'checkout-seed'), inputs = join(root, 'checkout-inputs'), bundlePath = join(inputs, 'repository.bundle');
  mkdirSync(seed, { mode: 0o700 }); mkdirSync(inputs, { mode: 0o700 });
  const body = Buffer.from('\ufeffOwned checkout é 🪶\n'), binary = Buffer.from([0, 255, 128, 10]);
  writeFileSync(join(seed, 'README.md'), body); writeFileSync(join(seed, 'payload.bin'), binary);
  const git = (...args) => execFileSync('/usr/bin/git', ['--no-pager', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: seed, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' }, timeout: 10000 });
  git('init', '--quiet', '--template=', '--object-format=sha1', '--initial-branch=owned-checkout'); git('add', '--', 'README.md', 'payload.bin');
  git('-c', 'user.name=Owned fixture', '-c', 'user.email=fixture@invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Owned checkout source');
  const sourceId = randomUUID(), commit = { format: 'sha1', hex: git('rev-parse', 'HEAD').toString('ascii').trim() };
  const listing = parseGitSourceListing(git('ls-tree', '-rz', '--full-tree', commit.hex), 'sha1');
  const tree = prepareCandidateTree({ format: 'sha1', entries: listing.map(entry => {
    const bytes = readFileSync(join(seed, entry.path));
    return { kind: 'file', mode: entry.mode, path: entry.path, gitBlob: entry.object, bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') };
  }) });
  assert.equal(tree.gitTree.hex, git('rev-parse', 'HEAD^{tree}').toString('ascii').trim());
  const source = gitSourceTree.parse({ version: 1, commit, gitTree: tree.gitTree, treeDigest: tree.treeDigest, entries: tree.entries, bytes: body.length + binary.length });
  git('update-ref', `refs/crew/export/${sourceId}`, commit.hex); git('bundle', 'create', '--version=3', bundlePath, `refs/crew/export/${sourceId}`);
  const bundle = readFileSync(bundlePath), request = checkoutImport.parse({ version: 1, operationId: randomUUID(),
    bundle: { version: 1, bundleId: sourceId, commit, bytes: bundle.length, digest: createHash('sha256').update(bundle).digest('hex') }, source: gitSourceTreeReceiptFor({ sourceId, source }) });
  writeFileSync(join(inputs, 'source.json'), canonical(source)); writeFileSync(join(inputs, 'request.json'), canonical(request));
  for (const name of ['source.json', 'repository.bundle', 'request.json']) chmodSync(join(inputs, name), 0o444);
  chmodSync(inputs, 0o555);
  function run(name, stage, entrypoint, args, expected) {
    const id = docker('create', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '65534:65534',
      '--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--pids-limit', '64', '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m', '--workdir', '/workspace',
      '--env', 'NODE_OPTIONS=', '--env', 'NODE_PATH=', '--mount', `type=bind,source=${stage},target=/workspace${entrypoint === '/usr/local/bin/node' ? ',readonly' : ''}`,
      '--mount', `type=bind,source=${inputs},target=/run/crew-checkout,readonly`, '--entrypoint', entrypoint, image, ...args).trim();
    assert.match(id, /^[a-f0-9]{64}$/); owned.push(id);
    // start --attach may exit nonzero for a deliberate refusal. Inspect the
    // actual completed container; a transport error alone is not its exit code.
    let stdout;
    try { stdout = docker('start', '--attach', id); }
    catch (error) { assert.equal(error.status, expected); stdout = error.stdout; }
    const state = JSON.parse(docker('inspect', id))[0];
    assert.equal(state.State.Running, false); assert.equal(state.State.Pid, 0); assert.equal(state.State.ExitCode, expected);
    assert.deepEqual(state.Config.Entrypoint, [entrypoint]); assert.deepEqual(state.Config.Cmd ?? [], args);
    assert.equal(state.HostConfig.NetworkMode, 'none'); assert.equal(state.HostConfig.ReadonlyRootfs, true);
    assert.equal(state.Config.User, '65534:65534'); assert.deepEqual(state.HostConfig.CapDrop, ['ALL']); assert.ok(state.HostConfig.SecurityOpt.includes('no-new-privileges'));
    assert.equal(state.Mounts.length, 2); assert.equal(state.Mounts.find(mount => mount.Destination === '/run/crew-checkout').RW, false);
    writeFileSync(join(output, `${name}-inspect.json`), JSON.stringify(state));
    assert.ok(Buffer.byteLength(stdout) <= 32768); writeFileSync(join(output, `${name}-result.json`), stdout);
    return JSON.parse(stdout);
  }
  const stage = join(root, 'checkout-stage'), rejected = join(root, 'checkout-rejected-stage');
  const imported = checkoutWorkerResult.parse(run('crew-checkout-owned-import', stage, '/usr/local/bin/crew-checkout-launch', [], 0));
  assert.equal(imported.kind, 'imported'); if (imported.kind !== 'imported') throw new Error('Missing import receipt');
  assert.deepEqual(imported.receipt, { ...request, treeDigest: source.treeDigest, entries: source.entries.length, bytes: source.bytes });
  const verify = `const fs=require('node:fs'),cp=require('node:child_process'); const git=(...args)=>cp.execFileSync('/usr/bin/git',['-C','/workspace',...args],{env:{HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',PATH:'/usr/bin:/bin'}}).toString('utf8'); process.stdout.write(JSON.stringify({readme:fs.readFileSync('/workspace/README.md').toString('base64'),binary:fs.readFileSync('/workspace/payload.bin').toString('base64'),head:git('rev-parse','HEAD').trim(),status:git('status','--porcelain'),remotes:git('remote'),history:git('log','--format=%s'),mode:fs.statSync('/workspace').mode&4095,uid:process.getuid()}));`;
  assert.deepEqual(run('crew-checkout-owned-readback', stage, '/usr/local/bin/node', ['--disable-sigusr1', '-e', verify], 0), {
    readme: body.toString('base64'), binary: binary.toString('base64'), head: commit.hex, status: '', remotes: '', history: 'Owned checkout source\n', mode: 0o700, uid: 65534 });
  chmodSync(join(inputs, 'request.json'), 0o600); writeFileSync(join(inputs, 'request.json'), canonical({ ...request, directory: '/etc' })); chmodSync(join(inputs, 'request.json'), 0o444);
  assert.deepEqual(run('crew-checkout-owned-unknown-field', rejected, '/usr/local/bin/crew-checkout-launch', [], 1), { kind: 'refused', code: 'checkout_import_unproven' });
  assert.deepEqual(run('crew-checkout-owned-refused-readback', rejected, '/usr/local/bin/node', ['--disable-sigusr1', '-e', "process.stdout.write(JSON.stringify(require('node:fs').readdirSync('/workspace')));"], 0), []);
  return { packagedFixedHelper: true, actualRootlessOwnership: true, workspaceMode: '0700', exactBinaryAndUnicode: true, localHistoryAndCleanStatus: true,
    noCredentialsOrNetworkMounts: true, unknownInputFieldRefusedBeforeWriting: true, helperScopeExitedBeforeReadback: true, runtimeJournalIntegration: 'unrun' };
}
