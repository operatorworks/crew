import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer,type ServerResponse } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { z } from "zod";
import { qualifyNativeCheckout,checkoutScenarios } from "../service/job-publication-checkout-fixture.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { brokerWatchClaim,brokerWatchTarget } from "../../src/service/job-watch-broker-contract.ts";
import { brokerWatchStatus } from "../../src/service/job-watch-api-contract.ts";
import { githubWatchBinding } from "../../src/service/job-github-watch-contract.ts";
import { watchRootCommand } from "./broker-watch-proof-contract.ts";

const message=z.discriminatedUnion("kind",[z.strictObject({kind:z.literal("next")}),
  z.strictObject({kind:z.literal("result"),id:z.uuid(),result:z.unknown()}),z.strictObject({kind:z.literal("failed"),id:z.uuid(),message:z.string().max(2048)})]);
type Command=z.infer<typeof watchRootCommand>;

/** Actual Native/SQL publication history with controlled producer kernel facts;
 * every watch launch/claim/gh read/death/removal comes from the real guest broker. */
export async function watchBrokerBridge(configure:(binding:z.infer<typeof githubWatchBinding>)=>void){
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
    finally{pending.delete(id);}
  }
  const start=()=>{
    if(started)return;started=true;
    qualification=(async()=>{
      await test("actual Root watch reads retain exact SQL claims and reuse one cleaned slot without inference",async t=>{
        try{
          await qualifyNativeCheckout(t,checkoutScenarios[0],undefined,async({f,watch})=>{
            configure(watch.registration.binding);
            const {rows:[epoch]}=await f.pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton');
            const selected=new URL(z.url().parse(f.pool.options.connectionString));selected.hostname="proof-sql.internal";selected.port="5432";
            await call({kind:"initialize",databaseUrl:selected.toString(),installationId:z.uuid().parse(epoch.installationId),instanceId:z.uuid().parse(epoch.instanceId)});
            const reads=new JobWatch(),key={ownerId:watch.ownerId,jobId:watch.jobId,watchId:watch.watchId},requests=f.requests();
            const modelCount=Number((await f.pool.query("SELECT count(*) AS n FROM birbcrew_ts.job_model_segments")).rows[0].n);
            const slots=(await f.pool.query("SELECT slot,job_id,generation FROM birbcrew_ts.job_execution_slots ORDER BY slot")).rows;
            let previousNonce:string|null=null,previousEpoch=0;
            for(let index=0;index<17;index++){
              const reservation=await f.store.transaction(db=>reads.reserveRead(db,{...key,purpose:"repair_dispatch"}));
              assert.equal(reservation.kind,"reserved");if(reservation.kind!=="reserved")assert.fail();
              const read=reservation.read,target=brokerWatchTarget.parse({...key,readId:read.readId,sequence:read.sequence,
                requestDigest:read.requestDigest,registrationDigest:canonicalDigest(watch.registration)});
              await call({kind:"dispatch",target});
              let result=brokerWatchStatus.parse(await call({kind:"status",target}));
              const deadline=Date.now()+30000;
              while(result.kind==="pending"){
                assert.ok(Date.now()<deadline,"The owned watch worker must settle");
                await new Promise<void>(resolve=>setTimeout(resolve,50));result=brokerWatchStatus.parse(await call({kind:"status",target}));
              }
              assert.equal(result.kind,"settled");if(result.kind!=="settled")assert.fail();
              assert.equal(result.observation.kind,"complete");if(result.observation.kind!=="complete")assert.fail();
              const collection=result.observation.collection;
              const {rows:[row]}=await f.pool.query("SELECT claim,retired_at FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[read.readId]);
              assert.ok(row);const claim=brokerWatchClaim.parse(codingJson.read(row.claim));
              assert.deepEqual(claim.target,target);assert.equal(claim.slot,0);assert.equal(claim.epoch,previousEpoch+1);assert.notEqual(claim.nonce,previousNonce);assert.equal(row.retired_at,null);
              previousEpoch=claim.epoch;previousNonce=claim.nonce;
              assert.deepEqual(await call({kind:"dispatch",target}),result,"A repeated dispatch must report the saved result");
              assert.equal(brokerWatchStatus.parse(await call({kind:"retire",target})).kind,"settled","Unacknowledged results must retain their slot");
              await f.store.transaction(db=>reads.recordRead(db,{...key,readId:read.readId,collection}));
              const removed=brokerWatchStatus.parse(await call({kind:"retire",target}));assert.equal(removed.kind,"removed");
              assert.deepEqual(await call({kind:"retire",target}),removed);assert.deepEqual(await call({kind:"dispatch",target}),removed);
              assert.ok((await f.pool.query("SELECT retired_at FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[read.readId])).rows[0].retired_at);
            }
            const saved=z.object({slots:z.array(z.object({slot:z.int(),epoch:z.int(),active:z.boolean()})).length(4),privateBytes:z.int().positive(),actualPrivateRemoval:z.literal(true)}).parse(await call({kind:"snapshot"}));
            assert.equal(saved.slots[0]?.epoch,17);assert.ok(saved.slots.every(slot=>!slot.active));assert.ok(saved.privateBytes<8192);
            assert.equal(f.requests(),requests);assert.equal(Number((await f.pool.query("SELECT count(*) AS n FROM birbcrew_ts.job_model_segments")).rows[0].n),modelCount);
            assert.deepEqual((await f.pool.query("SELECT slot,job_id,generation FROM birbcrew_ts.job_execution_slots ORDER BY slot")).rows,slots);
            await call({kind:"shutdown"});
          });passed=true;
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
    async verify(){await qualification;assert.ok(finished && passed);assert.equal(pending.size,0);return {actualWatchReads:17,actualSqlClaims:17,actualRetirements:17,modelRequests:0,codingSlotAcquisitions:0,publicationProducerKernelFacts:"controlled"};},
    async close(){closing=true;for(const reply of pending.values())reply.reject(new Error("Owned watch bridge closed"));reader?.destroy();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await qualification;}};
}
