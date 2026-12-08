import { currentHistoryFixture } from "../service/job-current-history-fixture.ts";
import assert from "node:assert/strict";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { z } from "zod";
import type { modelFixture } from "../service/job-model-fixtures.ts";
import { JobController } from "../../src/service/job-activities.ts";
import { JobEffects } from "../../src/service/job-effects.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { effectScope } from "../../src/service/job-operation-contract.ts";
import { runtimeAdoption } from "../../src/service/job-runtime-contract.ts";
import { runtimeCoverage } from "../../src/service/job-runtime-api-contract.ts";
import { candidateControlRequest,candidateServiceCoverage } from "../../src/service/job-candidate-lifecycle.ts";
import { brokerIntent,brokerTarget,brokerWorkspaceScope,brokerWorkspacePreparation,brokerAttempt } from "../../src/service/job-broker-contract.ts";
import { brokerCoverage,brokerAcknowledgment,brokerApiReplies } from "../../src/service/job-broker-api-contract.ts";
import { brokerPublicationOwnerAdoption,brokerPublicationGrant,brokerPublicationGrantRequest } from "../../src/service/job-publication-grant-contract.ts";
import { brokerPublicationClosedScope } from "../../src/service/job-publication-renewal-contract.ts";
import { publicationCleanup } from "./broker-publication-owner-controls.ts";
import type { PublicationRootCall } from "./broker-publication-proof-contract.ts";

/** Controller, Effects, worker lock, SQL and Root are production code. Runtime
 * and allocator inventories are explicitly controlled, and never launch work. */
export async function runPublicationOwnerController(input:{f:Awaited<ReturnType<typeof modelFixture>>;call:PublicationRootCall;operationId:string}) {
  const {f,call}=input,execution=await f.store.transaction(db=>f.executions.get(db,{ownerId:f.scope.ownerId,jobId:f.scope.jobId}));assert.ok(execution);
  const key={ownerId:execution.ownerId,jobId:execution.jobId},scope={...key,generation:execution.generation,workerId:execution.workerId};
  const root=brokerCoverage.parse(await call({kind:"inventory"}));
  const prior=root.registry.jobs.find(job=>job.jobId===key.jobId);assert.ok(prior);
  const seed=publicationCleanup(root,{...scope,generation:prior.generation},prior.adoptionId).coverage;
  let runtime=seed.runtime,allocator=seed.allocator;
  const unused=async():Promise<never>=>{throw new Error("Unexpected backend work in the owner-only controller fixture");};
  const inventory=async()=>brokerCoverage.parse(await call({kind:"inventory"}));
  const brokerControl=async(value:unknown)=>{
    const scope=effectScope.parse(value),current=(await inventory()).registry.jobs.find(job=>job.jobId===scope.jobId);
    return brokerCoverage.parse(await call({kind:current?.generation===scope.generation ? "quiesce" : "seal",scope}));
  };
  function stopRuntime(value:unknown) {
    const target=effectScope.parse(value);assert.equal(target.jobId,key.jobId);
    runtime=runtimeCoverage.parse({...runtime,registry:{...runtime.registry,jobs:runtime.registry.jobs.map(job=>
      job.jobId===target.jobId ? {...job,phase:"quiesced"} : job)}});
  }
  const backends:ConstructorParameters<typeof JobEffects>[1]={
    runtime:{
      async inventory(){return runtime;},
      async adopt(value){
        const request=runtimeAdoption.parse(value);assert.equal(request.jobId,key.jobId);
        const generation=request.previousGeneration+1;
        runtime=runtimeCoverage.parse({...runtime,registry:{...runtime.registry,jobs:[{jobId:request.jobId,generation,adoptionId:request.adoptionId,phase:"active"}]}});
        return generation;
      },
      async terminate(value){stopRuntime(value);return [];},async quiesce(value){stopRuntime(value);},
      dispatch:unused,dispatchCheckout:unused,dispatchQualification:unused,status:unused,acknowledge:unused,captureWorkspace:unused,
    },
    allocator:{config:seed.identity.allocator,
      async controlCandidates(value){
        const request=candidateControlRequest.parse(value);
        switch(request.action) {
          case "adopt": {
            const legacy=runtimeAdoption.parse(request.adoption);assert.equal(legacy.jobId,key.jobId);
            allocator=candidateServiceCoverage.parse({...allocator,registry:{...allocator.registry,
              authority:{jobId:legacy.jobId,generation:legacy.previousGeneration+1,adoptionId:legacy.adoptionId,phase:"active"}}});break;
          }
          case "seal":allocator=candidateServiceCoverage.parse({...allocator,registry:{...allocator.registry,
            authority:{...allocator.registry.authority,phase:"quiesced"}}});break;
          case "status":break;
          case "inspect":case "acknowledge":return unused();
          default:{const exhaustive:never=request;throw new Error(String(exhaustive));}
        }
        return allocator;
      },captureSelected:unused,
    },
    broker:{inventory,
      async adopt(value){
        const adoption=brokerPublicationOwnerAdoption.parse(value),preparation=brokerWorkspacePreparation.parse(await call({kind:"adopt",adoption}));
        return brokerApiReplies.adopt.parse({version:1,identity:preparation.identity,action:"adopt",generation:preparation.generation,coverage:await inventory()});
      },
      async prepareWorkspace(value){return brokerWorkspacePreparation.parse(await call({kind:"workspace",scope:brokerWorkspaceScope.parse(value)}));},
      async dispatch(value){return brokerAttempt.parse(await call({kind:"launch",intent:brokerIntent.parse(value),outcome:"completed"}));},
      async status(value){return brokerAttempt.parse(await call({kind:"status",target:brokerTarget.parse(value)}));},
      async acknowledge(value){
        const request=brokerAcknowledgment.parse(value);assert.ok("resultDigest" in request);if(!("resultDigest" in request))assert.fail();
        return brokerAttempt.parse(await call({kind:"acknowledge",target:brokerTarget.strip().parse(request),resultDigest:request.resultDigest}));
      },
      terminate:brokerControl,quiesce:brokerControl,
      async authorizePublication(value){return brokerPublicationGrant.parse(await call({kind:"grant",request:brokerPublicationGrantRequest.parse(value)}));},
      async inspectPublicationScope(value){return brokerPublicationClosedScope.parse(await call({kind:"scope",target:brokerTarget.parse(value)}));},
      readSourceTree:unused,readConfiguration:unused,readDispatch:unused,readStatus:unused,readRetire:unused,
    },
  };
  const effects=new JobEffects(seed.identity,backends),directory=await mkdtemp(join(tmpdir(),"crew-publication-controller-")),before=f.requests();
  try {
    const controller=new JobController({directory,helper:resolve(".proof/bin/job-worker-lock"),installationId:root.registry.installationId},{ history: currentHistoryFixture,
      store:f.store,effects,runtime:{async progress(){return {kind:"unavailable"};},inspectLinkedScope:unused,authorizeLinkedOperation:unused},profile:unused,
    });
    await controller.tick(key,{signal:new AbortController().signal,heartbeat(){}});
    const released=await f.store.transaction(db=>f.executions.get(db,key));assert.ok(released);assert.equal(released.state.kind,"released");
    assert.equal(released.generation,execution.generation+1);assert.equal(released.origin.kind,"publication_owner");
    if(released.origin.kind!=="publication_owner")assert.fail();assert.equal(released.origin.operationId,input.operationId);
    const operation=await f.store.transaction(db=>new JobOperations().get(db,{ownerId:key.ownerId,operationId:input.operationId}));
    assert.equal(operation.state.kind,"completed");assert.equal(operation.delivered,true);assert.equal(f.requests(),before);
    return brokerAttempt.parse(await call({kind:"status",target:brokerTarget.strip().parse(operation)}));
  } finally {await rm(directory,{recursive:true,force:true});}
}
