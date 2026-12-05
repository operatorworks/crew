// This executable belongs inside the credential-free job container.
import { constants as flags } from 'node:fs';
import { open, realpath, stat, lstat, opendir, rename, unlink } from 'node:fs/promises';
import { join, dirname, basename, resolve, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const qualification = process.env.CREW_TOOL_MODE === 'qualification';
const root = qualification ? '/outputs/source' : '/workspace';
const fileLimit = 8 * 1024 * 1024;
const resultLimit = 32 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
class Refused extends Error { constructor(code) { super(code); this.code = code; } }
const refuse = code => { throw new Refused(code); };
function validPath(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || !value || value.length > 1024 || value.startsWith('/') || value.includes('\\') || value.includes('\0') ||
      (value !== '.' && value.split('/').some(part => !part || part === '.' || part === '..'))) refuse('invalid_path');
  return value;
}
function boundedString(value, max, nonempty = false) {
  if (typeof value !== 'string' || !value.isWellFormed() || Buffer.byteLength(value) > max || (nonempty && !value.length)) refuse('invalid_input');
  return value;
}
function integer(value, fallback, max, min = 0) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) refuse('invalid_input');
  return result;
}
function inside(path) { const child = relative(root, path); return child === '' || (!child.startsWith('../') && child !== '..' && !child.startsWith('/')); }
async function existing(value) {
  const path = await realpath(resolve(root, validPath(value)));
  if (!inside(path)) refuse('path_escape');
  return path;
}
async function regular(value, limit = fileLimit) {
  const path = await existing(value);
  const handle = await open(path, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > limit) refuse('file_limit');
    return { bytes: await handle.readFile(), mode: metadata.mode & 0o777 };
  } finally { await handle.close(); }
}
const text = bytes => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { refuse('binary_file'); } };
async function replaceFile(request, makeBytes) {
  const value = validPath(request.path), parent = await existing(dirname(value));
  if (!(await stat(parent)).isDirectory() || value === '.') refuse('invalid_path');
  const path = join(parent, basename(value));
  let previous = null, mode = 0o644;
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) refuse('symlink_write');
    const current = await regular(relative(root, path), 1024 * 1024);
    previous = current.bytes; mode = current.mode;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const before = previous === null ? null : hash(previous);
  if (request.expectedDigest !== before) refuse('file_changed');
  const bytes = makeBytes(previous);
  if (bytes.length > 1024 * 1024) refuse('file_limit');
  const temporary = join(parent, `.crew-write-${randomUUID()}`);
  let handle;
  try {
    handle = await open(temporary, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, mode);
    await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = undefined;
    await rename(temporary, path);
    const directory = await open(parent, flags.O_RDONLY | flags.O_DIRECTORY);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { if (handle) await handle.close(); await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return { kind: request.kind, path: value, beforeDigest: before, afterDigest: hash(bytes), bytes: bytes.length };
}
function capture() {
  let totalBytes = 0, head = Buffer.alloc(0), tail = Buffer.alloc(0);
  return {
    append(chunk) {
      totalBytes += chunk.length;
      if (head.length < 4096) head = Buffer.concat([head, chunk.subarray(0, 4096 - head.length)]);
      tail = Buffer.concat([tail, chunk.subarray(Math.max(0, chunk.length - 4096))]).subarray(-4096);
    },
    result() {
      let size = 4096;
      for (;;) {
        const truncated = totalBytes > size * 2;
        const bytes = totalBytes <= size ? head.subarray(0, totalBytes) :
          totalBytes <= size * 2 ? Buffer.concat([head.subarray(0, size), tail.subarray(-(totalBytes - size))]) :
            Buffer.concat([head.subarray(0, size), Buffer.from('\n[output truncated]\n'), tail.subarray(-size)]);
        const result = { text: bytes.toString('utf8'), totalBytes, truncated };
        if (Buffer.byteLength(JSON.stringify(result)) <= 14000) return result;
        size = Math.floor(size / 2);
      }
    },
  };
}
async function command(request) {
  const cwd = await existing(request.cwd ?? '.');
  if (!(await stat(cwd)).isDirectory()) refuse('invalid_path');
  const script = boundedString(request.command, 32768, true);
  if (script.includes('\0') || !['inspect', 'test', 'build', 'other'].includes(request.purpose)) refuse('invalid_input');
  const timeoutMs = integer(request.timeoutMs, 600000, 600000, 1);
  const stdout = capture(), stderr = capture();
  let timedOut = false, killTimer, progressTimer, lastProgress = 0, hasOutput = false, progressWritable = true;
  process.stderr.on('error', () => { progressWritable = false; });
  const publishProgress = () => {
    progressTimer = undefined; lastProgress = performance.now();
    if (!hasOutput || !progressWritable || process.stderr.writableLength > 65536) return;
    const frame = { version: 1, kind: 'command_progress', stdout: stdout.result(), stderr: stderr.result() };
    try { process.stderr.write(JSON.stringify(frame) + '\n'); } catch { progressWritable = false; }
  };
  const changed = () => {
    hasOutput = true;
    if (!lastProgress) publishProgress();
    else if (!progressTimer) { progressTimer = setTimeout(publishProgress, Math.max(0, 250 - (performance.now() - lastProgress))); progressTimer.unref(); }
  };
  // The manager terminates the entire container after this process exits. That
  // remains necessary when a repository command starts detached descendants.
  const child = spawn('/bin/sh', ['-c', script], { cwd, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => { stdout.append(chunk); changed(); });
  child.stderr.on('data', chunk => { stderr.append(chunk); changed(); });
  const killGroup = signal => { if (child.pid) try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
  const timer = setTimeout(() => { timedOut = true; killGroup('SIGTERM'); killTimer = setTimeout(() => killGroup('SIGKILL'), 5000); }, timeoutMs);
  timer.unref();
  try {
    const finished = await new Promise((resolveDone, reject) => { child.once('error', reject); child.once('close', (exitCode, signal) => resolveDone({ exitCode, signal })); });
    return { kind: 'command', purpose: request.purpose, ...finished, timedOut, stdout: stdout.result(), stderr: stderr.result() };
  } finally { clearTimeout(timer); clearTimeout(killTimer); clearTimeout(progressTimer); publishProgress(); }
}
async function run(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) refuse('invalid_input');
  switch (request.kind) {
    case 'read': {
      const { bytes } = await regular(request.path);
      const offset = integer(request.offset, 0, fileLimit), max = integer(request.maxBytes, 16384, 16384, 1);
      if (offset > bytes.length) refuse('invalid_offset');
      const encoding = request.encoding ?? 'utf8';
      if (encoding !== 'utf8' && encoding !== 'base64') refuse('invalid_input');
      let end = Math.min(bytes.length, offset + max), value, boundaryTrims = 0;
      // UTF-8 chunks must start at a character boundary. Trim only the final
      // incomplete character and expose the exact next byte offset.
      for (;;) {
        try { value = encoding === 'base64' ? bytes.subarray(offset, end).toString('base64') : text(bytes.subarray(offset, end)); }
        catch (error) { if (error.code !== 'binary_file' || end === bytes.length || offset === end || boundaryTrims >= 3) throw error; end--; boundaryTrims++; continue; }
        const result = { kind: 'read', path: request.path, digest: hash(bytes), encoding, text: value, totalBytes: bytes.length, offset, nextOffset: end < bytes.length ? end : null };
        if (end === offset && end < bytes.length) refuse('utf8_boundary');
        if (Buffer.byteLength(JSON.stringify(result)) <= resultLimit) return result;
        end = offset + Math.floor((end - offset) / 2);
        boundaryTrims = 0;
      }
    }
    case 'list': {
      const path = await existing(request.path ?? '.'), limit = integer(request.limit, 200, 200, 1);
      const entries = [];
      const directory = await opendir(path);
      for await (const entry of directory) { entries.push(entry); if (entries.length > limit) break; }
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const result = { kind: 'list', path: request.path ?? '.', entries: [], truncated: entries.length > limit };
      for (const entry of entries.slice(0, limit)) {
        result.entries.push({ name: entry.name, kind: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' });
        if (Buffer.byteLength(JSON.stringify(result)) > resultLimit) { result.entries.pop(); result.truncated = true; break; }
      }
      return result;
    }
    case 'search': {
      const needle = boundedString(request.text, 1024, true), limit = integer(request.limit, 100, 100, 1);
      const start = await existing(request.path ?? '.'), pending = [start], matches = [];
      let files = 0, totalBytes = 0, visited = 0, truncated = false;
      while (pending.length && matches.length < limit) {
        if (++visited > 2000) { truncated = true; break; }
        const path = pending.pop(), metadata = await lstat(path);
        if (metadata.isSymbolicLink()) continue;
        if (metadata.isDirectory()) {
          const directory = await opendir(path);
          for await (const entry of directory) if (entry.name !== '.git' && !entry.isSymbolicLink()) {
            if (pending.length >= 2000) { truncated = true; break; }
            pending.push(join(path, entry.name));
          }
        } else if (metadata.isFile()) {
          if (++files > 1000 || totalBytes + metadata.size > fileLimit) { truncated = true; break; }
          const { bytes } = await regular(relative(root, path)); totalBytes += bytes.length;
          let content; try { content = text(bytes); } catch (error) { if (error.code === 'binary_file') continue; throw error; }
          const lines = content.split('\n');
          for (let i = 0; i < lines.length && matches.length < limit; i++) if (lines[i].includes(needle)) {
            matches.push({ path: relative(root, path), line: i + 1, text: lines[i].slice(0, 256) });
            if (Buffer.byteLength(JSON.stringify(matches)) > 28000) { matches.pop(); truncated = true; break; }
          }
          if (truncated) break;
        }
      }
      return { kind: 'search', matches, filesRead: files, bytesRead: totalBytes, truncated: truncated || pending.length > 0 || matches.length === limit };
    }
    case 'write': return replaceFile(request, () => Buffer.from(boundedString(request.text, 256 * 1024)));
    case 'patch': return replaceFile(request, previous => {
      if (previous === null) refuse('file_changed');
      const before = text(previous), old = boundedString(request.oldText, 256 * 1024, true), replacement = boundedString(request.newText, 256 * 1024);
      const first = before.indexOf(old);
      if (first < 0 || before.indexOf(old, first + 1) >= 0) refuse('patch_not_unique');
      return Buffer.from(before.slice(0, first) + replacement + before.slice(first + old.length));
    });
    case 'command': return command(request);
    default: refuse('invalid_input');
  }
}
async function readInput(path) {
  const input = await open(path, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
  let request;
  try {
    const metadata = await input.stat();
    if (!metadata.isFile() || metadata.uid !== 0 || (metadata.mode & 0o222) || metadata.size > 600000) refuse('invalid_input_file');
    // One bounded read also holds when an incorrectly prepared file grows after
    // stat. The manager mounts this fixed file read-only before the first start.
    const bytes = Buffer.alloc(600001);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await input.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > 600000) refuse('input_limit');
    request = JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } finally { await input.close(); }
  return request;
}
try {
  if (process.getuid?.() !== 65534 || process.env.CREW_JOB_TOOL_RUNNER !== '1' || await realpath(root) !== root) refuse('container_required');
  let result;
  if (qualification) {
    const { checkedQualificationWorkerInput, qualificationWorkerResult } = await import('/opt/crew-checkout/src/service/job-qualification-worker-contract.ts');
    const checked = checkedQualificationWorkerInput.parse({ input: await readInput('/run/crew-qualification/input.json'),
      permit: await readInput('/run/crew-qualification/start.json') });
    const check = checked.input.request.check;
    const executed = await command({ command: check.command, cwd: check.cwd, timeoutMs: check.timeoutMs, purpose: 'test' });
    result = qualificationWorkerResult(checked, executed);
  } else result = await run(await readInput('/run/crew-input.json'));
  const encoded = JSON.stringify(result);
  if (Buffer.byteLength(encoded) > resultLimit) refuse('result_limit');
  process.stdout.write(encoded + '\n');
} catch (error) {
  // Paths, command text, and raw OS errors may contain repository-controlled data.
  const code = error instanceof Refused ? error.code : ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP'].includes(error?.code) ? error.code.toLowerCase() : 'tool_failed';
  process.stdout.write(JSON.stringify({ kind: 'failed', code }) + '\n');
  process.exitCode = 1;
}
