import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
function counters(){return Object.fromEntries(readFileSync('/sys/fs/cgroup/cpu.stat','utf8').trim().split('\n').map(line=>{const[k,v]=line.split(' ');return[k,BigInt(v)];}));}
const [quota,period]=readFileSync('/sys/fs/cgroup/cpu.max','utf8').trim().split(' ').map(Number);
assert.ok(Number.isFinite(quota)&&quota>0&&period>0&&quota/period===0.25);
const before=counters();
const end=performance.now()+4000;
while(performance.now()<end){}
const after=counters();
assert.ok(after.nr_throttled>before.nr_throttled,'kernel reported no quota throttling');
assert.ok(after.throttled_usec>before.throttled_usec,'kernel reported no throttled time');
console.log(JSON.stringify({quota,period,nrThrottledDelta:String(after.nr_throttled-before.nr_throttled),throttledUsecDelta:String(after.throttled_usec-before.throttled_usec)}));
