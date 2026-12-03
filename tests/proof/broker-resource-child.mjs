import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
writeSync(2, "broker-resource-imported\n");
assert.equal(process.pid, 1); assert.equal(process.getuid(), 1000);
let text = '';
for await (const bytes of process.stdin) { text += bytes.toString(); assert.ok(Buffer.byteLength(text) < 1024); }
const plan = z.strictObject({ mode: z.enum(['pids', 'cpu', 'memory']) }).parse(JSON.parse(text));
writeSync(2, `broker-resource-mode:${plan.mode}\n`);
const outputPath = '/var/lib/crew-broker-scope-proof/output/resource.json';
if (plan.mode === 'pids') {
  const probe = spawn('/opt/crew-broker-scope/bin/broker-resource-probe', [], { env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  await new Promise((resolve, reject) => {
    probe.once('error', reject); probe.once('exit', (code, signal) => reject(new Error(`Resource fixture exited ${code}/${signal}`)));
    probe.stdout.on('data', bytes => { output += bytes.toString(); assert.ok(output.length < 1024); if (output.includes('\n')) resolve(); });
  });
  const result = z.strictObject({ started: z.int().positive(), limited: z.literal(true) }).parse(JSON.parse(output.trim()));
  writeSync(2, "broker-resource-pids-kernel-refused\n");
  // Reporting at the process limit must not create a libuv worker thread.
  writeFileSync(outputPath, JSON.stringify({ mode: plan.mode, ...result }));
} else if (plan.mode === 'cpu') {
  const workers = Array.from({ length: 3 }, () => new Worker("const {parentPort}=require('node:worker_threads');parentPort.postMessage('ready');const end=Date.now()+8000;while(Date.now()<end){}", { eval: true }));
  await Promise.all(workers.map(worker => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); })));
  await writeFile(outputPath, JSON.stringify({ mode: plan.mode }));
} else {
  await writeFile(outputPath, JSON.stringify({ mode: plan.mode }));
  const buffers = [];
  for (let i = 0; i < 48; i++) { buffers.push(Buffer.alloc(32 * 1024 ** 2, 7)); await new Promise(resolve => setImmediate(resolve)); }
  assert.fail('The kernel memory limit must terminate this owned scope');
}
setInterval(() => {}, 1000);
