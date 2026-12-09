import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, statSync, symlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { qualifyCheckoutContainer } from './checkout.mjs';

assert.equal(process.env.CREW_EPHEMERAL_ROOTLESS_PROBE, '1');
assert.equal(process.versions.node, '24.22.3');
const root = process.env.CREW_CODING_PROOF_ROOT, image = process.env.CREW_CODING_IMAGE_ID, output = process.env.CREW_CODING_OUTPUT;
assert.match(root, /^\/home\/crew-rootless-probe\/coding-tool-workspaces$/);
assert.match(image, /^sha256:[a-f0-9]{64}$/); assert.ok(output.endsWith('/crew-coding-tools'));
assert.equal(statSync(root).uid, process.getuid()); assert.equal(statSync(root).mode & 0o777, 0o700);
const owned = [], observations = []; let sequence = 0;
const docker = (...args) => execFileSync('/opt/crew-rootless-probe-29.10.1/bin/docker', args, { env: process.env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
for (const job of ['a', 'b']) {
  mkdirSync(join(root, job));
  for (const directory of ['workspace', 'home', 'cache']) { mkdirSync(join(root, job, directory)); chmodSync(join(root, job, directory), 0o777); }
  writeFileSync(join(root, job, 'workspace', 'identity.txt'), job);
}
writeFileSync(join(root, 'host-only-sentinel'), 'SYNTHETIC_HOST_ONLY_SENTINEL');
chmodSync(join(root, 'host-only-sentinel'), 0o600);
symlinkSync('/etc/hostname', join(root, 'a', 'workspace', 'escape'));
symlinkSync('identity.txt', join(root, 'a', 'workspace', 'internal-link'));
writeFileSync(join(root, 'a', 'workspace', 'binary'), Buffer.from([0xff, 0, 0x80]));
async function invoke(job, request, expect = 0) {
  const name = `crew-tool-proof-${++sequence}`, base = join(root, job);
  const input = join(root, `request-${sequence}.json`);
  writeFileSync(input, JSON.stringify(request), { mode: 0o444, flag: 'wx' });
  const id = docker('create', '--name', name, '--pull', 'never', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '65534:65534',
    '--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--pids-limit', '64',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m', '--workdir', '/workspace',
    '--env', 'CREW_JOB_TOOL_RUNNER=1', '--env', 'HOME=/home/job', '--env', 'XDG_CACHE_HOME=/cache',
    '--env', 'NODE_OPTIONS=', '--env', 'NODE_PATH=',
    '--mount', `type=bind,source=${base}/workspace,target=/workspace`,
    '--mount', `type=bind,source=${base}/home,target=/home/job`,
    '--mount', `type=bind,source=${base}/cache,target=/cache`,
    '--mount', `type=bind,source=${input},target=/run/crew-input.json,readonly`, image).trim();
  assert.match(id, /^[a-f0-9]{64}$/); owned.push(id);
  writeFileSync(join(output, `${sequence}-handle.json`), JSON.stringify({ name, id, job, kind: request.kind }));
  const current = sequence;
  const raw = await new Promise((resolveDone, reject) => {
    const child = spawn('/opt/crew-rootless-probe-29.10.1/bin/docker', ['start', '--attach', id], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('container tool deadline exceeded')); }, 20000);
    child.stdout.on('data', bytes => { stdout += bytes; if (Buffer.byteLength(stdout) > 65536) { child.kill('SIGKILL'); reject(new Error('tool output exceeded protocol limit')); } });
    child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-4096); });
    child.once('error', reject);
    child.once('close', code => { clearTimeout(timer); try { assert.equal(code, expect, stderr); resolveDone(stdout); } catch (error) { reject(error); } });
  });
  assert.ok(Buffer.byteLength(raw.trim()) <= 32768);
  const result = JSON.parse(raw), inspect = JSON.parse(docker('inspect', id))[0];
  assert.equal(inspect.State.Running, false); assert.equal(inspect.State.Pid, 0); assert.equal(inspect.State.ExitCode, expect);
  assert.equal(inspect.HostConfig.ReadonlyRootfs, true); assert.equal(inspect.HostConfig.NetworkMode, 'none');
  assert.equal(inspect.Config.OpenStdin, false);
  assert.deepEqual(inspect.Config.Entrypoint, ['/usr/local/bin/crew-tool-launch', '/usr/local/bin/node', '--disable-sigusr1', '/opt/crew-tool.mjs']);
  assert.ok((inspect.Config.Cmd ?? []).length === 0);
  const mountedInput = inspect.Mounts.find(mount => mount.Destination === '/run/crew-input.json');
  assert.equal(mountedInput.Source, input); assert.equal(mountedInput.RW, false);
  assert.deepEqual(inspect.HostConfig.CapDrop, ['ALL']); assert.equal(inspect.Config.User, '65534:65534');
  assert.ok(inspect.HostConfig.SecurityOpt.includes('no-new-privileges'));
  writeFileSync(join(output, `${current}-result.json`), JSON.stringify(result));
  writeFileSync(join(output, `${current}-inspect.json`), JSON.stringify(inspect));
  observations.push({ sequence: current, job, kind: request.kind, containerId: id, resultKind: result.kind, bytes: Buffer.byteLength(raw) });
  return result;
}
let checkout;
try {
  checkout = await qualifyCheckoutContainer({ root, image, output, docker, owned });
  writeFileSync(join(root, 'a/workspace/quota-probe.c'), readFileSync(new URL('./quota-guard-syscalls.c', import.meta.url)));
  const quota = await invoke('a', { kind: 'command', purpose: 'test', command: 'cc -static -std=c11 -O2 -Wall -Wextra -Werror quota-probe.c -o quota-probe && ./quota-probe' });
  assert.equal(quota.exitCode, 0); assert.deepEqual(JSON.parse(quota.stdout.text), { project: 1, flags: 1, compat: 1, inspection: 9 });
  const body = '\ufeff  e\u0301 exact\n\tsecond line\n';
  const created = await invoke('a', { kind: 'write', path: 'exact.txt', text: body, expectedDigest: null }); assert.equal(created.afterDigest, digest(body));
  const read = await invoke('a', { kind: 'read', path: 'exact.txt' }); assert.equal(read.text, body); assert.equal(read.digest, digest(body));
  const edited = await invoke('a', { kind: 'patch', path: 'exact.txt', oldText: 'second', newText: 'patched', expectedDigest: read.digest });
  assert.equal(edited.afterDigest, digest(body.replace('second', 'patched')));
  assert.equal((await invoke('a', { kind: 'write', path: 'exact.txt', text: 'stale', expectedDigest: read.digest }, 1)).code, 'file_changed');
  assert.equal((await invoke('a', { kind: 'read', path: 'exact.txt' })).text, body.replace('second', 'patched'));
  assert.equal((await invoke('a', { kind: 'read', path: 'escape' }, 1)).code, 'path_escape');
  assert.equal((await invoke('a', { kind: 'write', path: 'internal-link', text: 'escape', expectedDigest: digest('a') }, 1)).code, 'symlink_write');
  for (const path of ['../host-only-sentinel', '/etc/passwd', 'a/../../escape']) assert.equal((await invoke('a', { kind: 'read', path }, 1)).code, 'invalid_path');
  const listing = await invoke('a', { kind: 'list' }); assert.equal(listing.entries.find(entry => entry.name === 'escape').kind, 'symlink');
  assert.equal((await invoke('a', { kind: 'search', text: 'patched' })).matches[0].path, 'exact.txt');
  assert.equal((await invoke('a', { kind: 'read', path: 'binary' }, 1)).code, 'binary_file');
  assert.equal((await invoke('a', { kind: 'read', path: 'binary', encoding: 'base64' })).text, Buffer.from([0xff, 0, 0x80]).toString('base64'));
  const unicode = await invoke('a', { kind: 'read', path: 'exact.txt', maxBytes: 7 }); assert.equal(unicode.text, '\ufeff  e'); assert.equal(unicode.nextOffset, 6);
  const continued = await invoke('a', { kind: 'read', path: 'exact.txt', offset: unicode.nextOffset, maxBytes: 4 }); assert.equal(continued.text, '\u0301 e');
  assert.equal((await invoke('a', { kind: 'read', path: 'exact.txt', maxBytes: 1 }, 1)).code, 'utf8_boundary');
  const isolated = await invoke('a', { kind: 'command', purpose: 'test', command: `test ! -e '${root}/host-only-sentinel' && test ! -e /var/run/docker.sock && test -z "$OPENCODE_GO_API_KEY" && test -z "$GH_TOKEN" && test -z "$SSH_AUTH_SOCK" && test ! -w /etc && test -r /run/crew-input.json && test ! -w /run/crew-input.json && printf isolated` }); assert.equal(isolated.exitCode, 0); assert.equal(isolated.stdout.text, 'isolated');
  const large = await invoke('a', { kind: 'command', purpose: 'test', command: `node -e 'process.stdout.write("HEAD"+"x".repeat(1048576)+"TAIL");process.stderr.write("\\u0000".repeat(20000)+"ERROR_END")'` });
  assert.equal(large.stdout.totalBytes, 1048584); assert.ok(large.stdout.text.startsWith('HEAD')); assert.ok(large.stdout.text.endsWith('TAIL')); assert.equal(large.stdout.truncated, true); assert.equal(large.stderr.totalBytes, 20009); assert.ok(large.stderr.text.endsWith('ERROR_END'));
  const nonzero = await invoke('a', { kind: 'command', purpose: 'test', command: 'printf failing >&2; exit 42' }); assert.equal(nonzero.exitCode, 42); assert.equal(nonzero.stderr.text, 'failing');
  const inspectorScript = `const http=require('node:http');process.kill(1,'SIGUSR1');setTimeout(()=>{const request=http.get('http://127.0.0.1:9229/json/list',response=>{response.resume();process.exit(42)});request.on('error',error=>{if(error.code!=='ECONNREFUSED')process.exit(43);process.stdout.write('inspector_denied');process.exit(37)});request.setTimeout(1500,()=>process.exit(44))},100)`;
  const inspectorCommand = "node -e '" + inspectorScript.replaceAll("'", "'\\''") + "'";
  const debuggerDenied = await invoke('a', { kind: 'command', purpose: 'test', command: inspectorCommand });
  assert.equal(debuggerDenied.exitCode, 37); assert.equal(debuggerDenied.stdout.text, 'inspector_denied'); assert.equal(debuggerDenied.timedOut, false);
  const timeout = await invoke('a', { kind: 'command', purpose: 'test', command: "trap '' TERM; while :; do sleep 1; done", timeoutMs: 50 }); assert.equal(timeout.timedOut, true); assert.equal(timeout.signal, 'SIGKILL');
  await invoke('a', { kind: 'command', purpose: 'test', command: `node -e 'setInterval(()=>require("fs").appendFileSync("heartbeat","x"),10)' >/dev/null 2>&1 & printf launched` });
  const beat = join(root, 'a', 'workspace', 'heartbeat'), before = (() => { try { return statSync(beat).size; } catch (error) { if (error.code === 'ENOENT') return 0; throw error; } })();
  await new Promise(resolveDone => setTimeout(resolveDone, 500));
  assert.equal((() => { try { return statSync(beat).size; } catch (error) { if (error.code === 'ENOENT') return 0; throw error; } })(), before);
  const concurrent = await Promise.all(['a', 'b'].map(job => invoke(job, { kind: 'command', purpose: 'test', command: `test "$(cat identity.txt)" = '${job}'; git -c init.defaultBranch=fixture init -q .; printf '${job}' > tracked.txt; git add tracked.txt; git -c user.name=Fixture -c user.email=fixture@invalid commit -qm initial; sleep 1; git status --porcelain; cat tracked.txt` })));
  for (const [i, result] of concurrent.entries()) { assert.equal(result.exitCode, 0); assert.ok(result.stdout.text.endsWith(i === 0 ? 'a' : 'b')); }
  assert.equal(readFileSync(join(root, 'b', 'workspace', 'identity.txt'), 'utf8'), 'b');
  assert.equal(readFileSync(join(root, 'a', 'workspace', 'exact.txt'), 'utf8'), body.replace('second', 'patched'));
  writeFileSync(join(output, 'observations.json'), JSON.stringify(observations, null, 2));
} finally {
  let removed = true;
  for (const id of owned) try { docker('rm', '--force', id); } catch { removed = false; }
  assert.ok(removed, 'known container cleanup must be confirmed');
}
writeFileSync(join(output, 'result.json'), JSON.stringify({ codingContainerTools: 'passed', checkout, operations: observations.length, allKnownContainersRemoved: true, exactUtf8AndBOM: true, guardedAtomicEdits: true, symlinkEscapeRefused: true, boundedCommandOutput: true, toolWrapperInspectorDenied: true, termIgnoringCommandKilled: true, detachedHeartbeatStopped: true, concurrentIndependentGitDirectories: true, serviceJournalIntegration: 'unrun', quotaAllocator: 'unrun', fullWP4Qualification: 'unrun' }));
