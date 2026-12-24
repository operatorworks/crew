// This commissioning case owns its database, paired gateway, dispatcher,
// proxy, worker journal and every process it restarts.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {access,mkdir,mkdtemp,open,readFile,writeFile} from 'node:fs/promises';
import {createServer,request} from 'node:https';
import {join} from 'node:path';
import {connect} from 'node:net';
import {createInterface} from 'node:readline/promises';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import sharp from 'sharp';
import {MemberStore} from '../../src/service/store.ts';
import {DeviceAuth} from '../../src/service/device-auth.ts';
import {createDeviceGateway} from '../../src/service/device-api.ts';
import {recordExecution} from './receipt.mjs';

assert(process.env.OP_SPARK_E2E==='1');
assert.deepEqual(process.argv.slice(2),['--model','z-image-turbo','--recovery']);
const env=process.env,root=fileURLToPath(new URL('../../',import.meta.url));
for(const key of ['DATABASE_URL','OP_SPARK_EVIDENCE','OP_SPARK_GPU_LOCK','OP_SPARK_REQUIRED_MEMORY_BYTES',
  'OP_MODEL_ROOT','OP_SPARK_RUNTIME','OP_SPARK_CA','OP_SPARK_CLIENT_CERT','OP_SPARK_CLIENT_KEY','OP_SPARK_SERVER_CERT',
  'OP_SPARK_SERVER_KEY','OP_SPARK_PEER_SHA256','OP_SPARK_PRIOR_RECEIPT'])assert(env[key],key+' required');
assert(Number(env.OP_SPARK_REQUIRED_MEMORY_BYTES)>0);
await access(env.OP_SPARK_GPU_LOCK);
const sha=b=>createHash('sha256').update(b).digest('hex');
const prior=JSON.parse(await readFile(env.OP_SPARK_PRIOR_RECEIPT,'utf8'));
const manifest=await readFile(join(root,'spark/worker/z-image-turbo.json'));
assert(prior.model==='z-image-turbo' && prior.caseId==='red-cup' && prior.verdict==='red-cup-confirmed' &&
  prior.settings.size===512 && prior.settings.steps===8 && prior.manifest===sha(manifest) &&
  prior.runtime===sha(await readFile(join(root,'spark/runtime/comfy.lock'))) &&
  JSON.parse(manifest).every(c=>prior.components.includes(c.sha256)),'qualified Turbo commissioning receipt required');
process.umask(0o077);
const directory=await mkdtemp(join(env.OP_SPARK_EVIDENCE,'recovery-'));
const state=join(directory,'state');await mkdir(state);
const admin=new pg.Pool({connectionString:env.DATABASE_URL,max:1});
const name='spark_qualification_'+randomUUID().replaceAll('-','');
const url=new URL(env.DATABASE_URL);url.pathname='/'+name;
const children=new Set();
const logs=await open(join(directory,'services.log'),'w',0o600);
let pool,gateway,tls,dbCreated=false;
function child(cmd,args,options={}){
  const sub=spawn(cmd,args,{cwd:root,env:{...env,DATABASE_URL:url.href,OP_SPARK_STATE:state,...options},
    stdio:['ignore',logs.fd,logs.fd,'ipc']});
  children.add(sub);
  return sub;
}
async function stop(sub){
  if(sub.exitCode===null && sub.signalCode===null){
    const ended=once(sub,'exit');sub.kill('SIGTERM');await ended;
  }
  children.delete(sub);
}
async function poll(f,ms=600000){
  const end=Date.now()+ms;
  while(Date.now()<end){const value=await f();if(value)return value;await delay(200);}
  throw Error('qualification deadline');
}
async function started(sub){
  const [message]=await Promise.race([once(sub,'message',{signal:AbortSignal.timeout(60000)}),
    once(sub,'exit').then(()=>{throw Error('owned process exited before readiness');})]);
  return message;
}
function worker(){return child('/usr/bin/python3',['-BS','spark/worker/supervisor.py']);}
async function socketReady(sub){
  await poll(async()=>{
    assert(sub.exitCode===null && sub.signalCode===null,'worker exited');
    const socket=connect({path:join(state,'worker.sock')});
    try{await once(socket,'connect');return true;}catch{return false;}finally{socket.destroy();}
  },90000);
}
async function call(origin,path,token,body){
  return fetch(origin+path,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined});
}
async function pair(store,origin){
  const owner=randomUUID(),auth=new DeviceAuth(store);
  const {invitation}=await store.transaction(db=>auth.invitation(db,owner));
  const deviceId=randomUUID(),token='crewd.'+deviceId+'.'+randomBytes(32).toString('base64url');
  const result=await call(origin,'/v1/devices/pair',null,{deviceId,invitation,bearerDigest:sha(token),platform:'ios',name:'Recovery qualification'});
  assert.equal(result.status,201);
  return token;
}
const path='/v1/image-generations';
const body=()=>({id:randomUUID(),model:'z-image-turbo',operation:'generate',prompt:'A single red cup on a plain white table.',seed:42,size:512,steps:8});
try{
  await admin.query('CREATE DATABASE '+name);dbCreated=true;
  pool=new pg.Pool({connectionString:url.href});
  const store=new MemberStore(pool);await store.migrate();
  await pool.query("INSERT INTO birbcrew_ts.spark_profiles VALUES('z-image-turbo',ARRAY[512],8,8,now()+interval '1 hour')");
  gateway=createDeviceGateway(store);
  const cert=await readFile(env.OP_SPARK_SERVER_CERT),key=await readFile(env.OP_SPARK_SERVER_KEY);
  tls=createServer({cert,key},(q,s)=>gateway.emit('request',q,s));
  tls.listen(0,'127.0.0.1');await once(tls,'listening');
  const origin='https://127.0.0.1:'+tls.address().port;
  const tokens=[await pair(store,origin),await pair(store,origin)];
  const ops=[body(),body()];
  let supervisor=worker();await socketReady(supervisor);
  const proxy=child(process.execPath,['spark/worker/proxy.mjs'],{OP_SPARK_BIND:'127.0.0.1',OP_SPARK_PORT:'0'});
  const port=(await started(proxy)).port;
  const dispatcher=fault=>child(process.execPath,['spark/live/recovery-dispatch.mjs',fault],{OP_SPARK_ORIGIN:'https://127.0.0.1:'+port});
  let dispatch=dispatcher('lose-acceptance');const lost=started(dispatch);
  const req=request(origin+path,{method:'POST',headers:{authorization:'Bearer '+tokens[0],'content-type':'application/json'}});
  req.on('error',()=>{});req.on('response',res=>res.destroy());req.end(JSON.stringify(ops[0]));
  await poll(async()=>(await pool.query('SELECT 1 FROM birbcrew_ts.spark_operations WHERE id=$1',[ops[0].id])).rowCount);
  req.destroy();
  assert.equal((await lost).event,'worker-accepted');await stop(dispatch);
  const resubmitted=await call(origin,path,tokens[0],ops[0]);
  assert.equal(resubmitted.status,202);assert.equal((await resubmitted.json()).id,ops[0].id);
  assert.equal((await call(origin,path,tokens[1],ops[1])).status,202);
  dispatch=dispatcher('hold-result');
  const rows=(await pool.query('SELECT owner_id,id,worker_id FROM birbcrew_ts.spark_operations ORDER BY created_at')).rows;
  assert.equal(rows.length,2);assert.notEqual(rows[0].owner_id,rows[1].owner_id);
  const snapshots=()=>{
    const db=new DatabaseSync(join(state,'journal.sqlite'),{readOnly:true});
    try{return rows.map(r=>db.prepare('SELECT state,executions,measurements,length(result) AS bytes FROM ops WHERE id=?').get(r.worker_id));}
    finally{db.close();}
  };
  const completed=await poll(()=>{
    const values=snapshots();
    assert(supervisor.exitCode===null && dispatch.exitCode===null,'owned qualification process exited');
    for(const row of values)if(row)assert(['accepted','running','succeeded'].includes(row.state),'worker operation failed');
    return values.every(row=>row?.state==='succeeded' && row.bytes>0) && values;
  });
  await stop(dispatch);await stop(supervisor);
  supervisor=worker();await socketReady(supervisor);
  assert.deepEqual(snapshots(),completed);
  dispatch=dispatcher('drain');
  const metrics=completed.map(r=>{assert.equal(r.executions,1);return JSON.parse(r.measurements);});
  assert(metrics[0].finishedMonotonic<=metrics[1].startedMonotonic,'GPU executions overlapped');
  assert(metrics.every(m=>m.after.MemAvailable>=Number(env.OP_SPARK_REQUIRED_MEMORY_BYTES)),'headroom did not recover');
  for(const [i,op] of ops.entries()){
    const route=path+'/'+op.id;
    const status=await poll(async()=>{
      const s=await (await call(origin,route,tokens[i])).json();
      assert(['queued','running','succeeded'].includes(s.status));
      return s.status==='succeeded' && s;
    });
    assert.equal((await call(origin,route,tokens[1-i])).status,404);
    const download=async()=>{
      const r=await call(origin,route+'/content',tokens[i]);assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'image/png');
      const n=Number(r.headers.get('content-length'));assert(n>0 && n<=8*1024**2);
      const png=Buffer.from(await r.arrayBuffer());assert.equal(png.length,n);assert.equal(sha(png),status.digest);return png;
    };
    const png=await download();assert.deepEqual(await download(),png);
    const image=sharp(png,{limitInputPixels:512*512});const meta=await image.metadata();
    assert(meta.width===512 && meta.height===512 && (await image.stats()).channels.some(c=>c.stdev>0));
    const ownerDir=join(directory,'owner-'+(i+1));await mkdir(ownerDir);
    const file=join(ownerDir,'red-cup.png');await writeFile(file,png);
    const reader=createInterface({input:process.stdin,output:process.stdout});
    try{assert.equal(await reader.question('Inspect '+file+' and type red-cup-confirmed: ',{signal:AbortSignal.timeout(120000)}),'red-cup-confirmed');}finally{reader.close();}
    await recordExecution({directory:ownerDir,model:op.model,id:op.id,output:sha(png),caseId:'red-cup',verdict:'red-cup-confirmed',
      databaseUrl:url.href,stateDirectory:state});
  }
  await poll(()=>snapshots().every(r=>r.state==='acknowledged' && r.executions===1));
  await writeFile(join(directory,'recovery.json'),JSON.stringify({rows,metrics,verdict:'passed'}));
}finally{
  for(const sub of [...children].reverse())await stop(sub);
  if(tls){tls.closeAllConnections();await new Promise(resolve=>tls.close(resolve));}
  if(gateway)await gateway.stopped();
  await pool?.end();
  if(dbCreated)await admin.query('DROP DATABASE '+name);
  await admin.end();await logs.close();
}
