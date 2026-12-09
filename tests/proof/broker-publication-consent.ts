import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { operationIdSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { JobPublicationConsent } from "../../src/service/job-publication-consent.ts";
import { JobPublicationRecovery } from "../../src/service/job-publication-recovery.ts";
import { JobLinkedResults } from "../../src/service/job-linked-results.ts";
import { operationEffectDispatch, operationEffectCompletion, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { brokerAttempt, brokerIntent, brokerTarget, brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { brokerCoverage } from "../../src/service/job-broker-api-contract.ts";
import { brokerColdReceipt } from "../../src/service/job-broker-history-contract.ts";
import { publicationRenewalScope, brokerPublicationClosedScope } from "../../src/service/job-publication-renewal-contract.ts";
import { effectScope } from "../../src/service/job-operation-contract.ts";
import { brokerPublicationGrant, brokerPublicationOwnerAdoption, brokerPublicationChainInspection } from "../../src/service/job-publication-grant-contract.ts";
import type { PhysicalPublicationFixture } from "../service/job-publication-push-fixture.ts";
import type { PublicationRootCall, publicationProofScenario } from "./broker-publication-proof-contract.ts";
import { exercisePublicationOwnerReadback } from "./broker-publication-owner-readback.ts";
import { publicationCleanup, exercisePublicationOwnerControls } from "./broker-publication-owner-controls.ts";
import { runPublicationOwnerController } from "./broker-publication-controller.ts";

/** Native source prerequisites and remote results are controlled. Root gates,
 * processes, death, closure, grants and named adoption must be actual. */
export function physicalPublicationFixture(call:PublicationRootCall,scenario:z.infer<typeof publicationProofScenario>="resume") {
  let completed=false;
  const physical:PhysicalPublicationFixture={
    operation:scenario==="draft" ? "create_draft_pr" : scenario==="reply" ? "reply_to_pr" : "push_commit",
    async workspace({f,scope,epoch,adoptionId}) {
      const database=new URL(z.string().parse(f.pool.options.connectionString));
      assert.ok(["localhost","127.0.0.1"].includes(database.hostname));
      database.hostname="proof-sql.internal";database.port="5432";
      return brokerWorkspacePreparation.parse(await call({kind:"initialize",databaseUrl:database.toString(),epoch,
        scope:{jobId:scope.jobId,generation:scope.generation},adoptionId}));
    },
    async dispatch({intent}) {assert.equal(intent.prepared.kind,physical.operation);return brokerAttempt.parse(await call({kind:"launch",intent,outcome:"unknown"}));},
    async recover({f,scope:initialScope,original:initialOriginal}) {
      const key={ownerId:initialScope.ownerId,jobId:initialScope.jobId},operations=new JobOperations(),commands=new JobCommands(),
        recovery=new JobRecovery(),scopes=new JobRecoveryScopes(),consent=new JobPublicationConsent(),linked=new JobLinkedResults();
      const modelRequests=f.requests(),ancestors:string[]=[];
      let scope=initialScope,original=initialOriginal;
      async function release(coverage:z.infer<typeof brokerCoverage>,unknown:boolean) {
        const execution=await f.store.transaction(db=>f.executions.get(db,key));assert.ok(execution);
        if(scenario==="controller" && execution.state.kind==="released")return;
        const effects=publicationCleanup(coverage,scope,execution.adoptionId),termination={...f.proof,workerId:scope.workerId};
        await f.store.transaction(async db=>{
          if(unknown) {
            const job=await f.jobs.get(db,key.ownerId,key.jobId);
            await f.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,work:"blocked",
              execution:{kind:"recovery_required",operationId:operationIdSchema.parse(original.operationId)}});
          }
          await f.executions.prepareRelease(db,{...scope,termination,
            ...(unknown ? {cleanup:{installationId:coverage.registry.installationId,effects}} : {})});
          await f.executions.release(db,{...scope,termination,installationId:coverage.registry.installationId,effects});
        });
      }
      for(let edge=0;edge<2;edge++) {
        assert.equal(original.phase.kind,"uncertain");
        if(original.phase.kind!=="uncertain" || original.phase.launch.kind!=="spent")assert.fail();
        assert.ok(original.phase.death);ancestors.push(original.operationId);
        await f.store.transaction(db=>operations.markUncertain(db,{...key,generation:scope.generation,operationId:original.operationId,
          attemptId:original.attemptId,reason:"result_unproven"}));
        const coverage=brokerCoverage.parse(await call({kind:"quiesce",scope:{jobId:key.jobId,generation:scope.generation}}));
        await release(coverage,true);
        await f.store.transaction(async db=>{
          const window=await operations.advancePushReadback(db,{...key,operationId:original.operationId});
          assert.equal(window.closure,null);assert.equal(window.probes.length,1);
          if(edge===1 && original.prepared.kind==="push_commit") {
            assert.equal(window.version,1);if(window.version!==1)assert.fail();
            await exercisePublicationOwnerReadback(db,f.actor,await operations.get(db,{ownerId:key.ownerId,operationId:original.operationId}),window);
          }
        });
        if(edge===1)await assert.rejects(call({kind:"adopt_model",adoption:{jobId:key.jobId,previousGeneration:scope.generation,adoptionId:randomUUID()}}),
          error=>error instanceof Error && ["broker_recovery_required","physical_start_unproven"].includes(error.message));
        const pauseId=randomUUID();
        await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:pauseId,action:{kind:"pause"}}));
        const operationKey={...key,operationId:original.operationId};
        await f.store.transaction(async db=>{
          const window=await operations.advancePushReadback(db,operationKey);assert.ok(window.closure);assert.equal(window.verified,null);
        });
        const preparationCalls={quiesce:0,inspect:0};
        const publicationRecovery=new JobPublicationRecovery({store:f.store,effects:{
          async quiesce(input) {
            const requested=effectScope.parse(input);assert.deepEqual(requested,{jobId:key.jobId,generation:scope.generation});
            preparationCalls.quiesce++;
            const coverage=brokerCoverage.parse(await call({kind:"quiesce",scope:requested}));
            const execution=await f.store.transaction(db=>f.executions.get(db,key));assert.ok(execution);
            return publicationCleanup(coverage,scope,execution.adoptionId);
          },
          async inspectPublicationScope(input) {
            preparationCalls.inspect++;
            return brokerPublicationClosedScope.parse(await call({kind:"scope",target:brokerTarget.parse(input)}));
          },
          async readRetire() {throw new Error("This fixture has no retained Root reader to retire");},
        }});
        const operation=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:original.operationId}));
        assert.equal(await publicationRecovery.prepare(operation),"scope_ready");
        const saved=await f.store.transaction(db=>scopes.current(db,operation));assert.ok(saved);
        const offer=publicationRenewalScope.parse(saved.body);
        assert.deepEqual(preparationCalls,{quiesce:1,inspect:1});
        assert.equal(await publicationRecovery.prepare(operation),"scope_ready");
        assert.deepEqual(preparationCalls,{quiesce:1,inspect:1},"A lost offer reply reuses the committed scope without repeating physical preparation");
        assert.deepEqual(await f.store.transaction(db=>scopes.current(db,operation)),saved);
        const card=await f.store.transaction(db=>recovery.open(db,key));assert.ok(card);
        const approvals=async()=>z.array(z.strictObject({grantId:z.uuid(),commandId:z.uuid(),consumedBy:z.uuid().nullable(),digest:z.string().regex(/^[a-f0-9]{64}$/)})).parse(
          (await f.pool.query(`SELECT grant_id AS "grantId",command_id AS "commandId",consumed_by AS "consumedBy",
            birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(to_jsonb(grant_row))) AS digest
            FROM birbcrew_ts.job_workflow_grants grant_row WHERE job_id=$1 ORDER BY grant_id`,[key.jobId])).rows);
        const priorApprovals=await approvals();
        const commandId=randomUUID();
        await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"resolveRecovery",
          cardId:card.cardId,version:card.version,operationId:original.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision,
          disposition:"authorize_new_publication",acknowledgePossibleDuplication:true,scopeArtifactId:saved.artifactId,scopeDigest:saved.scopeDigest,
          workflowApproval:offer.workflow.kind==="approval_required" ? {kind:"approve",scopeDigest:canonicalDigest(offer.workflow.scope)} : {kind:"not_required"}}}));
        const receipt=await f.store.transaction(db=>recovery.resolve(db,{...key,commandId}));assert.equal(receipt.outcome.kind,"applied");
        assert.deepEqual(await f.store.transaction(db=>recovery.resolve(db,{...key,commandId})),receipt);
        const currentApprovals=await approvals();
        assert.equal(currentApprovals.length,priorApprovals.length+(offer.workflow.kind==="approval_required" ? 1 : 0));
        for(const prior of priorApprovals)assert.ok(currentApprovals.some(current=>canonicalDigest(current)===canonicalDigest(prior)),"Prior workflow grants remain immutable");
        if(offer.workflow.kind==="approval_required")assert.equal(currentApprovals.filter(row=>row.commandId===commandId && row.consumedBy===offer.child.operationId).length,1,
          "Each applied publication consent consumes its own fresh workflow approval");
        const childKey={...key,operationId:offer.child.operationId};
        const retained=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:original.operationId}));
        assert.equal(retained.delivered,true);assert.equal(retained.state.kind,"uncertain");
        assert.equal((await f.store.transaction(db=>f.executions.acquireLinked(db,childKey))).kind,"parked");
        assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...key,commandId:pauseId}))).outcome.kind,"applied");
        const resumeId=randomUUID();
        await f.auth.within(f.actor.header,(db,actor)=>f.jobs.admit(db,actor,key.jobId,{commandId:resumeId,action:{kind:"resume"}}));
        assert.equal((await f.store.transaction(db=>commands.applyControl(db,{...key,commandId:resumeId}))).outcome.kind,"applied");
        if(scenario==="controller" && edge===1) {
          original=await runPublicationOwnerController({f,call,operationId:childKey.operationId});
          const execution=await f.store.transaction(db=>f.executions.get(db,key));assert.ok(execution);
          scope={...key,generation:execution.generation,workerId:execution.workerId};continue;
        }
        const request=await f.store.transaction(db=>consent.permissionRequest(db,childKey));
        const grant=brokerPublicationGrant.parse(await call({kind:"grant",request}));
        assert.deepEqual(brokerPublicationGrant.parse(await call({kind:"grant",request})),grant);
        await f.store.transaction(db=>consent.savePermission(db,{...childKey,grant}));
        const claim=await f.store.transaction(db=>f.executions.acquireLinked(db,childKey));
        assert.equal(claim.kind,"acquired");if(claim.kind!=="acquired")assert.fail();
        const execution=edge===0 ? await exercisePublicationOwnerControls({f,call,execution:claim.execution,stop:scenario==="stop"}) : claim.execution;
        if(!execution) {
          const retained=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:original.operationId}));
          assert.equal(retained.state.kind,"uncertain");assert.equal(f.requests(),modelRequests);completed=true;return;
        }
        scope={...key,generation:execution.generation,workerId:execution.workerId};
        const adoption=brokerPublicationOwnerAdoption.parse({version:2,kind:"publication_owner",...key,previousGeneration:scope.generation-1,
          adoptionId:execution.adoptionId,workerId:scope.workerId,child:offer.child,grantDigest:grant.grantDigest});
        const preparation=brokerWorkspacePreparation.parse(await call({kind:"adopt",adoption}));
        await f.store.transaction(db=>f.executions.recordBrokerWorkspace(db,{...scope,installationId:preparation.identity.installationId,preparation}));
        const start=await f.store.transaction(db=>operations.claimLinkedStart(db,{...childKey,generation:scope.generation}));
        assert.equal(start.kind,"start");
        const dispatch=operationEffectDispatch(start.operation);assert.equal(dispatch.backend,"broker");
        if(dispatch.backend!=="broker")assert.fail();
        original=brokerAttempt.parse(await call({kind:"launch",intent:brokerIntent.parse(dispatch.input),outcome:edge===0 ? "unknown" : "completed"}));
        if(edge===0)continue;
        const completion=operationEffectCompletion(start.operation,{backend:"broker",attempt:original});assert.ok(completion);
        const completedOperation=await f.store.transaction(db=>operations.completeEvidence(db,completion));
        await f.store.transaction(db=>linked.deliver(db,childKey));
        const retired=brokerAttempt.parse(await call({kind:"acknowledge",target:brokerTarget.strip().parse(original),resultDigest:canonicalDigest(completion.result)}));
        const acknowledgment=operationEffectRetirement(completedOperation,{backend:"broker",attempt:retired});assert.ok(acknowledgment);
        if(scenario==="cold") {
          await call({kind:"quiesce",scope:{jobId:key.jobId,generation:scope.generation}});
          const ancestor=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:ancestors[0]}));
          await assert.rejects(call({kind:"archive_ancestor",target:brokerTarget.strip().parse(ancestor),fault:"partial"}),
            error=>error instanceof Error && ["physical_start_unproven","broker_recovery_required"].includes(error.message));
        }
        await f.store.transaction(db=>operations.acknowledgeEffectResult(db,{ownerId:key.ownerId,observation:acknowledgment}));
        const settled=brokerCoverage.parse(await call({kind:"quiesce",scope:{jobId:key.jobId,generation:scope.generation}}));
        await release(settled,false);
      }
      if(scenario==="cold") {
        const leaf=brokerColdReceipt.parse(await call({kind:"archive_leaf",target:brokerTarget.strip().parse(original)}));
        assert.equal(leaf.version,1);assert.equal(leaf.attempt.phase.kind,"retired");
        for(const operationId of ancestors) {
          const before=await f.pool.query("SELECT to_jsonb(operation) AS value FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",[operationId]);
          const operation=await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId}));
          const target=brokerTarget.strip().parse(operation);
          if(operationId===ancestors[0]) {
            await call({kind:"begin_archive_ancestor",target});
            const restarted=z.strictObject({previousPid:z.int().positive(),previousManagerReaped:z.literal(true),reopenedSameJournal:z.literal(true)}).parse(await call({kind:"restart"}));
            assert.equal(restarted.previousManagerReaped,true);
          }
          const archived=brokerColdReceipt.parse(await call(operationId===ancestors[0] ? {kind:"resume_archive_ancestor",target} :
            {kind:"archive_ancestor",target,fault:"lost_reply"}));
          assert.equal(archived.version,2);assert.equal(archived.attempt.phase.kind,"uncertain");
          assert.deepEqual((await f.pool.query("SELECT to_jsonb(operation) AS value FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",[operationId])).rows,before.rows,
            "Physical retirement cannot rewrite the unknown journal outcome or its authorization");
        }
      }
      for(const operationId of ancestors) {
        const closed=brokerPublicationChainInspection.parse(await call({kind:"closed",target:brokerTarget.strip().parse(
          await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId})))}));
        assert.equal(closed.leaf.operationId,original.operationId);assert.equal(closed.ancestors.length,2);
        assert.equal((await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId}))).state.kind,"uncertain");
      }
      const model=await f.store.transaction(db=>f.executions.acquire(db,key));
      assert.equal(model.kind,"acquired");if(model.kind!=="acquired")assert.fail();
      assert.equal(model.execution.origin.kind,"model");
      scope={...key,generation:model.execution.generation,workerId:model.execution.workerId};
      const preparation=brokerWorkspacePreparation.parse(await call({kind:"adopt_model",adoption:{jobId:key.jobId,
        previousGeneration:scope.generation-1,adoptionId:model.execution.adoptionId}}));
      await f.store.transaction(db=>f.executions.recordBrokerWorkspace(db,{...scope,installationId:preparation.identity.installationId,preparation}));
      const parked=brokerCoverage.parse(await call({kind:"quiesce",scope:{jobId:key.jobId,generation:scope.generation}}));
      await release(parked,false);
      assert.equal(brokerPublicationChainInspection.parse(await call({kind:"closed",target:brokerTarget.strip().parse(
        await f.store.transaction(db=>operations.get(db,{ownerId:key.ownerId,operationId:ancestors[0]})))})).leaf.operationId,original.operationId);
      assert.equal(f.requests(),modelRequests,"Only owner commands advance an unknown publication chain");
      completed=true;
    },
  };
  return {physical,completed:()=>completed};
}
