import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { CrewClient,CrewUnknownOutcomeError } from "@birbcrew/client";
import { createJobSchema,jobCommandSchema,jobRoutes,deviceRoutes,modelRoutes,codingToolRequest,recoveryCardSchema,publicationRecoveryReviewSchema } from "@birbcrew/client/contract";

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


test("publication authorization requires its own reviewed scope and an explicit workflow choice",()=>{
  const action={kind:"resolveRecovery",disposition:"authorize_new_publication",acknowledgePossibleDuplication:true,
    cardId:randomUUID(),version:1,operationId:randomUUID(),evidenceDigest:"a".repeat(64),jobRevision:2,
    scopeArtifactId:randomUUID(),scopeDigest:"b".repeat(64),workflowApproval:{kind:"approve",scopeDigest:"c".repeat(64)}};
  const command={commandId:randomUUID(),action};assert.deepEqual(jobCommandSchema.parse(command),command);
  for(const changed of [{...action,acknowledgePossibleDuplication:false},{...action,workflowApproval:undefined},
    {...action,workflowApproval:{kind:"approve"}},{...action,recipe:{kind:"push"}}, {...action,generation:3}]) {
    assert.equal(jobCommandSchema.safeParse({...command,action:changed}).success,false);
  }
  const card={kind:"recovery",cardId:action.cardId,version:1,jobRevision:2,operationId:action.operationId,
    attemptHandles:[],evidenceDigest:action.evidenceDigest,partialEffect:"Earlier effect unknown",terminationProven:true,
    linkedScope:{kind:"publication_available",artifactId:action.scopeArtifactId,scopeDigest:action.scopeDigest,preview:"",originalBytes:0,truncated:false},
    dispositions:["authorize_new_publication","retain_uncertainty_and_stop"]};
  assert.deepEqual(recoveryCardSchema.parse(card),card);
  assert.equal(recoveryCardSchema.safeParse({...card,linkedScope:{...card.linkedScope,kind:"available"}}).success,false);
  assert.equal(recoveryCardSchema.safeParse({...card,dispositions:[...card.dispositions,"authorize_linked_operation"]}).success,false);
  assert.equal(recoveryCardSchema.safeParse({...card,terminationProven:false}).success,false);
});

test("the publication review preserves the complete marked body and keeps physical authority out of the owner contract",()=>{
  const postedBody="\ufeff\u0001 exact e\u0301 🪶\r\n\n<!-- crew-job:"+randomUUID()+" crew-operation:"+randomUUID()+" -->";
  const review={version:1,newOperationId:randomUUID(),repository:{host:"github.com",owner:"fixture",name:"repository"},transport:"https",
    branch:"codex/crew-"+randomUUID(),base:"main",commit:"a".repeat(40),commitMessage:"Saved exact commit\r\n",
    tests:[{reportId:randomUUID(),name:"Owned test",status:"not_run",reason:"Explicitly not run"}],workflow:{kind:"not_required"},
    publication:{kind:"reply_to_pr",principalId:1,principalLogin:"owned-fixture",number:17,postedBody}};
  const parsed=publicationRecoveryReviewSchema.parse(review);assert.deepEqual(parsed,review);
  assert.ok(parsed.publication.kind==="reply_to_pr");assert.deepEqual(Buffer.from(parsed.publication.postedBody),Buffer.from(postedBody));
  for(const changed of [{...review,nonce:"b".repeat(64)},{...review,attemptId:randomUUID()},
    {...review,publication:{...review.publication,postedBody:"🪶".repeat(15129)}},
    {...review,workflow:{kind:"approval_required",scopeDigest:"b".repeat(64),analysis:"complete",comparisonBase:review.commit,target:review.commit}}]) {
    assert.equal(publicationRecoveryReviewSchema.safeParse(changed).success,false);
  }
});
