import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { CrewClient,CrewUnknownOutcomeError } from "@birbcrew/client";
import { createJobSchema,jobCommandSchema,jobRoutes,deviceRoutes,modelRoutes,codingToolRequest } from "@birbcrew/client/contract";

test("tool strings reject unpaired surrogates before UTF-8 conversion while preserving valid null file content",()=>{
  for(const invalid of ["before\ud800after","before\udc00after"]) {
    for(const request of [{kind:"write",path:"file.txt",text:invalid,expectedDigest:null},
      {kind:"patch",path:"file.txt",oldText:invalid,newText:"new",expectedDigest:"a".repeat(64)},
      {kind:"patch",path:"file.txt",oldText:"old",newText:invalid,expectedDigest:"a".repeat(64)},
      {kind:"search",text:invalid},{kind:"command",command:invalid,purpose:"test"},{kind:"read",path:invalid},
      {kind:"list",path:invalid},{kind:"command",command:"true",cwd:invalid,purpose:"test"}]) {
      assert.equal(codingToolRequest.safeParse(request).success,false,JSON.stringify(request));
    }
  }
  const text="\ufeff\u0000 e\u0301 é 🪶\r\n";
  const write=codingToolRequest.parse({kind:"write",path:"file.txt",text,expectedDigest:null});
  assert.ok(write.kind==="write");assert.equal(write.text,text);
  assert.deepEqual(Buffer.from(write.text),Buffer.from(text));
  const search=codingToolRequest.parse({kind:"search",text});assert.ok(search.kind==="search");assert.equal(search.text,text);
});

test("job text remains exact and unknown owner/authority fields and oversized Unicode are rejected",()=>{
  const input={jobId:randomUUID(),commandId:randomUUID(),title:"Issue",text:"  é e\u0301\n🪶 "};
  assert.equal(createJobSchema.parse(input).text,input.text);
  assert.equal(createJobSchema.safeParse({...input,ownerId:"other"}).success,false);
  assert.equal(createJobSchema.safeParse({...input,text:"🪶".repeat(16385)}).success,false);
  assert.equal(jobCommandSchema.safeParse({commandId:randomUUID(),action:{kind:"resume",operationId:randomUUID()}}).success,false);
});

test("lost command replies remain unknown; explicit retry reuses original job, command and exact text",async()=>{
  const input={jobId:randomUUID(),commandId:randomUUID(),title:"Issue",text:" exact\n "},memberId=randomUUID();
  const sent: string[]=[];
  const client=new CrewClient({baseUrl:"https://crew.example",token:"fixture",fetch:async(_input,init)=>{
    sent.push(String(init?.body));throw new Error("connection lost");
  }});
  for(let attempt=0;attempt<2;attempt++) await assert.rejects(client.createJob(memberId,input),error=>{
    assert.ok(error instanceof CrewUnknownOutcomeError);
    assert.deepEqual(error.command,{kind:"job_creation",memberId,jobId:input.jobId,commandId:input.commandId});return true;
  });
  assert.equal(sent[0],sent[1]);assert.deepEqual(JSON.parse(sent[0]),input);
});

test("native route OpenAPI coverage includes explicit read-only POST AG-UI and only pairing removes auth",async()=>{
  const document=JSON.parse(await readFile(new URL(import.meta.resolve("@birbcrew/client/openapi.json")),"utf8"));
  for(const [name,route] of Object.entries({...jobRoutes,...deviceRoutes,...modelRoutes})) {
    const operation=document.paths[route.path]?.[route.method.toLowerCase()];assert.ok(operation,name);
    assert.equal(operation.operationId,name);
    assert.equal(operation.security?.length === 0,name === "pairDevice");
  }
  const observation=document.paths["/v1/jobs/{jobId}/events"];
  assert.ok(observation.post);assert.equal(observation.get,undefined);
  assert.ok(observation.post.responses[200].content["text/event-stream"]);
});
