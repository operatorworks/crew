import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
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

// Construct a fresh record field by field. Private rows include identities,
// paths, prompts and backend handles, and must never be serialized wholesale.
export function projectReceipt(row,measurement,source,output,caseId,verdict){
  assert(models.includes(row.model) && measurement.model===row.model);
  assert(verdicts.has(caseId) && verdicts.get(caseId)===verdict);
  assert(revision(source.crew) && revision(source.switchboard));
  assert([source.manifest,source.runtime,source.workflow,output].every(digest));
  assert(Array.isArray(measurement.opened) && measurement.opened.length>0 && measurement.opened.length<=128 && measurement.opened.every(digest));
  assert(Array.isArray(measurement.inputs) && measurement.inputs.length<=10 && measurement.inputs.every(digest));
  const peakAvailable=measurement.minimumAvailable,before=measurement.before.MemAvailable,after=measurement.after.MemAvailable;
  assert([before,peakAvailable,after,measurement.before.SwapFree,measurement.after.SwapFree].every(n=>integer(n,0,2**48)));
  assert(Number.isFinite(measurement.seconds) && measurement.seconds>=0 && measurement.seconds<=610);
  const settings=row.model==='qwen4-code'?{temperature:0,maxTokens:512}:{
    size:row.size,steps:row.steps,seed:Number(row.seed)
  };
  if(row.model!=='qwen4-code')assert([512,1024].includes(settings.size) && integer(settings.steps,1,100) && integer(settings.seed,0,2**32-1));
  return {model:row.model,caseId,verdict,crew:source.crew,switchboard:source.switchboard,manifest:source.manifest,
    runtime:source.runtime,workflow:source.workflow,components:measurement.opened,inputs:measurement.inputs,output,
    settings,seconds:measurement.seconds,beforeBytes:before,minimumAvailableBytes:peakAvailable,afterBytes:after,
    swapBeforeBytes:measurement.before.SwapFree,swapAfterBytes:measurement.after.SwapFree};
}

export async function recordExecution({directory,model,id,output,caseId,verdict,databaseUrl=process.env.DATABASE_URL,stateDirectory=process.env.OP_SPARK_STATE}){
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
  const expected=JSON.parse(manifest).filter(c=>/\.(gguf|safetensors)$/.test(c.file));
  assert(expected.length && expected.every(c=>measurement.opened.includes(c.sha256)),'incomplete component-open evidence');
  const vendor=JSON.parse(await readFile(join(root,'vendor/switchboard/switchboard.json'),'utf8'));
  const comfy=!['flux1-dev','qwen4-code'].includes(model);
  const runtime=await readFile(model==='qwen4-code'?join(process.env.OP_SPARK_RUNTIME,'llama-build/bin/llama-server'):
    join(root,'spark/runtime/'+(comfy?'comfy':'diffusers')+'.lock'));
  const graph=comfy?['comfy.py','workflows.py','turbo-workflow.json']:['other.py'];
  const workflow=Buffer.concat(await Promise.all(graph.map(name=>readFile(join(root,'spark/worker',name)))));
  const source={crew:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),
    switchboard:vendor.sourceRevision,manifest:sha(manifest),runtime:sha(runtime),workflow:sha(workflow)};
  const receipt=projectReceipt(row,measurement,source,output,caseId,verdict);
  await writeFile(join(directory,caseId+'-correlation.json'),JSON.stringify({crewId:id,workerId:row.worker_id,measurement}),{mode:0o600});
  await writeFile(join(directory,caseId+'-receipt.json'),JSON.stringify(receipt),{mode:0o600});
}
