import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client,Connection } from "@temporalio/client";
import { Context } from "@temporalio/activity";
import { NativeConnection,Worker } from "@temporalio/worker";
import { codingJobQueue,codingJobWorkflowId } from "../../src/service/job-workflow-protocol.ts";
import { jobWatchQueue,jobWatchWorkflowId,type JobWatchTickResult } from "../../src/service/job-watch-workflow-protocol.ts";
import { JobWatchReconciler,temporalJobWatchWake } from "../../src/service/job-watch-reconciliation.ts";
import { watchFixture } from "./job-watch-fixture.ts";
import { ownedProcess,temporalDevServer,until } from "../proof/delegation-control-fixture.mts";

test("real watch timers and rollover progress while all four coding activities are occupied",{timeout:180000},async t=>{
  const cleanup:Array<()=>Promise<unknown>>=[];
  t.after(async()=>{const failures:unknown[]=[];for(const close of cleanup.toReversed())try{await close();}catch(error){failures.push(error);}if(failures.length)throw new AggregateError(failures,"Owned watch workflow cleanup failed");});
  const f=await watchFixture(t),directory=await mkdtemp(join(tmpdir(),"crew-watch-workflow-"));cleanup.push(()=>rm(directory,{recursive:true,force:true}));
  const executable=process.env.TEMPORAL_CLI??resolve(".proof/bin/temporal");
  const {address}=await temporalDevServer(executable,directory,args=>{
    const child=ownedProcess({scope:"watch-temporal",program:executable,args,env:process.env,shutdown:"group",logPath:join(directory,"temporal.log"),async afterStop(){}});
    cleanup.push(child.stop);return child;
  });
  const connection=await Connection.connect({address});cleanup.push(()=>connection.close());
  const native=await NativeConnection.connect({address});cleanup.push(()=>native.close());const client=new Client({connection});
  const release=Promise.withResolvers<void>(),occupied=new Set<string>(),runs=new Set<string>();let ticks=0;
  const coding=await Worker.create({connection:native,namespace:"default",taskQueue:codingJobQueue,
    workflowsPath:fileURLToPath(new URL("../../src/service/job-workflow.ts",import.meta.url)),maxConcurrentActivityTaskExecutions:4,
    activities:{async runJobTick(input:{ownerId:string;jobId:string}){
      occupied.add(input.jobId);const context=Context.current(),heartbeat=setInterval(()=>context.heartbeat(),1000);
      try{await release.promise;return {kind:"terminal",revision:0};}finally{clearInterval(heartbeat);}
    }}});
  const watches=await Worker.create({connection:native,namespace:"default",taskQueue:jobWatchQueue,
    workflowsPath:fileURLToPath(new URL("../../src/service/job-watch-workflow.ts",import.meta.url)),maxConcurrentActivityTaskExecutions:4,
    activities:{async runWatchTick():Promise<JobWatchTickResult>{
      const execution=Context.current().info.workflowExecution;assert.ok(execution);runs.add(execution.runId);ticks++;
      const revision=(await f.store.transaction(db=>f.watch.get(db,f.key))).revision;
      return ticks>=36?{kind:"terminal",revision}:{kind:"waiting",revision,delayMs:250};
    }}});
  const codingRun=coding.run(),watchRun=watches.run();void codingRun.catch(()=>{});void watchRun.catch(()=>{});
  cleanup.push(async()=>{release.resolve();if(coding.getState()==="RUNNING")coding.shutdown();if(watches.getState()==="RUNNING")watches.shutdown();await Promise.all([codingRun,watchRun]);});
  const jobs=Array.from({length:4},()=>randomUUID());
  for(const jobId of jobs)await client.workflow.start("codingJob",{workflowId:codingJobWorkflowId(jobId),taskQueue:codingJobQueue,args:[{ownerId:f.key.ownerId,jobId}]});
  await until(()=>Promise.resolve(occupied.size===4||undefined),"Four occupied coding activities",30000).catch(error=>{process.stderr.write(JSON.stringify({event:"watch_workflow_fixture_failed",occupied:occupied.size,ticks,message:error.message})+"\n");throw error;});
  await f.store.transaction(db=>f.jobs.wake(db,f.key.ownerId,f.key.jobId));
  const send=temporalJobWatchWake(client),lost=new JobWatchReconciler(f.store,async row=>{await send(row);throw new Error("Lost wake reply");});
  assert.equal((await lost.flush()).unavailable,1);
  assert.equal((await new JobWatchReconciler(f.store,send).flush()).acknowledged,1);
  await client.workflow.getHandle(jobWatchWorkflowId(f.key.watchId)).result();
  assert.equal(ticks,36);assert.equal(runs.size,2);assert.equal(occupied.size,4);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_model_segments")).rows[0].n,0);
  release.resolve();await Promise.all(jobs.map(jobId=>client.workflow.getHandle(codingJobWorkflowId(jobId)).result()));
});
