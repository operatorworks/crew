import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer,type ServerResponse } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { z } from "zod";
import { qualifyNativeCheckout,checkoutScenarios } from "../service/job-publication-checkout-fixture.ts";
import type { MetadataWatchProbe } from "../service/job-publication-metadata-fixture.ts";
import { controlledCleanup } from "../service/job-effects-fixture.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobWatchController } from "../../src/service/job-watch-controller.ts";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";
import { drainMaintenanceWatches } from "../../src/service/installation-maintenance-watches.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { brokerWatchClaim,brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { brokerWatchStatus } from "../../src/service/job-watch-api-contract.ts";
import { githubWatchBinding } from "../../src/service/job-github-watch-contract.ts";
import { brokerCoverage } from "../../src/service/job-broker-api-contract.ts";
import { watchRootCommand,watchProofJobCount,watchProofReadCount,watchProofFaultPhases } from "./broker-watch-proof-contract.ts";

const message=z.discriminatedUnion("kind",[z.strictObject({kind:z.literal("next")}),
  z.strictObject({kind:z.literal("result"),id:z.uuid(),result:z.unknown()}),z.strictObject({kind:z.literal("failed"),id:z.uuid(),message:z.string().max(2048)})]);
type Command=z.infer<typeof watchRootCommand>;
type Context=Parameters<MetadataWatchProbe>[0];

/** Actual Native/SQL publication history with controlled producer kernel facts;
 * every watch launch/claim/gh read/death/removal comes from the real guest broker. */
export async function watchBrokerBridge(options:{configure(binding:z.infer<typeof githubWatchBinding>):void;hold(expected:number):{observed():Promise<void>;release():void}}){
  const token=randomUUID(),pending=new Map<string,ReturnType<typeof Promise.withResolvers<unknown>>>(),queue:Array<{id:string;command:Command}>=[];
  let reader:ServerResponse|null=null,started=false,finished=false,passed=false,closing=false,rootOpen=false,qualification:Promise<void>|null=null;
  const send=(response:ServerResponse,value:unknown)=>{response.writeHead(200,{"Content-Type":"application/json"});response.end(JSON.stringify(value));};
  const flush=()=>{
    if(!reader)return;const item=queue.shift();
    if(item){const response=reader;reader=null;send(response,{kind:"command",...item});}
    else if(finished){const response=reader;reader=null;send(response,{kind:passed?"done":"failed",message:passed?"watch qualified":"watch qualification failed"});}
  };
  async function call(command:Command){
    assert.equal(closing,false);const id=randomUUID(),reply=Promise.withResolvers<unknown>();pending.set(id,reply);queue.push({id,command:watchRootCommand.parse(command)});flush();
    try{const result=await reply.promise;if(command.kind==="initialize")rootOpen=true;if(command.kind==="shutdown")rootOpen=false;return result;}
    catch(error){throw new Error(`Owned watch command ${command.kind} failed`,{cause:error});}
    finally{pending.delete(id);}
  }
  const start=()=>{
    if(started)return;started=true;
    qualification=(async()=>{
      await test("actual Root watch reads enforce four workers and survive manager death without replay or inference",async t=>{
        try{
          const contexts:Context[]=[];
          async function verifyReaders(){
            const primary=contexts[0];assert.ok(primary);const {f,watch}=primary;
            const {rows:[epoch]}=await f.pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton');
            const selected=new URL(z.url().parse(f.pool.options.connectionString));selected.hostname="proof-sql.internal";selected.port="5432";
            await call({kind:"initialize",databaseUrl:selected.toString(),installationId:z.uuid().parse(epoch.installationId),instanceId:z.uuid().parse(epoch.instanceId)});
            const reads=new JobWatch(),requests=contexts.map(context=>context.f.requests()),nonces=new Set<string>();
            const modelCount=Number((await f.pool.query("SELECT count(*) AS n FROM birbcrew_ts.job_model_segments")).rows[0].n);
            const slots=(await f.pool.query("SELECT slot,job_id,generation FROM birbcrew_ts.job_execution_slots ORDER BY slot")).rows;
            async function reserve(context:Context){
              const key={ownerId:context.watch.ownerId,jobId:context.watch.jobId,watchId:context.watch.watchId};
              const reservation=await context.f.store.transaction(db=>reads.reserveRead(db,{...key,purpose:"repair_dispatch"}));
              assert.equal(reservation.kind,"reserved");if(reservation.kind!=="reserved")assert.fail();
              const read=reservation.read;
              return brokerWatchTarget.parse({...key,readId:read.readId,sequence:read.sequence,requestDigest:read.requestDigest,registrationDigest:canonicalDigest(context.watch.registration)});
            }
            async function complete(target:z.infer<typeof brokerWatchTarget>){
              let result=brokerWatchStatus.parse(await call({kind:"status",target}));
              const deadline=Date.now()+30000;
              while(result.kind==="pending"){
                assert.ok(Date.now()<deadline,"The owned watch worker must settle");
                await new Promise<void>(resolve=>setTimeout(resolve,50));result=brokerWatchStatus.parse(await call({kind:"status",target}));
              }
              assert.equal(result.kind,"settled");if(result.kind!=="settled")assert.fail();
              assert.equal(result.observation.kind,"complete");if(result.observation.kind!=="complete")assert.fail();
              const collection=result.observation.collection;
              const {rows:[row]}=await f.pool.query("SELECT claim,retired_at FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[target.readId]);
              assert.ok(row);const claim=brokerWatchClaim.parse(codingJson.read(row.claim));
              assert.deepEqual(claim.target,target);assert.equal(nonces.has(claim.nonce),false);nonces.add(claim.nonce);assert.equal(row.retired_at,null);
              assert.deepEqual(await call({kind:"dispatch",target}),result,"A repeated dispatch must report the saved result");
              assert.equal(brokerWatchStatus.parse(await call({kind:"retire",target})).kind,"settled","Unacknowledged results must retain their slot");
              await f.store.transaction(db=>reads.recordRead(db,{ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId,readId:target.readId,collection}));
              const removed=brokerWatchStatus.parse(await call({kind:"retire",target}));assert.equal(removed.kind,"removed");
              if(removed.kind!=="removed")assert.fail();
              await f.store.transaction(db=>reads.acknowledgeRetirement(db,{target,certificateDigest:removed.certificateDigest}));
              assert.deepEqual(await call({kind:"retire",target}),removed);assert.deepEqual(await call({kind:"dispatch",target}),removed);
              assert.ok((await f.pool.query("SELECT retired_at FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[target.readId])).rows[0].retired_at);return claim;
            }
            for(let index=0;index<17;index++){
              const target=await reserve(primary);await call({kind:"dispatch",target});const claim=await complete(target);
              assert.equal(claim.slot,0);assert.equal(claim.epoch,index+1);
            }
            process.stderr.write(JSON.stringify({event:"owned_watch_reused",reads:17})+"\n");
            const concurrent=await Promise.all(contexts.map(context=>reserve(context))),running=concurrent.slice(0,4),overflow=concurrent[4];assert.ok(overflow);
            const barrier=options.hold(4);
            try{
              for(const target of running)await call({kind:"dispatch",target});await barrier.observed();
              process.stderr.write(JSON.stringify({event:"owned_watch_four_requests_held"})+"\n");
              const inventory=brokerCoverage.parse(await call({kind:"inventory"}));
              assert.equal(inventory.watchReads?.length,4);assert.equal(inventory.scopes.length,4);
              assert.ok(inventory.scopes.every(scope=>scope.populated && scope.pids.length>0));assert.deepEqual(inventory.orphanedScopes,[]);assert.deepEqual(inventory.changedScopes,[]);
              assert.deepEqual(new Set(inventory.watchReads?.map(read=>read.target.readId)),new Set(running.map(target=>target.readId)));
              assert.equal(Number((await f.pool.query("SELECT count(*) AS n FROM birbcrew_ts.job_watch_read_claims WHERE retired_at IS NULL")).rows[0].n),4);
              const maintenance=new InstallationMaintenance(f.pool),holdId=randomUUID();
              await maintenance.begin({holdId,purpose:"backup"});
              try{
                for(const target of running)assert.equal((await f.store.transaction(db=>reads.interruptUnclaimedForMaintenance(db,{target,holdId}))).kind,"claimed");
                await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_watch_reads SET state='discarded',maintenance_hold_id=$2 WHERE read_id=$1",[running[0].readId,holdId]),{code:"55000"});
                assert.equal(brokerCoverage.parse(await call({kind:"inventory"})).scopes.length,4);
              }finally{await maintenance.release(holdId);}
              assert.deepEqual(await call({kind:"overflow",target:overflow}),{overflowRefused:true});
              assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[overflow.readId])).rowCount,0);
              assert.equal(brokerCoverage.parse(await call({kind:"inventory"})).scopes.length,4);
            }finally{barrier.release();}
            for(const target of running)await complete(target);
            await call({kind:"dispatch",target:overflow});await complete(overflow);
            process.stderr.write(JSON.stringify({event:"owned_watch_capacity_reused",reads:22})+"\n");
            const interrupted=await Promise.all(contexts.map(context=>reserve(context))),lost=interrupted.slice(0,4),afterRestart=interrupted[4];assert.ok(afterRestart);
            const deathBarrier=options.hold(4);
            try{
              for(const target of lost)await call({kind:"dispatch",target});await deathBarrier.observed();
              for(const target of lost){
                const {rows:[row]}=await f.pool.query("SELECT claim FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[target.readId]);
                const claim=brokerWatchClaim.parse(codingJson.read(row.claim));assert.deepEqual(claim.target,target);assert.equal(nonces.has(claim.nonce),false);nonces.add(claim.nonce);
              }
              assert.deepEqual(await call({kind:"restart"}),{killed:"SIGKILL",reopened:true});
              const recovered=brokerCoverage.parse(await call({kind:"inventory"}));
              assert.equal(recovered.watchReads?.length,4);assert.ok(recovered.watchReads?.every(read=>read.phase==="interrupted"));
              assert.equal(recovered.scopes.length,4);assert.ok(recovered.scopes.every(scope=>!scope.populated && scope.pids.length===0));
              assert.deepEqual(recovered.orphanedScopes,[]);assert.deepEqual(recovered.changedScopes,[]);
              await call({kind:"overflow",target:afterRestart});
              assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[afterRestart.readId])).rowCount,0);
              for(const target of lost){
                const result=brokerWatchStatus.parse(await call({kind:"status",target}));assert.equal(result.kind,"settled");if(result.kind!=="settled")assert.fail();
                assert.deepEqual(result.observation,{kind:"deferred",reason:"github_unavailable",retryAfterMs:0});
                assert.deepEqual(await call({kind:"dispatch",target}),result);
                assert.deepEqual(await call({kind:"retire",target}),result,"A manager restart cannot acknowledge a Node result");
                await f.store.transaction(db=>reads.recordReadFailure(db,{ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId,readId:target.readId,reason:"github_unavailable",retryAfterMs:0}));
                const removed=brokerWatchStatus.parse(await call({kind:"retire",target}));assert.equal(removed.kind,"removed");
                if(removed.kind!=="removed")assert.fail();
                await f.store.transaction(db=>reads.acknowledgeRetirement(db,{target,certificateDigest:removed.certificateDigest}));
                assert.deepEqual(await call({kind:"retire",target}),removed);assert.deepEqual(await call({kind:"dispatch",target}),removed);
                assert.ok((await f.pool.query("SELECT retired_at FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[target.readId])).rows[0].retired_at);
              }
            }finally{deathBarrier.release();}
            await call({kind:"dispatch",target:afterRestart});await complete(afterRestart);
            const key={ownerId:watch.ownerId,jobId:watch.jobId,watchId:watch.watchId};
            const beforePoll=(await f.store.transaction(db=>reads.get(db,key))).readSequence;
            await f.pool.query("UPDATE birbcrew_ts.job_watches SET next_poll_at=clock_timestamp()-interval '1 second' WHERE watch_id=$1",[watch.watchId]);
            const watchBroker={
              watchStatus:async(input:unknown)=>brokerWatchStatus.parse(await call({kind:"status",target:brokerWatchTarget.parse(input)})),
              watchDispatch:async(input:unknown)=>brokerWatchStatus.parse(await call({kind:"dispatch",target:brokerWatchTarget.parse(input)})),
              watchRetire:async(input:unknown)=>brokerWatchStatus.parse(await call({kind:"retire",target:brokerWatchTarget.parse(input)})),
              watchCancel:async(input:unknown)=>brokerWatchStatus.parse(await call({kind:"cancel",target:brokerWatchTarget.parse(input)})),
            };
            const controller=new JobWatchController(f.store,watchBroker);
            const pollDeadline=Date.now()+30000,maintenance=new InstallationMaintenance(f.pool),holdId=randomUUID(),drainBarrier=options.hold(1);
            let held=false;
            try{
              await controller.tick(key);await drainBarrier.observed();
              await maintenance.begin({holdId,purpose:"backup"});held=true;
              await controller.tick(key);
              assert.ok((await f.store.transaction(db=>reads.get(db,key))).activeReadId,"The actual bounded read remains pending during maintenance");
              drainBarrier.release();
              for(;;){
                await controller.tick(key);
                const {rows:[row]}=await f.pool.query(`SELECT r.read_id,r.retirement_digest,c.claim FROM birbcrew_ts.job_watch_reads r
                  LEFT JOIN birbcrew_ts.job_watch_read_claims c ON c.read_id=r.read_id WHERE r.watch_id=$1 AND r.sequence=$2`,[watch.watchId,beforePoll+1]);
                if(row?.retirement_digest){const claim=brokerWatchClaim.parse(codingJson.read(row.claim));assert.equal(nonces.has(claim.nonce),false);nonces.add(claim.nonce);break;}
                assert.ok(Date.now()<pollDeadline,"The production watch controller must finish its owned read");await new Promise<void>(resolve=>setTimeout(resolve,50));
              }
              assert.equal((await maintenance.status()).phase,"held");
              assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).desired,"running");
              process.stderr.write(JSON.stringify({event:"owned_watch_maintenance_drained",noAdditionalDispatch:true})+"\n");
            }finally{drainBarrier.release();if(held)await maintenance.release(holdId);}
            await controller.tick(key);
            assert.equal((await f.store.transaction(db=>reads.get(db,key))).readSequence,beforePoll+1,"An unchanged parked watch starts no extra read");
            const unclaimedMaintenance=await reserve(contexts[0]),maintenanceHold=randomUUID();
            await maintenance.begin({holdId:maintenanceHold,purpose:"backup"});
            try{
              assert.deepEqual(await drainMaintenanceWatches({store:f.store,broker:watchBroker,holdId:maintenanceHold}),
                {examined:1,interrupted:1,remaining:0});
              const {rows:[row]}=await f.pool.query("SELECT state,maintenance_hold_id,retirement_digest FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[unclaimedMaintenance.readId]);
              assert.equal(row.state,"discarded");assert.equal(row.maintenance_hold_id,maintenanceHold);assert.match(row.retirement_digest,/^[a-f0-9]{64}$/);
              assert.equal((await f.store.transaction(db=>reads.get(db,key))).lifecycle,"open");
              assert.equal((await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).desired,"running");
              const removed=brokerWatchStatus.parse(await call({kind:"status",target:unclaimedMaintenance}));assert.equal(removed.kind,"removed");
              assert.deepEqual(await call({kind:"dispatch",target:unclaimedMaintenance}),removed);
              assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[unclaimedMaintenance.readId])).rowCount,0);
              process.stderr.write(JSON.stringify({event:"owned_unclaimed_watch_maintenance_drained",ownerDesiredPreserved:true})+"\n");
            }finally{await maintenance.release(maintenanceHold);}
            // Stop after SQL reservation, before Root ever admits this read.
            // Its cleanup must finish without consuming a slot or launching gh,
            // and a late dispatch must remain refused after a manager restart.
            const neverAdmitted=await reserve(contexts[0]),stopCommand=randomUUID();
            await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:stopCommand,action:{kind:"stop"}}));
            await f.store.transaction(db=>new JobCommands().applyControl(db,{ownerId:key.ownerId,jobId:key.jobId,commandId:stopCommand}));
            assert.equal((await controller.tick(key)).kind,"terminal");
            const removed=brokerWatchStatus.parse(await call({kind:"retire",target:neverAdmitted}));assert.equal(removed.kind,"removed");
            assert.deepEqual(await call({kind:"dispatch",target:neverAdmitted}),removed);
            await call({kind:"restart"});
            assert.deepEqual(await call({kind:"dispatch",target:neverAdmitted}),removed);
            assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[neverAdmitted.readId])).rowCount,0);
            assert.ok((await f.pool.query("SELECT retirement_digest FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[neverAdmitted.readId])).rows[0].retirement_digest);
            // Kill the owning writer at each retained pre-claim transition.
            // Ready cases use actual native actors; earlier cases have no fork.
            const phases=[watchProofFaultPhases[3],...watchProofFaultPhases.slice(0,3)];
            for(const [index,phase] of phases.entries()){
              const context=contexts[index+1],target=await reserve(context),stopCommand=randomUUID();
              process.stderr.write(JSON.stringify({event:"owned_watch_fault",phase})+"\n");
              assert.deepEqual(await call({kind:"fault",phase,target}),{phase,killed:"SIGKILL",nativeActorsGone:true,reopened:true});
              await context.f.auth.within(context.f.actor.header,(db,actor)=>context.f.jobs.admit(db,actor,target.jobId,
                {commandId:stopCommand,action:{kind:"stop"}}));
              await f.store.transaction(db=>new JobCommands().applyControl(db,{ownerId:target.ownerId,jobId:target.jobId,commandId:stopCommand}));
              if(phase==="launching_ready"){
                await f.store.transaction(db=>reads.schedule(db,{ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId}));
                await call({kind:"cancel",target});
                assert.deepEqual(await call({kind:"cleanup_fault",target}),
                  {phase:"cleanup_recorded",killed:"SIGKILL",nativeActorsGone:true,reopened:true});
              }
              assert.equal((await controller.tick({ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId})).kind,"terminal",phase);
              const acknowledged=brokerWatchStatus.parse(await call({kind:"retire",target}));assert.equal(acknowledged.kind,"removed",phase);
              assert.deepEqual(await call({kind:"dispatch",target}),acknowledged);
              assert.equal((await f.pool.query("SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[target.readId])).rowCount,0);
              assert.equal((await f.pool.query("SELECT retirement_digest FROM birbcrew_ts.job_watch_reads WHERE read_id=$1",[target.readId])).rows[0].retirement_digest,
                acknowledged.kind==="removed"?acknowledged.certificateDigest:null);
            }
            const saved=z.object({slots:z.array(z.object({slot:z.int(),epoch:z.int(),active:z.boolean()})).length(4),privateBytes:z.int().positive(),actualPrivateRemoval:z.literal(true)}).parse(await call({kind:"snapshot"}));
            assert.equal(saved.slots[0]?.epoch,22+watchProofFaultPhases.length);assert.ok(saved.slots.slice(1).every(slot=>slot.epoch===2));assert.ok(saved.slots.every(slot=>!slot.active));assert.ok(saved.privateBytes<8192);
            assert.deepEqual(contexts.map(context=>context.f.requests()),requests);assert.equal(Number((await f.pool.query("SELECT count(*) AS n FROM birbcrew_ts.job_model_segments")).rows[0].n),modelCount);
            assert.deepEqual((await f.pool.query("SELECT slot,job_id,generation FROM birbcrew_ts.job_execution_slots ORDER BY slot")).rows,slots);
            assert.equal(nonces.size,watchProofReadCount);
            await call({kind:"shutdown"});
          }
          async function prepare(index:number,database?:Pick<Context["f"],"store"|"pool"|"auth">):Promise<void>{
            process.stderr.write(JSON.stringify({event:"owned_watch_preparing_job",ordinal:index+1,total:watchProofJobCount})+"\n");
            await qualifyNativeCheckout(t,checkoutScenarios[0],undefined,async context=>{
              contexts.push(context);options.configure(context.watch.registration.binding);
              // Historical publication producers in this fixture are controlled;
              // release their completed model scopes before preparing another job.
              const {f,scope}=context,current=await f.store.transaction(db=>f.executions.get(db,{ownerId:scope.ownerId,jobId:scope.jobId}));assert.ok(current);
              const {rows:[control]}=await f.pool.query('SELECT installation_id AS "installationId" FROM birbcrew_ts.recovery_control WHERE singleton');
              const termination={...f.proof,workerId:scope.workerId};
              if(current.state.kind!=="released"){
                await f.store.transaction(db=>f.executions.prepareRelease(db,{...scope,termination}));
                await f.store.transaction(db=>f.executions.release(db,{...scope,termination,installationId:z.uuid().parse(control.installationId),effects:controlledCleanup({
                  installationId:z.uuid().parse(control.installationId),jobId:scope.jobId,generation:scope.generation,adoptionId:current.adoptionId})}));
              }
              process.stderr.write(JSON.stringify({event:"owned_watch_job_ready",ordinal:index+1,total:watchProofJobCount})+"\n");
              if(index+1<watchProofJobCount)await prepare(index+1,f);else await verifyReaders();
            },{database,pullNumber:17+index,minimalWatch:true,metadataBody:"Owned read-only watch qualification seed."});
          }
          await prepare(0);passed=true;
        }catch(error){process.stderr.write(JSON.stringify({event:"owned_watch_native_failed",message:error instanceof Error?error.message.slice(0,2048):"watch failed",stack:error instanceof Error?error.stack?.slice(0,6000):null})+"\n");throw error;}
        finally{if(rootOpen && !closing)await call({kind:"shutdown"});}
      });finished=true;flush();
    })();
  };
  const server=createServer((request,response)=>{void(async()=>{
    assert.equal(request.method,"POST");assert.equal(request.url,"/commands");assert.equal(request.headers.authorization,`Bearer ${token}`);
    const chunks:Buffer[]=[];let bytes=0;for await(const chunk of request){bytes+=chunk.length;assert.ok(bytes<=4*1024**2);chunks.push(chunk);}
    const input=message.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if(input.kind==="next"){
      assert.equal(reader,null);reader=response;
      const heartbeat=setTimeout(()=>{if(reader===response){reader=null;send(response,{kind:"waiting"});}},1000);
      response.once("close",()=>{clearTimeout(heartbeat);if(reader===response)reader=null;});start();flush();return;
    }
    const reply=pending.get(input.id);assert.ok(reply);if(input.kind==="result")reply.resolve(input.result);else reply.reject(new Error(input.message));send(response,{accepted:true});
  })().catch(()=>{response.writeHead(500);response.end("owned watch bridge refused");});});
  server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();assert.ok(address && typeof address!=="string");
  return {configuration:{endpoint:"http://watch-proof.internal/commands",token},mapping:{"watch-proof.internal:80":`127.0.0.1:${address.port}`},
    async verify(){await qualification;assert.ok(finished && passed);assert.equal(pending.size,0);return {actualWatchReads:watchProofReadCount,actualSqlClaims:watchProofReadCount,actualRetirements:watchProofReadCount,
      concurrentReaders:4,validFifthRefusedWithoutSqlClaim:true,sameFifthTargetLaterCompleted:true,actualManagerSigkillReopen:true,interruptedReadersRetired:4,
      actualProductionControllerRead:true,actualMaintenanceReadDrain:true,actualUnclaimedMaintenanceDrain:true,actualClaimedReadersPreserved:true,
      actualNeverAdmittedStop:true,actualUnclaimedGatedStop:true,actualPreclaimFaultPhases:[...watchProofFaultPhases],actualPartialRemovalRestart:true,historicalCancellationAck:"actual",modelRequests:0,codingSlotAcquisitions:0,publicationProducerKernelFacts:"controlled"};},
    async close(){closing=true;for(const reply of pending.values())reply.reject(new Error("Owned watch bridge closed"));reader?.destroy();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await qualification;}};
}
