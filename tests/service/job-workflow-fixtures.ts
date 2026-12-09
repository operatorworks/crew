import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { JobController, codingJobActivities } from "../../src/service/job-activities.ts";
import { JobReconciler, temporalJobWake } from "../../src/service/job-reconciliation.ts";
import { codingJobQueue } from "../../src/service/job-workflow-protocol.ts";
import { ownedProcess, temporalDevServer } from "../proof/delegation-control-fixture.mts";

export async function withControllerWorkflow<T>(directory:string,store:ConstructorParameters<typeof JobController>[1]["store"],controller:JobController,
  run:(workflow:{client:Client;reconciler:JobReconciler})=>Promise<T>) {
  const temporalDirectory=join(directory,"temporal"),cli=process.env.TEMPORAL_CLI ?? resolve(".proof/bin/temporal");
  await mkdir(temporalDirectory,{mode:0o700});
  let server:ReturnType<typeof ownedProcess>|undefined,connection:Connection|undefined,native:NativeConnection|undefined,worker:Worker|undefined,running:Promise<void>|undefined;
  try {
    const {address}=await temporalDevServer(cli,temporalDirectory,args=>{
      server=ownedProcess({scope:"linked-job-temporal",program:cli,args,env:process.env,shutdown:"group",logPath:join(temporalDirectory,"server.log"),async afterStop(){}});return server;
    });
    connection=await Connection.connect({address});native=await NativeConnection.connect({address});
    const client=new Client({connection}),reconciler=new JobReconciler(store,temporalJobWake(client));
    worker=await Worker.create({connection:native,namespace:"default",taskQueue:codingJobQueue,
      workflowsPath:fileURLToPath(new URL("../../src/service/job-workflow.ts",import.meta.url)),activities:codingJobActivities(controller)});
    running=worker.run();void running.catch(()=>{});
    return await run({client,reconciler});
  } finally {
    if(worker?.getState()==="RUNNING")worker.shutdown();
    try {await running;} finally {try {await native?.close();} finally {try {await connection?.close();} finally {await server?.stop();}}}
  }
}
