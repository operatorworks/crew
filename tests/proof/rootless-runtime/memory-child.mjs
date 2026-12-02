import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
// An unprivileged process can increase its own score. Prefer killing this
// bounded allocation instead of the low-memory parent that records evidence.
writeFileSync('/proc/self/oom_score_adj','1000');
assert.equal(readFileSync('/proc/self/oom_score_adj','utf8').trim(),'1000');
const held=[];
for(let i=0;i<64;i++) held.push(Buffer.alloc(8*1024*1024,0xa5));
process.exitCode=44;
