import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
assert.equal(readFileSync('/sys/fs/cgroup/memory.max','utf8').trim(),'134217728');
assert.equal(readFileSync('/sys/fs/cgroup/memory.swap.max','utf8').trim(),'0');
console.log('Confirmed 128MiB memory cgroup and no swap; touching at most 512MiB.');
const held=[];
for(let i=0;i<64;i++) held.push(Buffer.alloc(8*1024*1024,0xa5));
console.error('FAIL: bounded 512MiB allocation survived a 128MiB cgroup.');
process.exitCode=44;
