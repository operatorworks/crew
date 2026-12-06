import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { z } from "zod";
import { qualifyNativeCheckout } from "../service/job-publication-checkout-fixture.ts";
import { physicalPublicationFixture } from "./broker-publication-consent.ts";
import { publicationRootCommand, publicationProofScenario, type PublicationRootCall } from "./broker-publication-proof-contract.ts";

const wire=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("next")}),
  z.strictObject({kind:z.literal("result"),id:z.uuid(),result:z.unknown()}),
  z.strictObject({kind:z.literal("failed"),id:z.uuid(),message:z.string().max(2048)}),
]);

/** Owned host/guest rendezvous. Credentials are synthetic fixture credentials;
 * command bodies are never logged or forwarded to any provider. */
export async function publicationBrokerBridge(scenario:z.infer<typeof publicationProofScenario>="resume") {
  const token=randomUUID(),pending=new Map<string,ReturnType<typeof Promise.withResolvers<unknown>>>();
  const queue:Array<{id:string;command:z.infer<typeof publicationRootCommand>}>=[];
  let reader:ServerResponse|null=null,started=false,closing=false,passed=false,finished=false,rootOpen=false;
  let qualification:Promise<void>|null=null;
  const send=(response:ServerResponse,value:unknown)=>{response.writeHead(200,{"Content-Type":"application/json"});response.end(JSON.stringify(value));};
  function flush() {
    if(!reader)return;
    const item=queue.shift();
    if(item) {const response=reader;reader=null;send(response,{kind:"command",...item});}
    else if(finished) {const response=reader;reader=null;send(response,{kind:passed ? "done" : "failed",message:passed ? "qualified" : "Native/Root qualification failed"});}
  }
  const call:PublicationRootCall=async command=>{
    assert.equal(closing,false,"The owned Root bridge is closed");
    const value=publicationRootCommand.parse(command),id=randomUUID(),result=Promise.withResolvers<unknown>();
    pending.set(id,result);queue.push({id,command:value});flush();
    try {
      const reply=await result.promise;
      if(value.kind==="initialize")rootOpen=true;
      if(value.kind==="shutdown")rootOpen=false;
      return reply;
    } finally {pending.delete(id);}
  };
  function start() {
    if(started)return;started=true;
    qualification=(async()=>{
      await test(scenario==="stop" ? "actual Root seals a stopped owner slot without launching its queued publication" :
        "actual Root scope death and independent grants preserve a twice-unknown Native publication chain",async t=>{
        const fixture=physicalPublicationFixture(call,scenario);
        try {
          await qualifyNativeCheckout(t,["installed",false,false,false,scenario==="workflow" ? "approve" : "none",false,false],fixture.physical);
          assert.equal(fixture.completed(),true);passed=true;
        } catch(error) {
          process.stderr.write(JSON.stringify({event:"owned_publication_native_failed",message:error instanceof Error ? error.message.slice(0,2048) : "Native fixture failed",
            stack:error instanceof Error ? error.stack?.slice(0,8192) : null})+"\n");throw error;
        } finally {if(rootOpen && !closing)await call({kind:"shutdown"});}
      });
      finished=true;flush();
    })();
  }
  const server=createServer((request,response)=>{void(async()=>{
    assert.equal(request.method,"POST");assert.equal(request.url,"/commands");
    assert.equal(request.headers.authorization,`Bearer ${token}`);
    const chunks:Buffer[]=[];let bytes=0;
    for await(const chunk of request) {bytes+=chunk.length;assert.ok(bytes<=4*1024**2);chunks.push(chunk);}
    const message=wire.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if(message.kind==="next") {
      assert.equal(reader,null,"Only the owned guest consumes commands");reader=response;
      response.on("close",()=>{if(reader===response)reader=null;});start();flush();return;
    }
    const result=pending.get(message.id);assert.ok(result,"A response must match an outstanding command");
    if(message.kind==="result")result.resolve(message.result);
    else result.reject(new Error(message.message));
    send(response,{accepted:true});
  })().catch(()=>{response.writeHead(500);response.end("owned publication bridge failed");});});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const address=server.address();assert.ok(address && typeof address!=="string");
  return {configuration:{endpoint:"http://publication-proof.internal/commands",token,scenario},
    mapping:{"publication-proof.internal:80":`127.0.0.1:${address.port}`},
    async verify() {
      await qualification;assert.equal(finished,true);assert.equal(passed,true);assert.equal(pending.size,0);
      return scenario==="stop" ? {scenario,actualNativeOwnerConsent:true,actualRootProcessClosure:true,independentCommittedGrants:true,
        stopSealedPendingGeneration:true,unstartedChildNeverLaunched:true,originalUnknownPreserved:true,publicationWorker:"controlled" as const} :
        {scenario,actualNativeOwnerConsent:true,actualRootProcessClosure:true,independentCommittedGrants:true,
          pauseAndInterruptPreservedConsent:true,twoUnknownAncestorsPreserved:true,noModelContinuationDuringRecovery:true,
          freshWorkflowApprovals:scenario==="workflow",publicationWorker:"controlled" as const};
    },
    async close() {
      closing=true;for(const result of pending.values())result.reject(new Error("Owned publication bridge closed"));
      if(reader) {reader.destroy();reader=null;}server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
      await qualification;
    },
  };
}
