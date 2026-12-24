import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import pg from 'pg';

const root=fileURLToPath(new URL('../../',import.meta.url));
const sha=value=>createHash('sha256').update(value).digest('hex');
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const revision=value=>typeof value==='string' && /^[a-f0-9]{40}$/.test(value);
const integer=(value,min,max)=>Number.isSafeInteger(value) && value>=min && value<=max;
const verdicts=new Map([
  ['red-cup','red-cup-confirmed'],['single-edit','blue-cup-confirmed'],
  ['ordered-edit','blue-cup-confirmed'],['swapped-edit','red-circle-confirmed'],
  ['maximum-edit','last-reference-confirmed'],['code-add','ast-confirmed'],['code-subtract','ast-confirmed'],
]);
const models=['z-image-turbo','qwen-image-21','flux1-dev','klein-4b','qwen4-code'];

export function checkImageSettings(result,request,steps){
  for(const key of ['id','model','size','seed'])assert.equal(result[key],request[key]);
  assert(integer(steps,1,100));
  assert.equal(result.steps,steps);
}

export function validateTranscript(turns,completed,name){
  assert.deepEqual(turns,completed,'reopened transcript differs from completed turns');
  for(const [i,turn] of turns.entries()){
    assert.equal(typeof turn.assistant,'string');
    const parser=spawnSync('python3',['-IS','-c',`
import ast,sys
source=sys.stdin.read().strip()
if source.startswith(chr(96)*3):
    lines=source.splitlines()
    assert lines[0] in (chr(96)*3,chr(96)*3+'python') and lines[-1]==chr(96)*3
    source='\\n'.join(lines[1:-1])
[fn]=ast.parse(source).body
assert isinstance(fn,ast.FunctionDef) and fn.name==sys.argv[1] and len(fn.args.args)==2
[ret]=fn.body
assert isinstance(ret,ast.Return) and isinstance(ret.value,ast.BinOp)
assert isinstance(ret.value.op,ast.Add if sys.argv[2]=='0' else ast.Sub)
assert [ret.value.left.id,ret.value.right.id]==[a.arg for a in fn.args.args]
`,name,String(i)],{input:turn.assistant,encoding:'utf8',timeout:5000});
    assert.equal(parser.status,0,'assistant AST did not match the requested function');
  }
}

// Construct a fresh record field by field. Private rows include identities,
// paths, prompts and backend handles, and must never be serialized wholesale.
export function projectReceipt(row,measurement,source,output,caseId,verdict,expected,inputs=[]){
  assert(models.includes(row.model) && measurement.model===row.model);
  assert(verdicts.has(caseId) && verdicts.get(caseId)===verdict);
  assert(revision(source.crew) && revision(source.switchboard));
  assert([source.manifest,source.runtime,source.workflow,output].every(digest));
  assert(Array.isArray(measurement.opened) && measurement.opened.length>0 && measurement.opened.length<=128 && measurement.opened.every(digest));
  assert(Array.isArray(measurement.inputs) && measurement.inputs.length<=10 && measurement.inputs.every(digest));
  assert.deepEqual(measurement.inputs,inputs,'worker inputs differ from ordered upload receipts');
  const peakAvailable=measurement.minimumAvailable,before=measurement.before.MemAvailable,after=measurement.after.MemAvailable;
  assert([before,peakAvailable,after,measurement.before.SwapFree,measurement.after.SwapFree].every(n=>integer(n,0,2**48)));
  assert(Number.isFinite(measurement.seconds) && measurement.seconds>=0 && measurement.seconds<=610);
  const settings=row.model==='qwen4-code'?{temperature:0,maxTokens:512}:{
    size:row.size,steps:row.steps,seed:Number(row.seed)
  };
  if(row.model!=='qwen4-code'){
    assert([512,1024].includes(settings.size) && integer(settings.steps,1,100) && integer(settings.seed,0,2**32-1));
    assert.deepEqual(settings,expected);
  }
  return {model:row.model,caseId,verdict,crew:source.crew,switchboard:source.switchboard,manifest:source.manifest,
    runtime:source.runtime,workflow:source.workflow,components:measurement.opened,inputs:measurement.inputs,output,
    settings,seconds:measurement.seconds,beforeBytes:before,minimumAvailableBytes:peakAvailable,afterBytes:after,
    swapBeforeBytes:measurement.before.SwapFree,swapAfterBytes:measurement.after.SwapFree};
}

export async function recordExecution({directory,model,id,output,caseId,verdict,expected,inputs,databaseUrl=process.env.DATABASE_URL,stateDirectory=process.env.OP_SPARK_STATE}){
  const state=stateDirectory;
  assert(state && databaseUrl,'private commissioning state and database required for correlation');
  const pool=new pg.Pool({connectionString:databaseUrl,max:1});
  let row;
  try{
    const result=await pool.query("SELECT worker_id,model,size,steps,seed FROM birbcrew_ts.spark_operations WHERE id=$1 AND state='succeeded' AND model=$2",[id,model]);
    assert.equal(result.rowCount,1);row=result.rows[0];
  }finally{await pool.end();}
  const journal=new DatabaseSync(join(state,'journal.sqlite'),{readOnly:true});
  let measurement;
  try{
    const entry=journal.prepare('SELECT state,measurements FROM ops WHERE id=?').get(row.worker_id);
    assert(entry && ['succeeded','acknowledged'].includes(entry.state),'missing worker completion');
    measurement=JSON.parse(entry.measurements);
  }finally{journal.close();}
  const manifest=await readFile(model==='z-image-turbo'?join(root,'spark/worker/z-image-turbo.json'):join(state,'manifests',model+'.json'));
  const components=JSON.parse(manifest).filter(c=>/\.(gguf|safetensors)$/.test(c.file));
  assert(components.length && components.every(c=>measurement.opened.includes(c.sha256)),'incomplete component-open evidence');
  const vendor=JSON.parse(await readFile(join(root,'vendor/switchboard/switchboard.json'),'utf8'));
  const comfy=!['flux1-dev','qwen4-code'].includes(model);
  const runtime=await readFile(model==='qwen4-code'?join(process.env.OP_SPARK_RUNTIME,'llama-build/bin/llama-server'):
    join(root,'spark/runtime/'+(comfy?'comfy':'diffusers')+'.lock'));
  const graph=comfy?['comfy.py','workflows.py','turbo-workflow.json']:['other.py'];
  const workflow=Buffer.concat(await Promise.all(graph.map(name=>readFile(join(root,'spark/worker',name)))));
  const source={crew:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),
    switchboard:vendor.sourceRevision,manifest:sha(manifest),runtime:sha(runtime),workflow:sha(workflow)};
  // Recovery submits this fixed generation request for each owner.
  if(expected===undefined && caseId==='red-cup' && model==='z-image-turbo')expected={size:512,steps:8,seed:42};
  const receipt=projectReceipt(row,measurement,source,output,caseId,verdict,expected,inputs);
  await writeFile(join(directory,caseId+'-correlation.json'),JSON.stringify({crewId:id,workerId:row.worker_id,measurement}),{mode:0o600});
  await writeFile(join(directory,caseId+'-receipt.json'),JSON.stringify(receipt),{mode:0o600});
}
