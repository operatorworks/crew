import { brokerAttempt } from "../../src/service/job-broker-contract.ts";
import { brokerPrivateRegistry, brokerRegistryGrowthBytes } from "../../src/service/job-broker-history-contract.ts";
import { pushOriginalEvidence } from "../../src/service/job-publication-readback-contract.ts";
import { brokerPublicationGrant } from "../../src/service/job-publication-grant-contract.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { z } from "zod";
import { commandReceiptSchema, jobActionSchema, recoveryCardSchema } from "@birbcrew/client/contract";
import type { DeviceActor } from "../../src/service/device-auth.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { publicationRenewalEligible } from "../../src/service/job-publication-renewal-authority.ts";
import { publicationRenewalOriginal } from "../../src/service/job-publication-renewal.ts";
import { JobPublicationConsent, publicationConsentPreparation } from "../../src/service/job-publication-consent.ts";
import type { publicationRenewalScope } from "../../src/service/job-publication-renewal-contract.ts";
import { exercisePublicationNamedSQL } from "./job-publication-named-sql-fixture.ts";

/** Real owner command/card/event/child SQL around controlled closure material.
 * Every change is rolled back. This claims no physical authority. */
export async function exercisePublicationConsent(db:PoolClient,input:{scope:z.infer<typeof publicationRenewalScope>;artifactId:string;actor:DeviceActor}) {
  const {scope,artifactId,actor}=input,jobs=new JobStore(),key={ownerId:scope.ownerId,jobId:scope.jobId};
  const original=await new JobOperations().get(db,{ownerId:key.ownerId,operationId:scope.predecessorOperationId});
  const prepared=publicationRenewalOriginal.parse(original.prepared),stored=await new JobRecoveryScopes().get(db,{...key,artifactId});
  const job=await jobs.get(db,key.ownerId,key.jobId),before=canonicalDigest(original),cardId=randomUUID(),commandId=randomUUID();
  const card=recoveryCardSchema.parse({kind:"recovery",cardId,version:1,jobRevision:job.revision+1,operationId:original.operationId,
    evidenceDigest:canonicalDigest({evidence:{operation:original,verifiedResult:null,linkedScope:{artifactId,scopeDigest:stored.scopeDigest}},
      readback:{revision:scope.closed.readbackRevision,closure:scope.closed.closure,verified:null}}),
    attemptHandles:[`broker:${original.attemptId}`],partialEffect:"Controlled publication recovery review",terminationProven:true,
    dispositions:["authorize_new_publication","retain_uncertainty_and_stop"],linkedScope:stored.offer});
  const action=jobActionSchema.parse({kind:"resolveRecovery",cardId,version:card.version,operationId:original.operationId,evidenceDigest:card.evidenceDigest,
    jobRevision:card.jobRevision,disposition:"authorize_new_publication",acknowledgePossibleDuplication:true,scopeArtifactId:artifactId,scopeDigest:stored.scopeDigest,
    workflowApproval:scope.workflow.kind==="approval_required" ? {kind:"approve",scopeDigest:canonicalDigest(scope.workflow.scope)} : {kind:"not_required"}});
  await db.query("SAVEPOINT publication_consent_material");
  try {
    await db.query("INSERT INTO birbcrew_ts.job_cards(owner_id,job_id,card_id,version,body) VALUES($1,$2,$3,$4,$5)",[key.ownerId,key.jobId,cardId,card.version,codingJson.stringify(card)]);
    await jobs.append(db,key.ownerId,key.jobId,"system",{kind:"card",card});
    const admitted=await jobs.admit(db,actor,key.jobId,{commandId,action});
    const matches=async(override:unknown={})=>(await db.query(`SELECT birbcrew_ts.job_publication_consent_matches(original,artifact,
      jsonb_populate_record(NULL::birbcrew_ts.job_commands,to_jsonb(command)||$2::jsonb),card) AS matches
      FROM birbcrew_ts.job_operations original JOIN birbcrew_ts.job_commands command ON command.command_id=$1
      JOIN birbcrew_ts.job_cards card ON card.card_id=$3 JOIN birbcrew_ts.job_artifacts artifact ON artifact.artifact_id=$4
      WHERE original.operation_id=$5`,[commandId,override,cardId,artifactId,original.operationId])).rows[0].matches;
    assert.equal(await matches(),false,"An admitted decision is not applied consent");
    if(publicationRenewalEligible(original)) {
      await db.query("SAVEPOINT production_publication_consent");
      try {
        const recovery=new JobRecovery(),consent={...key,commandId};
        const applied=await recovery.resolve(db,consent);
        assert.equal(applied.outcome.kind,"applied");
        assert.deepEqual(await recovery.resolve(db,consent),applied);
        const child=await new JobOperations().get(db,{ownerId:key.ownerId,operationId:scope.child.operationId});
        assert.equal(child.generation,null); assert.equal(child.state.kind,"authorized");
        assert.equal(child.attemptId,scope.child.attemptId); assert.equal(child.origin.kind,"owner_linked");
        const retained=await new JobOperations().get(db,{ownerId:key.ownerId,operationId:original.operationId});
        assert.equal(retained.delivered,true); assert.deepEqual(retained.state,original.state);
        assert.equal((await jobs.get(db,key.ownerId,key.jobId)).desired,job.desired);
        assert.equal((await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1",[key.jobId])).rows[0].n,0);
        assert.deepEqual(await new JobPublicationConsent().authorize(db,{...consent,scopeArtifactId:artifactId,scopeDigest:stored.scopeDigest}),child);
        await exercisePublicationNamedSQL(db,{child,actor});
      } finally {
        await db.query("ROLLBACK TO SAVEPOINT production_publication_consent");
        await db.query("RELEASE SAVEPOINT production_publication_consent");
      }
      assert.equal(canonicalDigest(await new JobOperations().get(db,{ownerId:key.ownerId,operationId:original.operationId})),before);
      assert.equal((await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE operation_id=$1",[scope.child.operationId])).rowCount,0);
    }
    await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE card_id=$1",[cardId]);
    const event=await jobs.append(db,key.ownerId,key.jobId,"owner",{kind:"card_closed",cardId:card.cardId,version:card.version,resolution:"recovered"});
    const receipt=commandReceiptSchema.parse({...admitted,outcome:{kind:"applied",eventSequence:event.sequence}});
    await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$2 WHERE command_id=$1",[commandId,receipt]);
    assert.equal(await matches(),true);
    await db.query("SAVEPOINT not_a_closed_publication_chain");
    await assert.rejects(db.query("SELECT birbcrew_ts.inspect_job_publication_chain($1)",[scope.closed.original]),{code:"55000"},
      "Applied consent data cannot substitute for a full successful child ACK");
    await db.query("ROLLBACK TO SAVEPOINT not_a_closed_publication_chain");
    await db.query("RELEASE SAVEPOINT not_a_closed_publication_chain");

    if(!publicationRenewalEligible(original))await assert.rejects(new JobPublicationConsent().authorize(db,{...key,commandId,scopeArtifactId:artifactId,scopeDigest:stored.scopeDigest}),
      {code:"operation_conflict"},"A pre-policy unknown remains ineligible for NEW even with applied consent data");
    const derived=publicationConsentPreparation({original:prepared,scope,action,receipt});
    assert.equal(derived.prepared.recipe.plan.operationId,scope.child.operationId);
    for(const changed of [{...action,acknowledgePossibleDuplication:false},{...action,scopeDigest:"0".repeat(64)},
      {...action,workflowApproval:scope.workflow.kind==="approval_required" ? {kind:"not_required"} : {kind:"approve",scopeDigest:"0".repeat(64)}}]) {
      const rebound={...receipt,payloadDigest:canonicalDigest(changed)};
      assert.equal(await matches({payload:changed,receipt:rebound}),false);
      assert.throws(()=>publicationConsentPreparation({original:prepared,scope,action:changed,receipt:rebound}));
    }
    assert.equal(await matches({receipt:{...receipt,outcome:{kind:"applied",eventSequence:admitted.admissionSequence}}}),false);
    assert.equal(await matches({device_id:randomUUID()}),false);
    const child={operation_id:scope.child.operationId,attempt_id:scope.child.attemptId,native_call_id:null,origin_kind:"owner_linked",
      owner_command_id:commandId,parent_operation_id:original.operationId,scope_artifact_id:artifactId,scope_digest:stored.scopeDigest,cleanup_digest:scope.cleanupDigest,
      generation:null,state:{kind:"authorized"},prepared_json:canonical(derived.prepared),prepared_digest:canonicalDigest(derived.prepared),delivered_at:null};
    const childMatches=async(override:unknown={})=>(await db.query(`SELECT birbcrew_ts.job_publication_child_material_matches(original,
      jsonb_populate_record(NULL::birbcrew_ts.job_operations,to_jsonb(original)||$2::jsonb||$3::jsonb),$4,command) AS matches
      FROM birbcrew_ts.job_operations original JOIN birbcrew_ts.job_commands command ON command.command_id=$1 WHERE original.operation_id=$5`,
      [commandId,child,override,scope,original.operationId])).rows[0].matches;
    if(derived.grant.kind==="new_workflow_grant") {
      assert.equal(await childMatches(),false,"A new workflow needs its fresh consumed grant");
      const grant=derived.grant;
      await db.query(`INSERT INTO birbcrew_ts.job_workflow_grants(grant_id,owner_id,job_id,card_id,command_id,device_id,source_event_sequence,scope,scope_digest,receipt_digest)
        VALUES($1,$2,$3,$1,$4,$5,$6,$7,$8,$9)`,[grant.grantId,key.ownerId,key.jobId,grant.commandId,grant.deviceId,grant.sourceEventSequence,grant.scope,grant.scopeDigest,grant.receiptDigest]);
      await db.query("UPDATE birbcrew_ts.job_workflow_grants SET consumed_by=$2 WHERE grant_id=$1",[grant.grantId,scope.child.operationId]);
    }
    assert.equal(await childMatches(),true,"SQL independently agrees on the exact fresh child material");
    const grantData=brokerPublicationGrant.parse((await db.query(`SELECT birbcrew_ts.job_publication_expected_grant(original,
      jsonb_populate_record(NULL::birbcrew_ts.job_operations,to_jsonb(original)||$2::jsonb),artifact,command) AS grant
      FROM birbcrew_ts.job_operations original JOIN birbcrew_ts.job_commands command ON command.command_id=$1
      JOIN birbcrew_ts.job_artifacts artifact ON artifact.artifact_id=$3 WHERE original.operation_id=$4`,
      [commandId,child,artifactId,original.operationId])).rows[0].grant);
    assert.equal(grantData.preparedDigest,canonicalDigest(derived.prepared));
    assert.equal(grantData.closedScopeDigest,canonicalDigest(scope.root));
    assert.equal(grantData.consentDigest,canonicalDigest({commandId,payloadDigest:receipt.payloadDigest,receiptDigest:canonicalDigest(receipt),eventSequence:event.sequence}));
    await db.query("SAVEPOINT no_named_publication_slot");
    await assert.rejects(db.query(`SELECT birbcrew_ts.require_job_publication_named_preparation(
      jsonb_populate_record(NULL::birbcrew_ts.job_operations,to_jsonb(original)||$2::jsonb),$3)
      FROM birbcrew_ts.job_operations original WHERE operation_id=$1`,[original.operationId,child,scope.closed.original.generation+1]),{code:"23514"},
      "Reviewed and applied material cannot substitute for the actual named execution and workspace");
    await db.query("ROLLBACK TO SAVEPOINT no_named_publication_slot");await db.query("RELEASE SAVEPOINT no_named_publication_slot");
    assert.equal((await db.query(`SELECT birbcrew_ts.job_publication_owner_origin(jsonb_populate_record(NULL::birbcrew_ts.job_operations,
      to_jsonb(original)||$2::jsonb)) AS owner FROM birbcrew_ts.job_operations original WHERE operation_id=$1`,
      [original.operationId,{...child,generation:scope.closed.original.generation+1,physical_start_nonce:"f".repeat(64)}])).rows[0].owner,false);

    const evidence=pushOriginalEvidence.parse(codingJson.read((await db.query("SELECT push_readback->'original' AS value FROM birbcrew_ts.job_operations WHERE operation_id=$1",[original.operationId])).rows[0].value));
    const rootOriginal=brokerAttempt.parse({...evidence.target,prepared,publicationGrant:grantData,phase:{kind:"uncertain",reason:"result_unproven",
      launch:{kind:"spent",handle:evidence.handle,start:evidence.start},death:evidence.death,...(evidence.exit.kind==="unobserved" ? {} : {closeObservation:evidence.exit})}});
    const current=brokerPrivateRegistry.parse({version:2,revision:1,...grantData.identity,jobs:[{jobId:key.jobId,generation:evidence.target.generation,
      adoptionId:randomUUID(),phase:"quiesced"}],attempts:[rootOriginal],retiring:[]});
    const maximum=brokerPrivateRegistry.parse({...current,jobs:[{...current.jobs[0],generation:Number.MAX_SAFE_INTEGER,phase:"quiescing",
      readAdmission:{sealedThrough:Number.MAX_SAFE_INTEGER,revision:Number.MAX_SAFE_INTEGER,pending:false},
      publicationOwner:{version:2,kind:"publication_owner",ownerId:key.ownerId,workerId:randomUUID(),child:scope.child,grantDigest:grantData.grantDigest}}]});
    assert.ok(Buffer.byteLength(JSON.stringify(maximum))+brokerRegistryGrowthBytes(maximum)<=
      Buffer.byteLength(JSON.stringify(current))+brokerRegistryGrowthBytes(current),"The retained grant reserves its largest future control/adoption header without raising capacity");


    for(const override of [{operation_id:randomUUID()},{attempt_id:randomUUID()},{parent_operation_id:randomUUID()},
      {input_digest:"0".repeat(64)},{input:{kind:"push_commit",commitId:randomUUID()}},{cleanup_digest:"0".repeat(64)}])assert.equal(await childMatches(override),false);
    const changed={...derived.prepared,recipe:{...derived.prepared.recipe,plan:{...derived.prepared.recipe.plan,operationId:randomUUID()}}};
    assert.equal(await childMatches({prepared_json:canonical(changed),prepared_digest:canonicalDigest(changed)}),false);
    if(prepared.kind==="push_commit" && prepared.workflow.kind==="approved") {
      const replayed={...derived.prepared,workflow:prepared.workflow};
      assert.equal(await childMatches({prepared_json:canonical(replayed),prepared_digest:canonicalDigest(replayed)}),false);
    }
    assert.equal(canonicalDigest(await new JobOperations().get(db,{ownerId:key.ownerId,operationId:original.operationId})),before);
    assert.equal((await db.query("SELECT 1 FROM birbcrew_ts.job_operations WHERE operation_id=$1",[scope.child.operationId])).rowCount,0);
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT publication_consent_material");
    await db.query("RELEASE SAVEPOINT publication_consent_material");
  }
}
