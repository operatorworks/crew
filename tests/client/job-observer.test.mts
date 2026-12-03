import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { EventType as E, PROTOCOL_VERSION } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { createJobObserver } from "@birbcrew/client/agui";

test("job observers send empty official input on every run, retain their cursor URL and carry only device authentication",async()=>{
  const jobId=randomUUID(),token=`crewd.${randomUUID()}.`+"a".repeat(43);
  const observer=createJobObserver({baseUrl:"https://crew.example",token,jobId,after:17});let calls=0;
  observer.fetch=async(url,init)=>{
    calls++;assert.equal(String(url),`https://crew.example/v1/jobs/${jobId}/events?after=17`);
    const request=new Request(url,init),body=RunAgentInputSchema.parse(await request.json());
    assert.equal(request.method,"POST");assert.equal(request.redirect,"error");assert.equal(request.headers.get("Authorization"),"Bearer "+token);
    assert.equal(body.threadId,jobId);assert.deepEqual(body.messages,[]);assert.deepEqual(body.tools,[]);assert.deepEqual(body.context,[]);
    assert.deepEqual(body.state,{});assert.deepEqual(body.forwardedProps,{});assert.equal(body.resume,undefined);
    const frames=[{type:E.RUN_STARTED,threadId:jobId,runId:body.runId,protocolVersion:PROTOCOL_VERSION},
      {type:E.RUN_FINISHED,threadId:jobId,runId:body.runId}].map(event=>"data: "+JSON.stringify(event)+"\n\n").join("");
    return new Response(frames,{headers:{"Content-Type":"text/event-stream"}});
  };
  for(let run=0;run<2;run++) {
    observer.messages=[{id:randomUUID(),role:"user",content:"This must never be submitted as a job command"}];
    observer.state={desired:"running",ownerId:"untrusted"};
    await observer.runAgent({runId:randomUUID()},{onRunInitialized({input}){
      input.messages.push({id:randomUUID(),role:"user",content:"Late callback injection"});
      input.tools.push({name:"injected_tool",description:"Late callback",parameters:{}});
      input.state={desired:"running"};input.forwardedProps={ownerId:"untrusted"};
    }});
  }
  assert.equal(calls,2);
});

test("native job observation requires HTTPS with an explicit loopback fixture exception",()=>{
  const jobId=randomUUID();
  assert.throws(()=>createJobObserver({baseUrl:"http://crew.example",token:"static",jobId}),/HTTPS/);
  assert.throws(()=>createJobObserver({baseUrl:"http://127.0.0.1:8080",token:"static",jobId}),/HTTPS/);
  assert.throws(()=>createJobObserver({baseUrl:"http://192.0.2.1",token:"static",jobId,allowInsecureLoopback:true}),/HTTPS/);
  assert.equal(createJobObserver({baseUrl:"http://127.0.0.1:8080",token:"fixture",jobId,allowInsecureLoopback:true}).threadId,jobId);
  assert.throws(()=>createJobObserver({baseUrl:"https://crew.example",token:"fixture",jobId,after:-1}));
});
