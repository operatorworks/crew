/** Actual pinned Temporal/PostgreSQL restart proof; no development server. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes,randomUUID } from "node:crypto";
import { mkdtemp,readFile,rm,writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client,Connection } from "@temporalio/client";
import { NativeConnection,Worker } from "@temporalio/worker";
import { msToTs } from "@temporalio/common/lib/time";
import { Pool } from "pg";
import { ownedProcess,until } from "./delegation-control-fixture.mts";

const execute=promisify(execFile),tools=process.env.BIRBCREW_TEMPORAL_SERVER_TOOLS;
assert.ok(tools,"Set BIRBCREW_TEMPORAL_SERVER_TOOLS to the verified 1.32.2 tool directory");
assert.ok(process.env.BIRBCREW_TEST_DATABASE_URL,"An owned disposable PostgreSQL server is required");
const administrator=new Pool({connectionString:process.env.BIRBCREW_TEST_DATABASE_URL});
const directory=await mkdtemp(join(tmpdir(),"crew-persistent-temporal-"));
const suffix=randomBytes(8).toString("hex"),user="crew_temporal_"+suffix;
const databases=["crew_history_"+suffix,"crew_visibility_"+suffix];
const password=randomBytes(32).toString("hex"),parsed=new URL(process.env.BIRBCREW_TEST_DATABASE_URL);
assert.equal(parsed.hostname,"127.0.0.1","The fixture only connects to its local PostgreSQL server");
let server:ReturnType<typeof ownedProcess>|undefined,connection:Connection|undefined;
let native:NativeConnection|undefined,worker:Worker|undefined,running:Promise<void>|undefined;
let succeeded=false;
const reservations:ReturnType<typeof createServer>[]=[];
try {
  await administrator.query(`CREATE ROLE ${user} LOGIN PASSWORD '${password}'`);
  for(const database of databases)await administrator.query(`CREATE DATABASE ${database} OWNER ${user}`);
  const credential=join(directory,"postgres.json"),config=join(directory,"server.json");
  await writeFile(credential,JSON.stringify({version:1,port:Number(parsed.port||5432),user,password,
    persistenceDatabase:databases[0],visibilityDatabase:databases[1]}),{mode:0o600});
  const before=await readFile(credential);
  const prepare=resolve("deploy/vm/temporal.py");
  for(let attempt=0;attempt<2;attempt++)await execute("/usr/bin/python3",[prepare,"schema","--credentials",credential,"--tools",tools],{timeout:180000});
  assert.deepEqual(await readFile(credential),before,"Repeated schema installation preserves the operator credential");
  // Reserve both disjoint contiguous service ranges before releasing them to
  // the owned server. Every actual Temporal listener is loopback-only.
  const frontend=18000+Math.floor(Math.random()*4000),membership=frontend+7000;
  for(const base of [frontend,membership])for(const offset of [0,1,2,6]){
    const socket=createServer();reservations.push(socket);
    await new Promise<void>((done,reject)=>{socket.once("error",reject);socket.listen(base+offset,"127.0.0.1",done);});
  }
  await execute("/usr/bin/python3",[prepare,"configure","--credentials",credential,"--output",config,
    "--frontend-port",String(frontend),"--membership-port",String(membership)]);
  for(const socket of reservations)await new Promise<void>(done=>socket.close(()=>done()));
  reservations.length=0;
  const address="127.0.0.1:"+frontend;
  async function start(label:string){
    server=ownedProcess({scope:"persistent-temporal-"+label,program:join(tools!,"temporal-server"),
      args:["--config-file",config,"--allow-no-auth","start"],env:process.env,shutdown:"group",
      logPath:join(directory,label+".log"),async afterStop(){}});
    const current=server;
    await until(async()=>{
      assert.equal(current.child.exitCode,null,"Persistent Temporal exited during startup");
      try{const probe=await Connection.connect({address,connectTimeout:1000});
        try{await probe.healthService.check({service:""});return true;}finally{await probe.close();}
      }catch{return undefined;}
    },"PostgreSQL-backed Temporal health",90000);
  }
  await start("first");connection=await Connection.connect({address});
  await connection.workflowService.registerNamespace({namespace:"crew-proof",workflowExecutionRetentionPeriod:msToTs("7 days")});
  const client=new Client({connection,namespace:"crew-proof"}),marker=randomUUID(),workflowId="persistent-"+randomUUID();
  async function startWorker(){
    native=await NativeConnection.connect({address});
    worker=await Worker.create({connection:native,namespace:"crew-proof",taskQueue:"persistent-proof",
      workflowsPath:fileURLToPath(new URL("./persistent-temporal-workflow.ts",import.meta.url))});
    running=worker.run();void running.catch(()=>{});
  }
  async function stopWorker(){
    if(worker?.getState()==="RUNNING")worker.shutdown();
    await running;running=undefined;worker=undefined;await native?.close();native=undefined;
  }
  await startWorker();
  const handle=await client.workflow.start("persistentDeploymentTimer",{workflowId,taskQueue:"persistent-proof",args:[marker]});
  await until(async()=>(await handle.fetchHistory()).events?.some(event=>event.timerStartedEventAttributes)?true:undefined,"Durable timer scheduled",30000);
  const runId=handle.firstExecutionRunId;await stopWorker();await connection.close();connection=undefined;
  await server!.stop();server=undefined;
  const restartedAt=Date.now();
  await start("restarted");connection=await Connection.connect({address});await startWorker();
  const resumed=new Client({connection,namespace:"crew-proof"}).workflow.getHandle(workflowId);
  await until(async()=>(await resumed.describe()).status.name==="COMPLETED"?true:undefined,"Persisted timer completion",60000);
  assert.equal(await resumed.result(),marker);
  const history=await resumed.fetchHistory();
  assert.equal(history.events?.filter(event=>event.workflowExecutionStartedEventAttributes).length,1);
  assert.equal((await resumed.describe()).runId,runId,"Server restart preserves the same execution identity");
  assert.ok(history.events?.some(event=>event.timerFiredEventAttributes),"The persisted timer fired after restart");
  const fired=history.events?.find(event=>event.timerFiredEventAttributes)?.eventTime;
  assert.ok(fired && Number(fired.seconds)*1000+Number(fired.nanos??0)/1000000>=restartedAt,
    "The timer was still pending when the first server stopped");
  await stopWorker();
  console.log(JSON.stringify({proof:"persistent-temporal-postgres-restart",serverVersion:"1.32.2",historyShards:512,
    schemaInstallations:2,sameExecution:true,timerFired:true,credentialsPreserved:true}));
  succeeded=true;
}finally{
  for(const socket of reservations)socket.close();
  if(worker?.getState()==="RUNNING")worker.shutdown();
  try{await running;}finally{
    await native?.close();await connection?.close();await server?.stop();
    for(const database of databases)await administrator.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await administrator.query(`DROP ROLE IF EXISTS ${user}`);await administrator.end();
    if(succeeded)await rm(directory,{recursive:true,force:true});
    else console.error("Private persistent Temporal fixture diagnostics retained at "+directory);
  }
}
