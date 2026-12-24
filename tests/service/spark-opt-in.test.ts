import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,copyFile,writeFile,readdir,rm} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";

test("Spark live entry refuses before loading dependencies or creating evidence",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"spark-opt-in-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(new URL("../../spark/live/entry.mjs",import.meta.url),join(dir,"entry.mjs"));
  await copyFile(new URL("../../spark/live/paired.mjs",import.meta.url),join(dir,"direct.mjs"));
  await writeFile(join(dir,"paired.mjs"),"throw Error('unconditional live import')");
  await writeFile(join(dir,"recovery.mjs"),"throw Error('unconditional recovery import')");
  for(const value of [undefined,"0","true","01","1 "]){
    const env:NodeJS.ProcessEnv={OP_SPARK_EVIDENCE:join(dir,"output")};
    if(value!==undefined)env.OP_SPARK_E2E=value;
    for(const args of [["entry.mjs"],["entry.mjs","--model","z-image-turbo","--recovery"],["direct.mjs","--model","z-image-turbo"]]){
      const child=spawnSync(process.execPath,args,{cwd:dir,env,encoding:"utf8"});
      assert.equal(child.status,2);assert.equal(child.stderr,"Spark live qualification requires OP_SPARK_E2E=1\n");
    }
  }
  assert.deepEqual((await readdir(dir)).sort(),["direct.mjs","entry.mjs","paired.mjs","recovery.mjs"]);
});

test("shareable Spark receipt excludes private fields and rejects a non-digest component",async()=>{
  // @ts-expect-error Private operator module is JavaScript.
  const {projectReceipt}=await import("../../spark/live/receipt.mjs");
  const secret="private-sentinel";
  const digest="a".repeat(64),revision="b".repeat(40);
  const row={model:"z-image-turbo",steps:8,size:512,seed:42,worker_id:secret};
  const measurement={model:row.model,opened:[digest],inputs:[],seconds:1,minimumAvailable:5,
    before:{MemAvailable:10,SwapFree:2},after:{MemAvailable:10,SwapFree:2},backend:secret};
  const source={crew:revision,switchboard:revision,runtime:digest,manifest:digest,workflow:digest,origin:secret};
  const expected={size:512,steps:8,seed:42};
  const receipt=projectReceipt(row,measurement,source,digest,"red-cup","red-cup-confirmed",expected);
  assert.ok(!JSON.stringify(receipt).includes(secret));
  assert.throws(()=>projectReceipt(row,{...measurement,opened:[secret]},source,digest,"red-cup","red-cup-confirmed",expected));
  assert.throws(()=>projectReceipt({...row,seed:43},measurement,source,digest,"red-cup","red-cup-confirmed",expected));
  const inputs=[digest,"c".repeat(64)];
  const edit={...row,model:"klein-4b"};
  const measured={...measurement,model:edit.model,inputs};
  assert.deepEqual(projectReceipt(edit,measured,source,digest,"ordered-edit","blue-cup-confirmed",expected,inputs).inputs,inputs);
  assert.throws(()=>projectReceipt(edit,measured,source,digest,"ordered-edit","blue-cup-confirmed",expected,[...inputs].reverse()));
});

test("both reopened assistant replies must match the completions and requested ASTs",async()=>{
  // @ts-expect-error Private operator module is JavaScript.
  const {validateTranscript}=await import("../../spark/live/receipt.mjs");
  const turns=["+","-"].map((op,i)=>({version:i+1,user:String(i),assistant:"def f(a,b): return a "+op+" b"}));
  validateTranscript(structuredClone(turns),turns,"f");
  assert.throws(()=>validateTranscript([turns[0],{...turns[1],assistant:null}],turns,"f"));
  assert.throws(()=>validateTranscript([turns[0],{...turns[1],assistant:turns[1].assistant+" "}],turns,"f"));
  const wrong=[turns[0],{...turns[1],assistant:turns[0].assistant}];
  assert.throws(()=>validateTranscript(wrong,wrong,"f"));
});

test("submission, replay and terminal settings must retain the requested seed",async()=>{
  // @ts-expect-error Private operator module is JavaScript.
  const {checkImageSettings}=await import("../../spark/live/receipt.mjs");
  const request={id:"fixture",model:"klein-4b",size:512,seed:42};
  const result={...request,steps:4};
  checkImageSettings(result,request,4);
  assert.throws(()=>checkImageSettings({...result,seed:43},request,4));
});
