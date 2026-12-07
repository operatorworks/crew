import assert from "node:assert/strict";
import { readFile,lstat,mkdir,writeFile } from "node:fs/promises";
import { join,dirname } from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { JobBrokerClient,BrokerClientRefused } from "../../src/service/job-broker-client.ts";
import { jobBrokerConfiguration,jobBrokerPolicyDigest } from "../../src/service/job-broker-configuration.ts";
import { brokerWatchJournal } from "../../src/service/job-watch-journal-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerActor } from "../../src/service/job-broker-process-contract.ts";
import { watchProofEndpoint,watchRootResponse,watchProofFault,watchProofFaultPhases,watchProofResult,watchProofCleanupCount } from "./broker-watch-proof-contract.ts";

assert.equal(process.getuid?.(),0);assert.equal(process.argv[2],"--config");
const config=z.strictObject({base:jobBrokerConfiguration,endpoint:watchProofEndpoint}).parse(JSON.parse(await readFile(process.argv[3],"utf8")));
let client:JobBrokerClient|null=null,manager:ReturnType<typeof launch>|null=null;
let removals=0,restarts=0,faults=0,cleanupFaults=0;
const serviceConfig=join(dirname(config.base.directory),"watch-service-config.json");
function launch(script:string,readyEvent="crew.broker.ready"){
  const child=spawn(join(dirname(config.base.dispatch.launcher),"job-broker-service-launch"),
    [config.base.directory,config.base.dispatch.node,join(dirname(config.base.dispatch.watchWorker),script),serviceConfig],{env:{},stdio:["ignore","pipe","pipe"]});
  const ready=Promise.withResolvers<void>(),exit=Promise.withResolvers<{code:number|null;signal:NodeJS.Signals|null}>();
  let stdout="",stderr="";
  const timer=setTimeout(()=>{ready.reject(new Error("Owned Root service did not become ready"));child.kill("SIGKILL");},15000);
  child.stdout.on("data",bytes=>{stdout+=bytes.toString();assert.ok(Buffer.byteLength(stdout)<32768);});
  child.stderr.on("data",bytes=>{
    stderr+=bytes.toString();assert.ok(Buffer.byteLength(stderr)<65536);
    if(stderr.split("\n").includes(JSON.stringify({event:readyEvent}))){clearTimeout(timer);ready.resolve();}
  });
  child.once("error",error=>{clearTimeout(timer);ready.reject(error);exit.reject(error);});
  child.once("close",(code,signal)=>{clearTimeout(timer);ready.reject(new Error(`Owned Root service exited: ${stderr.slice(-6000)}`));exit.resolve({code,signal});});
  ready.promise.catch(()=>{});exit.promise.catch(()=>{});
  return {child,ready:ready.promise,exit:exit.promise,output:()=>stdout,diagnostics:()=>stderr};
}
async function stopManager(){
  if(!manager)return;const current=manager;manager=null;current.child.kill("SIGTERM");
  const timer=setTimeout(()=>current.child.kill("SIGKILL"),20000);
  try{const exit=await current.exit;assert.deepEqual(exit,{code:0,signal:null},current.diagnostics());}finally{clearTimeout(timer);}
}
const rpc=async(body:unknown):Promise<unknown>=>{
  const response=await fetch(config.endpoint.endpoint,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${config.endpoint.token}`},
    body:JSON.stringify(body),signal:AbortSignal.timeout(240000)});assert.equal(response.status,200);return response.json();
};
const active=()=>{if(!manager || !client)throw new Error("Watch Root is not open");return {client};};
try{
  for(;;){
    const next=watchRootResponse.parse(await rpc({kind:"next"}));
    if(next.kind==="waiting")continue;
    if(next.kind!=="command"){assert.equal(next.kind,"done",next.message);break;}
    try{
      const command=next.command;let result:unknown;
      switch(command.kind){
        case "initialize":{
          assert.equal(manager,null);await mkdir(dirname(config.base.api.socket),{recursive:true,mode:0o750});
          const selected=jobBrokerConfiguration.parse({...config.base,databaseUrl:command.databaseUrl,installationId:command.installationId,instanceId:command.instanceId});
          await writeFile(serviceConfig,JSON.stringify(selected),{mode:0o600});
          const initializer=launch("job-broker-initialize.ts");assert.deepEqual(await initializer.exit,{code:0,signal:null},initializer.diagnostics());
          const identity={installationId:selected.installationId,instanceId:selected.instanceId,policyDigest:jobBrokerPolicyDigest(selected)};
          assert.deepEqual(z.object({event:z.literal("crew.broker.initialized"),identity:z.unknown()}).parse(JSON.parse(initializer.output())).identity,identity);
          manager=launch("job-broker-service.ts");await manager.ready;
          client=new JobBrokerClient({...selected.api,identity});result={initialized:true};break;
        }
        case "dispatch":result=await active().client.watchDispatch(command.target);break;
        case "status":result=await active().client.watchStatus(command.target);break;
        case "cancel":result=await active().client.watchCancel(command.target);break;
        case "inventory":result=await active().client.inventory();break;
        case "restart":{
          assert.ok(manager);const prior:ReturnType<typeof launch>=manager;assert.equal(prior.child.kill("SIGKILL"),true);
          assert.deepEqual(await prior.exit,{code:null,signal:"SIGKILL"});
          manager=launch("job-broker-service.ts");await manager.ready;restarts++;
          result={killed:"SIGKILL",reopened:true};break;
        }
        case "fault":case "cleanup_fault":{
          await stopManager();
          const phase=command.kind==="fault"?command.phase:"cleanup_recorded";
          const input=command.kind==="fault"?{kind:"launch",target:command.target,phase:command.phase}:{kind:"cleanup",target:command.target};
          await writeFile(join(dirname(serviceConfig),"watch-fault-target.json"),JSON.stringify(input),{mode:0o600});
          const child=launch("../../tests/proof/broker-watch-fault-child.mts","owned.watch.fault_ready");await child.ready;
          const prepared=z.strictObject({phase:z.union([watchProofFault.shape.phase,z.literal("cleanup_recorded")]),targetDigest:z.string(),actors:z.array(brokerActor).max(2)}).parse(JSON.parse(child.output()));
          assert.equal(prepared.phase,phase);assert.equal(prepared.targetDigest,canonicalDigest(command.target));
          assert.equal(prepared.actors.length,phase==="reserved" || phase==="launching_no_fork" || phase==="cleanup_recorded"?0:2);
          assert.equal(child.child.kill("SIGKILL"),true);assert.deepEqual(await child.exit,{code:null,signal:"SIGKILL"});
          const deadline=Date.now()+10000;
          for(const actor of prepared.actors)for(;;){
            let gone=false;
            try{const stat=await readFile(`/proc/${actor.pid}/stat`,"utf8"),end=stat.lastIndexOf(")");assert.ok(end>=0);gone=stat.slice(end+2).split(" ")[19]!==actor.birth;}
            catch(error){if(!(error instanceof Error) || !("code" in error) || error.code!=="ENOENT")throw error;gone=true;}
            if(gone)break;assert.ok(Date.now()<deadline,"The native parent guard must terminate the owned supervisor and worker");
            await new Promise<void>(resolve=>setTimeout(resolve,20));
          }
          manager=launch("job-broker-service.ts");await manager.ready;
          if(command.kind==="fault")faults++;else cleanupFaults++;
          result={phase,killed:"SIGKILL",nativeActorsGone:true,reopened:true};break;
        }
        case "overflow":await assert.rejects(active().client.watchDispatch(command.target),error=>error instanceof BrokerClientRefused && error.code==="broker_busy");result={overflowRefused:true};break;
        case "retire":{
          const {client}=active(),saved=brokerWatchJournal.parse(JSON.parse(await readFile(join(config.base.directory,"watch.json"),"utf8")));
          const attempt=saved.slots.find(slot=>slot.attempt?.intent.target.readId===command.target.readId)?.attempt;
          if(attempt)await writeFile(join(attempt.intent.lease.root,"work/watch-sentinel"),"Shared work survives watch cleanup\n",{mode:0o600});
          const value=await client.watchRetire(command.target);
          if(value.kind==="removed" && attempt){
            for(const name of ["home","tmp","output"])await assert.rejects(lstat(join(attempt.intent.lease.root,name,command.target.readId)),{code:"ENOENT"});
            await assert.rejects(lstat(join(config.base.dispatch.cgroupRoot,"crew-attempt-"+command.target.readId)),{code:"ENOENT"});
            assert.equal(await readFile(join(attempt.intent.lease.root,"work/watch-sentinel"),"utf8"),"Shared work survives watch cleanup\n");removals++;
          }
          result=value;break;
        }
        case "snapshot":{
          const path=join(config.base.directory,"watch.json"),saved=brokerWatchJournal.parse(JSON.parse(await readFile(path,"utf8")));
          const coverage=await active().client.inventory();assert.deepEqual(coverage.orphanedScopes,[]);assert.deepEqual(coverage.changedScopes,[]);
          assert.equal(coverage.scopes.length,0);assert.equal(removals,watchProofCleanupCount);
          result={slots:saved.slots.map(slot=>({slot:slot.slot,epoch:slot.epoch,active:slot.attempt!==null})),privateBytes:(await lstat(path)).size,actualPrivateRemoval:true};break;
        }
        case "shutdown":await stopManager();client=null;result={closed:true};break;
      }
      await rpc({kind:"result",id:next.id,result});
    }catch(error){
      process.stderr.write(JSON.stringify({event:"owned_watch_root_failed",command:next.command.kind,message:error instanceof Error?error.message.slice(0,2048):"Root watch failed",stack:error instanceof Error?error.stack?.slice(0,6000):null})+"\n");
      await rpc({kind:"failed",id:next.id,message:error instanceof Error?error.message.slice(0,2048):"Root watch failed"});
    }
  }
  assert.equal(restarts,2);assert.equal(faults,watchProofFaultPhases.length);assert.equal(cleanupFaults,1);process.stdout.write(JSON.stringify(watchProofResult.parse({actualRootWatch:"passed",actualPrivateCleanupReceipts:removals}))+"\n");
}finally{await stopManager();}
