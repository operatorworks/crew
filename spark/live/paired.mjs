if (process.env.OP_SPARK_E2E !== '1') {
  process.stderr.write('Spark live qualification requires OP_SPARK_E2E=1\n');
  process.exit(2);
}

import assert from 'node:assert/strict';
import {randomUUID, createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const {imageModel,imageStatus}=await import('@birbcrew/client/contract');
const {default:sharp}=await import('sharp');
const [flag,profile]=process.argv.slice(2);
assert(flag==='--profile' && /^image-[0-9a-f]{64}$/.test(profile),'select a discovered image profile');
const base=new URL(process.env.OP_SPARK_PAIRED_ORIGIN);
assert(base.protocol==='https:' && base.origin===process.env.OP_SPARK_PAIRED_ORIGIN);
const token=(await readFile(process.env.OP_SPARK_DEVICE_TOKEN_FILE,'utf8')).trim();
assert(/^crewd\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(token));
async function call(path,body,status=200) {
  const res=await fetch(new URL(path,base),{method:body?'POST':'GET',redirect:'error',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:body&&JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  assert.equal(res.status,status);
  return res;
}
const catalog=await (await call('/v1/image-models')).json();
const model=imageModel.parse(catalog.models.find(m=>m.profile===profile));
assert.equal(model.state,'ready');
const member=await (await call('/v1/members',{engine:'image',requestId:randomUUID(),displayName:'Qualification',profile},201)).json();
const history='/v1/members/'+member.memberId+'/images';
const body={id:randomUUID(),operation:'generate',settings:{},inputIds:[],prompt:'A red cup on a white table.'};
await call(history,body,202);
const replay=imageStatus.parse(await (await call(history,body,202)).json());
assert.equal(replay.id,body.id);
const until=Date.now()+12*60000;
let status=replay;
while(['waiting','running'].includes(status.status) && Date.now()<until){
  await delay(1000);
  status=imageStatus.parse(await (await call(history+'/'+body.id)).json());
}
assert.equal(status.status,'succeeded');
assert.equal(status.memberId,member.memberId);
const content=Buffer.from(await (await call(history+'/'+body.id+'/content')).arrayBuffer());
assert.equal(createHash('sha256').update(content).digest('hex'),status.digest);
const pixels=await sharp(content).metadata();
assert.equal(pixels.width,status.settings.width);
assert.equal(pixels.height,status.settings.height);
const directory=join(process.env.OP_SPARK_EVIDENCE,randomUUID());
await mkdir(directory,{mode:0o700,recursive:true});
await writeFile(join(directory,'picture.png'),content,{mode:0o600});
await writeFile(join(directory,'receipt.json'),JSON.stringify({digest:status.digest,settings:status.settings}),{mode:0o600});
