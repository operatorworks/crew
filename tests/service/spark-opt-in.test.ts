import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,copyFile,writeFile,readdir,rm} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";

test("Spark live entry refuses before loading dependencies or creating evidence",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"spark-opt-in-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(new URL("../../spark/live/entry.mjs",import.meta.url),join(dir,"entry.mjs"));
  await writeFile(join(dir,"paired.mjs"),"throw Error('unconditional live import')");
  await writeFile(join(dir,"recovery.mjs"),"throw Error('unconditional recovery import')");
  for(const value of [undefined,"0","true","01","1 "]){
    const env:NodeJS.ProcessEnv={OP_SPARK_EVIDENCE:join(dir,"output")};
    if(value!==undefined)env.OP_SPARK_E2E=value;
    for(const args of [[],["--model","z-image-turbo","--recovery"]]){
      const child=spawnSync(process.execPath,["entry.mjs",...args],{cwd:dir,env,encoding:"utf8"});
      assert.equal(child.status,2);assert.equal(child.stderr,"Spark live qualification requires OP_SPARK_E2E=1\n");
    }
  }
  assert.deepEqual((await readdir(dir)).sort(),["entry.mjs","paired.mjs","recovery.mjs"]);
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
  const receipt=projectReceipt(row,measurement,source,digest,"red-cup","red-cup-confirmed");
  assert.ok(!JSON.stringify(receipt).includes(secret));
  assert.throws(()=>projectReceipt(row,{...measurement,opened:[secret]},source,digest,"red-cup","red-cup-confirmed"));
});
