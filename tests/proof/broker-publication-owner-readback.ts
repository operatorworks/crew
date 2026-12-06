import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { DeviceActor } from "../../src/service/device-auth.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobOperations, type JobOperation } from "../../src/service/job-operations.ts";
import { pushReadbackJournal, verifiedPushReadReceipt, pushReadPermissionTarget, pushReadStartDecision, pushReconciledCompletion, reconciledPushResult, publicationReadbackCompletion } from "../../src/service/job-publication-readback-contract.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobStore } from "../../src/service/job-store.ts";
import type { z } from "zod";

/** SQL/domain validation: the original and permission are actual. The separate
 * read handle/result are controlled, with every resulting SQL change rolled
 * back. No read process or Root read receipt is created. */
export async function exercisePublicationOwnerReadback(db:PoolClient,actor:DeviceActor,operation:JobOperation,window:z.infer<typeof pushReadbackJournal>) {
  assert.equal(operation.origin.kind,"owner_linked");assert.equal(operation.kind,"push_commit");
  if(operation.generation===null)assert.fail("Readback requires the assigned original attempt");
  const permission=window.probes[0]?.permission;assert.ok(permission);
  const original=window.original,nonce=canonicalDigest({probeId:permission.probeId,kind:"controlled_readback_validation"});
  const supervisor={...original.handle.supervisor,pid:original.handle.supervisor.pid+1000},worker={...original.handle.worker,pid:original.handle.worker.pid+1000};
  const handle={...original.handle,attemptId:permission.probeId,nonce,supervisor,worker,views:{...original.handle.views,mode:"read_only"}};
  const {evidenceDigest:_,...previousDeath}=original.death;
  const death={...previousDeath,attemptId:permission.probeId,observedAt:new Date().toISOString(),observedProcesses:[supervisor,worker]};
  const read=verifiedPushReadReceipt.parse({version:1,permission,handle,
    start:{...pushReadPermissionTarget(permission),version:1,installationId:permission.installationId,instanceId:permission.instanceId,
      nonce,readEpoch:permission.readEpoch,installationReadEpoch:permission.installationReadEpoch,claimedAt:new Date().toISOString()},
    exit:{kind:"exit",code:0},death:{...death,evidenceDigest:canonicalDigest(death)},outputDigest:"f".repeat(64),
    observation:{kind:"verified",target:permission.plan.target,ref:`refs/heads/codex/crew-${operation.jobId}`}});
  const completion=pushReconciledCompletion.parse({kind:"completed",version:3,target:original.target,result:reconciledPushResult(read),
    evidence:{backend:"broker",kind:"push_readback",original,read}});
  const operations=new JobOperations();
  assert.doesNotThrow(()=>operations.validateCompletionEvidence({...operation,origin:{kind:"native",nativeCallId:"controlled-readback-validation"}},completion));
  assert.doesNotThrow(()=>operations.validateCompletionEvidence(operation,completion),"An exact owner publication can retain a verified late result without another write");
  assert.throws(()=>operations.validateCompletionEvidence(operation,{...completion,evidence:{...completion.evidence,
    read:{...read,permission:{...permission,workspaceLeaseDigest:"0".repeat(64)}}}}));
  const key={ownerId:operation.ownerId,jobId:operation.jobId},target={...key,operationId:operation.operationId};
  await db.query("SAVEPOINT publication_owner_verified_readback");
  try {
    const decision=pushReadStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_push_read($1) AS value",
      [{...pushReadPermissionTarget(permission),installationId:permission.installationId,instanceId:permission.instanceId,nonce}])).rows[0].value);
    assert.equal(decision.kind,"claimed");
    const observed=verifiedPushReadReceipt.parse({...read,start:decision.receipt});
    const journal=await operations.recordPushReadback(db,{...target,terminal:{kind:"read",receipt:observed}});
    const selected=publicationReadbackCompletion(journal,observed);assert.ok(selected);
    await new JobRecoveryResults().record(db,{...key,observation:selected});
    const recovery=new JobRecovery(),jobs=new JobStore(),card=await recovery.open(db,key);assert.ok(card);
    assert.ok(card.dispositions.includes("adopt_verified_result"));assert.equal(card.dispositions.includes("authorize_new_publication"),false);
    const commandId=randomUUID();
    await jobs.admit(db,actor,key.jobId,{commandId,action:{kind:"resolveRecovery",cardId:card.cardId,version:card.version,
      operationId:operation.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision,
      disposition:"adopt_verified_result",acknowledgePossibleDuplication:false}});
    assert.equal((await recovery.resolve(db,{...key,commandId})).outcome.kind,"applied");
    const adopted=await operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId});
    assert.equal(adopted.origin.kind,"owner_linked");assert.equal(adopted.delivered,true);
    assert.equal(adopted.state.kind,"completed");if(adopted.state.kind!=="completed" || !("version" in adopted.state))assert.fail();
    assert.equal(adopted.state.version,3);
    assert.equal((await db.query("SELECT birbcrew_ts.job_has_holding_operation($1) AS holding",[key.jobId])).rows[0].holding,true,
      "A controlled logical readback cannot replace the missing full Root ACK");
  } finally {await db.query("ROLLBACK TO SAVEPOINT publication_owner_verified_readback");await db.query("RELEASE SAVEPOINT publication_owner_verified_readback");}
  assert.equal(canonicalDigest(await operations.get(db,{ownerId:key.ownerId,operationId:operation.operationId})),canonicalDigest(operation));
}
