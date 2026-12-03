import {spawn} from 'node:child_process';
import {writeFileSync,readFileSync} from 'node:fs';
const marker=process.argv[2];
if(!marker||!/^[a-zA-Z0-9_-]+$/.test(marker))throw new Error('invalid synthetic marker');
process.on('SIGTERM',()=>{
 writeFileSync('/workspace/term-seen','parent ignored SIGTERM');
 const pid=Number(readFileSync('/workspace/grandchild-pid','utf8'));
 if(!Number.isSafeInteger(pid)||pid<=1)throw new Error('invalid fixture descendant');
 process.kill(pid,'SIGTERM');
});
const grandchild=`const fs=require('node:fs');process.on('SIGTERM',()=>fs.writeFileSync('/workspace/grandchild-term-seen','grandchild ignored SIGTERM'));fs.writeFileSync('/workspace/grandchild-pid',String(process.pid));let count=0;setInterval(()=>{fs.writeFileSync('/workspace/heartbeat.pending',String(++count));fs.renameSync('/workspace/heartbeat.pending','/workspace/heartbeat');},50);`;
const middle=`const{spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(grandchild)},${JSON.stringify(marker)}],{detached:true,stdio:'ignore'}).unref();`;
const child=spawn(process.execPath,['-e',middle,marker],{stdio:'ignore'});
child.once('error',()=>process.exit(41));
setInterval(()=>{},1000);
