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
  for(const value of [undefined,"0","true","01","1 "]){
    const env:NodeJS.ProcessEnv={OP_SPARK_EVIDENCE:join(dir,"output")};
    if(value!==undefined)env.OP_SPARK_E2E=value;
    for(const args of [["entry.mjs"],["direct.mjs","--profile","fixture"]]){
      const child=spawnSync(process.execPath,args,{cwd:dir,env,encoding:"utf8"});
      assert.equal(child.status,2);assert.equal(child.stderr,"Spark live qualification requires OP_SPARK_E2E=1\n");
    }
  }
  assert.deepEqual((await readdir(dir)).sort(),["direct.mjs","entry.mjs","paired.mjs"]);
});
