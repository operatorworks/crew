import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod,mkdtemp,readFile,rm,symlink,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import test from "node:test";
import { Client,Connection } from "@temporalio/client";
import { readCodingServiceConfiguration } from "../../src/service/coding-worker.ts";
import { runCodingWorker } from "../../src/service/worker.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { codingJobWorkflowId,jobTickResult } from "../../src/service/job-workflow-protocol.ts";
import { enrolled,nativeDatabase } from "./native-fixtures.ts";
import { ownedProcess,temporalDevServer,until } from "../proof/delegation-control-fixture.mts";

test("coding service configuration uses protected regular files and rejects inline credentials",async t=>{
  const directory=await mkdtemp(join(tmpdir(),"crew-coding-config-"));t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,"coding.json"),installationId=randomUUID();
  const input={version:1,installationId,directory:"/var/lib/crew/coding",helper:"/opt/crew/bin/job-worker-lock",
    runtime:{socket:"/run/crew/runtime.sock",executionUid:2001,executionGid:2002,clientGid:2003},
    broker:{socket:"/run/crew/broker.sock",clientGid:2004,identity:{installationId,instanceId:randomUUID(),policyDigest:"a".repeat(64)}},
    go:{account:"fixture-owner",models:[]}};
  await writeFile(path,JSON.stringify(input),{mode:0o600});assert.deepEqual(await readCodingServiceConfiguration(path),input);
  const original=await readFile(path);await chmod(path,0o660);await assert.rejects(readCodingServiceConfiguration(path));await chmod(path,0o600);
  const alias=join(directory,"alias.json");await symlink(path,alias);await assert.rejects(readCodingServiceConfiguration(alias));
  await writeFile(path,JSON.stringify({...input,go:{...input.go,apiKey:"fixture-inline-key"}}));await assert.rejects(readCodingServiceConfiguration(path));
  await writeFile(path,original);assert.deepEqual(await readCodingServiceConfiguration(path),input);
});

test("stopping the actual coding service closes its Temporal workers and preserves owner job intent",{timeout:90000},async t=>{
  const f=await nativeDatabase(t),actor=await enrolled(f.auth),jobs=new JobStore();
  const member=await f.store.spawn({ownerId:actor.ownerId,requestId:randomUUID(),engine:"pi",profile:"fixture.v1"}),jobId=randomUUID();
  await f.auth.within(actor.header,(db,device)=>jobs.create(db,device,member.memberId,{jobId,commandId:randomUUID(),title:"Service lifecycle",text:"Synthetic pending owner work"}));
  const before=await f.store.transaction(db=>jobs.get(db,actor.ownerId,jobId));
  const directory=await mkdtemp(join(tmpdir(),"crew-coding-service-"));t.after(()=>rm(directory,{recursive:true,force:true}));
  const cli=process.env.TEMPORAL_CLI??resolve(".proof/bin/temporal");
  const {address}=await temporalDevServer(cli,directory,args=>{
    const child=ownedProcess({scope:"coding-service-temporal",program:cli,args,env:process.env,shutdown:"group",logPath:join(directory,"temporal.log"),async afterStop(){}});
    t.after(child.stop);return child;
  });
  const connection=await Connection.connect({address}),client=new Client({connection});
  const stop=new AbortController();let ticks=0,finished=false;
  // Temporal, SQL and worker startup/shutdown are real. The waiting activity
  // is controlled; this test starts no model, tool or runtime backend.
  const running=runCodingWorker({store:f.store,temporal:{address,namespace:"default"},signal:stop.signal,
    activities:{async runJobTick(key){assert.equal(key.jobId,jobId);ticks++;return jobTickResult.parse({kind:"waiting",revision:1,delayMs:60000});}},
    watch:{async tick(){throw new Error("No watched job in this lifecycle fixture");}}}).finally(()=>{finished=true;});
  void running.catch(()=>{});
  try{
    await until(()=>Promise.resolve(ticks>0||undefined),"Actual coding queue activity",30000);
    stop.abort();await until(()=>Promise.resolve(finished||undefined),"Actual service workers stopped",15000);await running;
    assert.deepEqual(await f.store.transaction(db=>jobs.get(db,actor.ownerId,jobId)),before);
    assert.equal((await client.workflow.getHandle(codingJobWorkflowId(jobId)).describe()).status.name,"RUNNING","service shutdown is not an owner Stop");
  }finally{stop.abort();await Promise.allSettled([running]);await connection.close();}
});
