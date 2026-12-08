/** Trusted coordinator inside one owned guest. It never receives a Go key. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {readFileSync,writeFileSync,chmodSync,chownSync,statSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
assert.equal(process.getuid(),0);
const base='/opt/crew-owned-proof',deployment=JSON.parse(readFileSync('/var/lib/crew/deployment.json','utf8'));
const runtime=deployment.runtime,record=base+'/live-go-runtime.json';
const run=(program,args,timeout=120000)=>execFileSync(program,args,{env:{PATH:'/usr/sbin:/usr/bin:/sbin:/bin'},encoding:'utf8',timeout,maxBuffer:1024*1024});
const execution=(program,args)=>run('/usr/sbin/runuser',['--user','crew-execution','--','/usr/bin/env','-i',
 'PATH=/usr/sbin:/usr/bin:/sbin:/bin','HOME=/var/lib/crew/execution','XDG_RUNTIME_DIR=/run/user/2001',
 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2001/bus','DOCKER_HOST=unix:///run/user/2001/docker.sock',program,...args]);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const source='export const sum = (a, b) => a - b;\n';
const test="import assert from 'node:assert/strict';\nimport {sum} from './sum.mjs';\nassert.equal(sum(2,3),5);\nassert.equal(sum(-2,1),-1);\n";

function invoke(configuration,request){
 const id=randomUUID(),input=base+'/live-go-input-'+id+'.json';
 writeFileSync(input,JSON.stringify(request),{flag:'wx',mode:0o444});chmodSync(input,0o444);
 // The execution account is root inside its rootless namespace. This matches
 // the production daemon's input ownership; guest host-root is unmapped there.
 chownSync(input,2001,2001);
 const root=configuration.root;
 let container;
 try{
  container=execution(runtime+'/docker',['create','--name','crew-live-go-'+id,'--pull=never','--network=none',
   '--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--user=65534:65534',
   '--memory=2g','--memory-swap=2g','--cpus=1','--pids-limit=256','--tmpfs=/tmp:rw,nosuid,nodev,size=64m','--workdir=/workspace',
   '--env=CREW_JOB_TOOL_RUNNER=1','--env=HOME=/home/job','--env=XDG_CACHE_HOME=/cache','--env=NODE_OPTIONS=','--env=NODE_PATH=',
   '--mount=type=bind,source='+root+'/workspace,target=/workspace','--mount=type=bind,source='+root+'/home,target=/home/job',
   '--mount=type=bind,source='+root+'/cache,target=/cache','--mount=type=bind,source='+input+',target=/run/crew-input.json,readonly',configuration.imageId]).trim();
  assert.match(container,/^[a-f0-9]{64}$/);
  let stdout;
  try{stdout=execution(runtime+'/docker',['start','--attach',container]);}
  catch(error){assert.equal(error.status,1);stdout=error.stdout;}
  const inspect=JSON.parse(execution(runtime+'/docker',['inspect',container]))[0];
  assert.equal(inspect.State.Running,false);assert.equal(inspect.State.Pid,0);
  assert.equal(inspect.HostConfig.Memory,2*1024**3);assert.equal(inspect.HostConfig.PidsLimit,256);
  assert.equal(inspect.HostConfig.NanoCpus,1e9);assert.equal(inspect.HostConfig.ReadonlyRootfs,true);
  assert.equal(inspect.HostConfig.NetworkMode,'none');assert.equal(inspect.Config.User,'65534:65534');
  assert.deepEqual(inspect.HostConfig.CapDrop,['ALL']);assert.ok(inspect.HostConfig.SecurityOpt.includes('no-new-privileges'));
  assert.deepEqual(inspect.Config.Entrypoint,['/usr/local/bin/crew-tool-launch','/usr/local/bin/node','--disable-sigusr1','/opt/crew-tool.mjs']);
  assert.ok(Buffer.byteLength(stdout)<=32769);
  return {output:JSON.parse(stdout),exitCode:inspect.State.ExitCode};
 }finally{
  if(container)execution(runtime+'/docker',['rm','--force',container]);
  unlinkSync(input);
 }
}

let stage='accounts';
try{
 if(process.argv[2]==='prepare'){
  run('/usr/bin/python3',[deployment.release+'/deploy/vm/accounts.py','--root','/','--apply']);
  try{run('/usr/bin/mountpoint',['-q','/sys/kernel/security']);}catch{run('/usr/bin/mount',['-t','securityfs','securityfs','/sys/kernel/security']);}
  stage='storage';run('/usr/bin/python3',[base+'/storage.py']);
  stage='rootless';
  run('/usr/bin/python3',[deployment.release+'/deploy/vm/rootless.py','--subuid-start','1048576','--subgid-start','1048576','--apply']);
  const imageId=readFileSync(base+'/live-go-image','utf8').trim();assert.match(imageId,/^sha256:[a-f0-9]{64}$/);
  stage='image';execution(runtime+'/docker',['load','--input',base+'/tools.tar']);
  assert.equal(execution(runtime+'/docker',['image','inspect',imageId,'--format','{{.Id}}']).trim(),imageId);
  unlinkSync(base+'/tools.tar');
  const mapped=kind=>{
   const rows=execution(runtime+'/dockerd-rootless-setuptool.sh',['--','nsenter','/bin/cat','/proc/self/'+kind+'_map']).trim().split('\n').map(line=>line.trim().split(/\s+/).map(Number));
   const row=rows.find(([start,,count])=>start<=65534&&65534<start+count);assert.ok(row);return row[1]+65534-row[0];
  };
  stage='quota';const jobId=randomUUID(),pool='/var/lib/crew/workspaces';
  run(runtime+'/job-workspace',['prepare',pool,String(statSync(pool).dev),jobId,'1000000',String(32*1024**2),'10000','2001','2001',String(mapped('uid')),String(mapped('gid'))]);
  const configuration={root:join(pool,jobId),imageId,testDigest:digest(test)};
  writeFileSync(record,JSON.stringify(configuration),{flag:'wx',mode:0o600});
  stage='seed';for(const [path,text] of [['sum.mjs',source],['sum.test.mjs',test]]){
   const result=invoke(configuration,{kind:'write',path,text,expectedDigest:null});assert.equal(result.exitCode,0);
  }
  stage='baseline';const initial=invoke(configuration,{kind:'command',purpose:'test',command:'git init -q && git -c user.name=Fixture -c user.email=fixture@crew.invalid add sum.mjs sum.test.mjs && git -c user.name=Fixture -c user.email=fixture@crew.invalid commit -qm baseline'});
  assert.equal(initial.exitCode,0);assert.equal(initial.output.exitCode,0);
  const broken=invoke(configuration,{kind:'command',purpose:'test',command:'node --test sum.test.mjs'});
  assert.equal(broken.output.exitCode,1,'The baseline must actually fail');
  console.log(JSON.stringify({rootlessDocker:true,productionToolImage:true,actualQuotaWorkspace:true,actualContainerLimits:true,failingBaseline:true}));
 }else if(process.argv[2]==='invoke'){
  stage='invoke';
  const request=JSON.parse(readFileSync(0,'utf8'));
  const configuration=JSON.parse(readFileSync(record,'utf8'));
  console.log(JSON.stringify(invoke(configuration,request)));
 }else if(process.argv[2]==='verify'){
  stage='verify';
  const configuration=JSON.parse(readFileSync(record,'utf8'));
  assert.equal(digest(readFileSync(configuration.root+'/workspace/sum.test.mjs')),configuration.testDigest);
  assert.equal(readFileSync(configuration.root+'/workspace/sum.mjs','utf8'),source.replace('a - b','a + b'));
  const checked=invoke(configuration,{kind:'command',purpose:'test',command:'node --test sum.test.mjs'});assert.equal(checked.output.exitCode,0);
  const diff=invoke(configuration,{kind:'command',purpose:'test',command:'git diff -- sum.mjs'});assert.ok(diff.output.stdout.text.includes('+'));
  assert.equal(execution(runtime+'/docker',['ps','-aq']).trim(),'');
  console.log(JSON.stringify({testPassed:true,testUnchanged:true,sourceChanged:true,allContainersRemoved:true}));
 }else throw new Error('unknown_mode');
}catch{
 // No raw child output, provider body or exception is retained or emitted.
 process.stdout.write(JSON.stringify({outcome:'failed',reason:'runtime_verification_failed',stage})+'\n');process.exitCode=1;
}
