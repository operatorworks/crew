import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
assert.equal(readFileSync('/sys/fs/cgroup/memory.max','utf8').trim(),'134217728');
assert.equal(readFileSync('/sys/fs/cgroup/memory.swap.max','utf8').trim(),'0');
assert.equal(readFileSync('/sys/fs/cgroup/memory.oom.group','utf8').trim(),'0');
const events=()=>Object.fromEntries(readFileSync('/sys/fs/cgroup/memory.events','utf8').trim().split('\n').map(line=>{const [name,count]=line.split(' ');return[name,Number(count)];}));
const before=events();
console.log('Confirmed 128MiB memory cgroup and no swap; touching at most 512MiB in a child.');
// Keep a small witness alive so the cgroup's own counters remain readable after
// the allocation is killed. Docker's asynchronous OOMKilled flag is not a kernel
// counter and was false immediately after a confirmed systemd OOM event.
const child=spawn(process.execPath,[fileURLToPath(new URL('./memory-child.mjs',import.meta.url))],{stdio:'inherit'});
const result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
const after=events();
assert.equal(result.code,null);assert.equal(result.signal,'SIGKILL');
assert.ok(Number.isSafeInteger(before.oom_kill)&&Number.isSafeInteger(after.oom_kill)&&after.oom_kill>before.oom_kill);
assert.ok(Number.isSafeInteger(before.oom)&&Number.isSafeInteger(after.oom)&&after.oom>before.oom);
console.log(JSON.stringify({memoryLimitBytes:134217728,swapLimitBytes:0,before,after,childSignal:result.signal,kernelOomKillConfirmed:true}));
