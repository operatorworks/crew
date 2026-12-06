import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { modelFixture } from "../service/job-model-fixtures.ts";
import { controlledCleanup } from "../service/job-effects-fixture.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import type { JobExecution } from "../../src/service/job-executions.ts";
import { effectsCleanup } from "../../src/service/job-effects-contract.ts";
import { brokerCoverage } from "../../src/service/job-broker-api-contract.ts";
import { brokerRegistryIdentity } from "../../src/service/job-broker-contract.ts";
import { brokerPublicationOwnerAdoption } from "../../src/service/job-publication-grant-contract.ts";
import type { z } from "zod";
import type { PublicationRootCall } from "./broker-publication-proof-contract.ts";

type Fixture=Awaited<ReturnType<typeof modelFixture>>;
type Scope=Pick<JobExecution,"ownerId"|"jobId"|"generation"|"workerId">;
export function publicationCleanup(coverage:z.infer<typeof brokerCoverage>,scope:Scope,adoptionId:string) {
  const {evidenceDigest:_,...body}=controlledCleanup({installationId:coverage.registry.installationId,...scope,adoptionId});
  body.coverage.identity.broker=brokerRegistryIdentity.strip().parse(coverage.registry);body.coverage.broker=coverage;
  return effectsCleanup.parse({...body,evidenceDigest:canonicalDigest(body)});
}

/** Other backends remain controlled; Root must seal the actual assigned slot
 * without activating its generation or inventing a child no-start receipt. */
export async function exercisePublicationOwnerControls(input:{f:Fixture;call:PublicationRootCall;execution:JobExecution;stop:boolean}) {
  const {f,call}=input,key={ownerId:input.execution.ownerId,jobId:input.execution.jobId},operations=new JobOperations(),commands=new JobCommands();
  let execution=input.execution;
  if(execution.origin.kind!=="publication_owner")assert.fail();
  const childKey={...key,operationId:execution.origin.operationId},before=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:childKey.operationId}));
  for(const kind of input.stop ? ["stop"] as const : ["pause","interrupt"] as const) {
    if(execution.origin.kind!=="publication_owner")assert.fail();
    const scope={...key,generation:execution.generation,workerId:execution.workerId};
    const adoption=brokerPublicationOwnerAdoption.parse({version:2,kind:"publication_owner",...key,previousGeneration:scope.generation-1,
      adoptionId:execution.adoptionId,workerId:scope.workerId,child:{operationId:execution.origin.operationId,attemptId:execution.origin.attemptId},
      grantDigest:execution.origin.grantDigest});
    const commandId=randomUUID();
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind}}));
    assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...key,commandId}))).outcome.kind,"applied");
    await assert.rejects(call({kind:"adopt",adoption}),error=>error instanceof Error && ["physical_start_unproven","broker_recovery_required"].includes(error.message));
    const request={kind:"seal" as const,scope:{jobId:key.jobId,generation:scope.generation}};
    const coverage=brokerCoverage.parse(await call(request));
    const sealed=coverage.registry.jobs.find(job=>job.jobId===key.jobId);assert.ok(sealed);
    assert.equal(sealed.generation,scope.generation);assert.equal(sealed.phase,"quiesced");
    assert.equal(sealed.publicationOwner?.grantDigest,execution.origin.grantDigest);
    assert.equal(coverage.registry.attempts.some(attempt=>attempt.operationId===childKey.operationId),false);
    const repeated=brokerCoverage.parse(await call(request));
    assert.equal(repeated.registry.jobs.find(job=>job.jobId===key.jobId)?.phase,"quiesced");
    const termination={...f.proof,workerId:scope.workerId},effects=publicationCleanup(repeated,scope,execution.adoptionId);
    await f.store.transaction(async db=>{
      await f.executions.prepareRelease(db,{...scope,termination});
      await f.executions.release(db,{...scope,termination,installationId:coverage.registry.installationId,effects});
    });
    const child=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:childKey.operationId}));
    assert.equal(child.generation,null);
    if(kind==="stop") {
      assert.equal(child.state.kind,"cancelled_unstarted");assert.equal(child.delivered,true);
      const job=await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId));assert.equal(job.desired,"stopped");assert.equal(job.execution.kind,"stopped");
      assert.equal((await f.store.transaction(db=>f.executions.acquire(db,key))).kind,"parked");
      return null;
    }
    assert.equal(canonicalDigest(child),canonicalDigest(before),"Parking preserves the frozen child and applied consent");
    assert.equal((await f.store.transaction(db=>f.executions.acquireLinked(db,childKey))).kind,"parked");
    const resumeId=randomUUID();
    await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:resumeId,action:{kind:"resume"}}));
    assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...key,commandId:resumeId}))).outcome.kind,"applied");
    const acquired=await f.store.transaction(db=>f.executions.acquireLinked(db,childKey));
    assert.equal(acquired.kind,"acquired");if(acquired.kind!=="acquired")assert.fail();
    execution=acquired.execution;
  }
  return execution;
}
