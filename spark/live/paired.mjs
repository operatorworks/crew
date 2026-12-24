if (process.env.OP_SPARK_E2E !== '1') {
  process.stderr.write('Spark live qualification requires OP_SPARK_E2E=1\n');
  process.exit(2);
}
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createInterface} from 'node:readline/promises';
const {recordExecution,validateTranscript,checkImageSettings}=await import('./receipt.mjs');
const {default:sharp}=await import('sharp');
const {imageStatus}=await import('@birbcrew/client/contract');

const [flag,model,...extra]=process.argv.slice(2);
assert(flag==='--model' && extra.length===0 && ['z-image-turbo','qwen-image-21','flux1-dev','klein-4b','qwen4-code'].includes(model),'select a registered model');
const {OP_SPARK_PAIRED_ORIGIN:origin,OP_SPARK_DEVICE_TOKEN_FILE:credential,OP_SPARK_EVIDENCE:directory}=process.env;
assert(origin && credential && directory,'paired endpoint, device token file and private evidence directory required');
const base=new URL(origin);
assert(base.protocol==='https:' && base.origin===origin,'canonical TLS origin required');
const token=(await readFile(credential,'utf8')).trim();
assert(/^crewd\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(token),'paired device token required');
const id=randomUUID(),evidence=join(directory,id);
await mkdir(evidence,{recursive:true,mode:0o700});
async function call(path,body,expected=200){
  const res=await fetch(base.origin+path,{method:body?'POST':'GET',redirect:'error',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
  assert.equal(res.status,expected,'paired request failed');
  return res;
}
async function save(name,value){
  await writeFile(join(evidence,name),value,{mode:0o600});
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

async function code(){
  const chats='/v1/code-conversations';
  const created=await (await call(chats,{id,profile:'spark-qwen4-code'},201)).json();
  assert.equal(created.id,id);
  const url=chats+'/'+id, name='add_'+id.replaceAll('-','').slice(0,12);
  const texts=['Write a Python function called '+name+' that adds its two arguments. Return only the function.',
    'Keep the function name and its two arguments. Change it to return the first minus the second. Return only the function.'];
  const completed=[];
  for(const [i,text] of texts.entries()){
    const body={id:randomUUID(),version:i,text};
    const accepted=await (await call(url+'/turns',body,202)).json();
    assert.equal(accepted.id,body.id);
    const deadline=Date.now()+600000;
    let turn;
    do{
      turn=await (await call(url+'/turns/'+body.id)).json();
      if(!['queued','running'].includes(turn.status))break;
      await delay(700);
    }while(Date.now()<deadline);
    assert.equal(turn.status,'succeeded');
    completed.push({id:body.id,user:text,assistant:turn.assistant,version:i+1,status:'succeeded'});
  }
  const transcript=await (await call(url)).json();
  validateTranscript(transcript.turns,completed,name);
  for(const [i,turn] of transcript.turns.entries()){
    await recordExecution({directory:evidence,model,id:turn.id,output:sha(turn.assistant),caseId:i?'code-subtract':'code-add',verdict:'ast-confirmed'});
  }
  await save('transcript.json',JSON.stringify(transcript));
}

async function imageCase(caseId,prompt,sources,verdict){
  const requestId=randomUUID(),path='/v1/image-generations';
  const inputIds=sources.map(source=>source.id);
  const body={id:requestId,model,operation:inputIds.length?'edit':'generate',prompt,size:512,seed:42,inputIds};
  const receipt=await (await call(path,body,202)).json();
  const expected={size:body.size,seed:body.seed,steps:receipt.steps};
  checkImageSettings(receipt,body,expected.steps);
  const repeated=await (await call(path,body,202)).json();
  checkImageSettings(repeated,body,expected.steps);
  const deadline=Date.now()+600000;
  let status;
  do{
    status=imageStatus.parse(await (await call(path+'/'+requestId)).json());
    if(!['queued','running'].includes(status.status))break;
    await delay(750);
  }while(Date.now()<deadline);
  checkImageSettings(status,body,expected.steps);
  assert.equal(status.status,'succeeded');
  async function download(){
    const res=await call(path+'/'+requestId+'/content');
    assert.equal(res.headers.get('content-type'),'image/png');
    const chunks=[];let bytes=0;
    for await(const chunk of res.body){bytes+=chunk.length;assert(bytes<=8*1024**2);chunks.push(chunk);}
    assert.equal(bytes,status.bytes);
    return Buffer.concat(chunks);
  }
  const png=await download(),digest=sha(png);
  assert.equal(digest,status.digest);
  assert.equal(sha(await download()),digest);
  const decoder=sharp(png,{limitInputPixels:512*512});
  const meta=await decoder.metadata();
  assert(meta.format==='png' && meta.width===512 && meta.height===512);
  assert((await decoder.stats()).channels.some(c=>c.stdev>0));
  const filename=caseId+'.png';
  await save(filename,png);
  process.stdout.write('Inspect '+join(evidence,filename)+' against '+prompt+'\n');
  const reader=createInterface({input:process.stdin,output:process.stdout});
  try{assert.equal(await reader.question('Enter '+verdict+' to accept: ',{signal:AbortSignal.timeout(120000)}),verdict);}
  finally{reader.close();}
  await recordExecution({directory:evidence,model,id:requestId,output:digest,caseId,verdict,expected,inputs:sources.map(source=>source.digest)});
  await save(caseId+'.json',JSON.stringify({status,inputIds,caseId,digest,verdict}));
  return png;
}

async function upload(png){
  const res=await fetch(base.origin+'/v1/image-inputs',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{authorization:'Bearer '+token,'content-type':'image/png','idempotency-key':randomUUID()},body:png});
  assert.equal(res.status,201);
  return res.json();
}

if(model==='qwen4-code')await code();
else{
  const catalog=await (await call('/v1/image-models')).json();
  assert(catalog.models.find(m=>m.model===model)?.ready,'model unavailable');
  const cup=await imageCase('red-cup','A single red cup on a plain white table.',[],'red-cup-confirmed');
  if(model==='qwen-image-21' || model==='klein-4b'){
    const total=model==='qwen-image-21'?10:4;
    const sources=[await upload(cup)];
    await imageCase('single-edit','Keep the shape of Image 1 and change the red cup to blue.',[sources[0]],'blue-cup-confirmed');
    const colors=['#1673cd','#771469','#01734c','#f87b00','#aaaa00','#3814bc','#ee90aa','#214584','#16d654'];
    for(let i=1;i<total;i++){
      const data=Buffer.from('<svg width="256" height="256"><rect width="256" height="256" fill="white"/><circle cx="128" cy="128" r="'+(80+i*3)+'" fill="'+colors[i-1]+'"/></svg>');
      sources.push(await upload(await sharp(data).png().toBuffer()));
    }
    const prompt='Use the shape from Image 1 and the color from Image 2.';
    await imageCase('ordered-edit',prompt,[sources[0],sources[1]],'blue-cup-confirmed');
    await imageCase('swapped-edit',prompt,[sources[1],sources[0]],'red-circle-confirmed');
    await imageCase('maximum-edit','Use the cup from Image 1 and only the color from Image '+total+'.',sources,'last-reference-confirmed');
    await save('sources.json',JSON.stringify(sources));
  }
}
