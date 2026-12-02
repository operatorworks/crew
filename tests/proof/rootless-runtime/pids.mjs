import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
assert.equal(readFileSync('/sys/fs/cgroup/pids.max','utf8').trim(),'32');
function blocked(){const match=/^max (\d+)$/m.exec(readFileSync('/sys/fs/cgroup/pids.events','utf8'));assert.ok(match);return BigInt(match[1]);}
const before=blocked();
const children=[];
let rejected=false;
try{
 for(let i=0;i<96;i++){
  const child=spawn('sleep',['30'],{stdio:'ignore'});
  try{await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});children.push(child);}
  catch(error){assert.equal(error.code,'EAGAIN');rejected=true;break;}
 }
 assert.ok(rejected,'96 bounded children started despite pids.max=32');
 const after=blocked();
 assert.ok(after>before,'EAGAIN did not increment the cgroup PID max counter');
 console.log(JSON.stringify({spawned:children.length,rejected:'EAGAIN',cgroupMaxDelta:String(after-before)}));
}finally{
 await Promise.all(children.map(child=>new Promise(resolve=>{
  if(child.exitCode!==null||child.signalCode!==null)return resolve();
  child.once('exit',resolve);child.kill('SIGKILL');
 })));
}
