import assert from "node:assert/strict";
import { readFile,lstat,mkdir,writeFile } from "node:fs/promises";
import { join,dirname } from "node:path";
import { z } from "zod";
import { openJobBroker,jobBrokerServer } from "../../src/service/job-broker-service.ts";
import { JobBrokerClient,BrokerClientRefused } from "../../src/service/job-broker-client.ts";
import { jobBrokerConfiguration } from "../../src/service/job-broker-configuration.ts";
import { brokerWatchJournal } from "../../src/service/job-watch-journal-contract.ts";
import { brokerCoverage } from "../../src/service/job-broker-api-contract.ts";
import { watchProofEndpoint,watchRootResponse,watchProofReadCount } from "./broker-watch-proof-contract.ts";

assert.equal(process.getuid?.(),0);assert.equal(process.argv[2],"--config");
const config=z.strictObject({base:jobBrokerConfiguration,endpoint:watchProofEndpoint}).parse(JSON.parse(await readFile(process.argv[3],"utf8")));
let opened:Awaited<ReturnType<typeof openJobBroker>>|null=null,server:Awaited<ReturnType<typeof jobBrokerServer>>|null=null,client:JobBrokerClient|null=null;
let removals=0;
const rpc=async(body:unknown):Promise<unknown>=>{
  const response=await fetch(config.endpoint.endpoint,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${config.endpoint.token}`},
    body:JSON.stringify(body),signal:AbortSignal.timeout(240000)});assert.equal(response.status,200);return response.json();
};
const active=()=>{if(!opened || !client)throw new Error("Watch Root is not open");return {opened,client};};
try{
  for(;;){
    const next=watchRootResponse.parse(await rpc({kind:"next"}));
    if(next.kind==="waiting")continue;
    if(next.kind!=="command"){assert.equal(next.kind,"done",next.message);break;}
    try{
      const command=next.command;let result:unknown;
      switch(command.kind){
        case "initialize":{
          assert.equal(opened,null);await mkdir(dirname(config.base.api.socket),{recursive:true,mode:0o750});
          opened=await openJobBroker({...config.base,databaseUrl:command.databaseUrl,installationId:command.installationId,instanceId:command.instanceId},"initialize");
          server=await jobBrokerServer(opened.broker,opened.api);client=new JobBrokerClient(opened.api);result={initialized:true};break;
        }
        case "dispatch":result=await active().client.watchDispatch(command.target);break;
        case "status":result=await active().client.watchStatus(command.target);break;
        case "inventory":{
          try{result=await active().client.inventory();}
          catch(error){
            const direct=await active().opened.broker.inventory();
            const parsed=brokerCoverage.safeParse(direct);
            process.stderr.write(JSON.stringify({event:"owned_watch_inventory_failed",schemaValid:parsed.success,
              issues:parsed.success?[]:parsed.error.issues,scopes:direct.scopes.length,watchReads:direct.watchReads?.map(read=>({slot:read.slot,phase:read.phase}))})+"\n");
            throw error;
          }break;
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
          assert.equal(coverage.scopes.length,0);assert.equal(removals,watchProofReadCount);
          result={slots:saved.slots.map(slot=>({slot:slot.slot,epoch:slot.epoch,active:slot.attempt!==null})),privateBytes:(await lstat(path)).size,actualPrivateRemoval:true};break;
        }
        case "shutdown":await server?.stop();server=null;await opened?.close();opened=null;client=null;result={closed:true};break;
      }
      await rpc({kind:"result",id:next.id,result});
    }catch(error){
      process.stderr.write(JSON.stringify({event:"owned_watch_root_failed",command:next.command.kind,message:error instanceof Error?error.message.slice(0,2048):"Root watch failed",stack:error instanceof Error?error.stack?.slice(0,6000):null})+"\n");
      await rpc({kind:"failed",id:next.id,message:error instanceof Error?error.message.slice(0,2048):"Root watch failed"});
    }
  }
  process.stdout.write(JSON.stringify({actualRootWatch:"passed",actualPrivateRemovals:removals})+"\n");
}finally{await server?.stop();await opened?.close();}
