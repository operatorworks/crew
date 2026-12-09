import assert from "node:assert/strict";
import type { DeviceActor } from "../../src/service/device-auth.ts";
import { exercisePublicationConsent } from "./job-publication-consent-fixture.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { z } from "zod";
import { publicationRenewalClosedReads, publicationRenewalScope } from "../../src/service/job-publication-renewal-contract.ts";
import type { brokerRegistryIdentity } from "../../src/service/job-broker-process-contract.ts";
import { publicationRenewalReview } from "../../src/service/job-publication-renewal-review.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { brokerEffectCompletion } from "../../src/service/job-broker-completion-contract.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { publicationRenewalEligible } from "../../src/service/job-publication-renewal-authority.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { githubPublicationBody } from "../../src/service/job-github-contract.ts";
import { publicationRenewalOriginal, publicationRenewalChild, publicationRenewalMaterial,
  publicationRenewalAnchor, preparePublicationRenewal, preparePublicationRenewalOffer } from "../../src/service/job-publication-renewal.ts";

/** Exercise pure review derivation against an actually prepared native write.
 * Fresh approval values below are controlled metadata, not a SQL grant or NEW
 * permission. No derived child is inserted, authorized or dispatched here. */
export async function exercisePublicationRenewalMaterial(db: PoolClient, original: z.infer<typeof publicationRenewalOriginal>) {
  const producer = original.source.commit.producer;
  const sourceGeneration = Math.max(producer.generation,original.source.remoteBase.producer.generation,
    original.source.baseline.tree.producer.generation,original.source.baseline.kind === "push" ? original.source.baseline.publication.producer.generation : 0);
  const history = (await db.query(`SELECT birbcrew_ts.job_publication_history($1,$2,$3,$4,$5) AS source`,
    [producer.ownerId,producer.jobId,sourceGeneration,producer.operationId,
      original.kind === "push_commit" ? original.recipe.plan.operationId : null])).rows[0];
  assert.deepEqual(history.source,original.source);
  if (original.kind !== "push_commit") {
    const savedSource = (await db.query(`SELECT birbcrew_ts.job_publication_renewal_source($1,$2) AS source`,
      [producer.ownerId,original.recipe.plan.operationId])).rows[0];
    assert.deepEqual(savedSource.source,original.source);
    const context = (await db.query(`SELECT birbcrew_ts.job_publication_renewal_context($1,$2) AS context`,
      [producer.ownerId,original.recipe.plan.operationId])).rows[0].context;
    assert.equal(canonicalDigest(context),original.observation.contextDigest);

  }
  const commitId = original.source.commit.producer.operationId;
  await db.query(`SELECT birbcrew_ts.require_commit_material(operation)
    FROM birbcrew_ts.job_operations operation WHERE operation_id=$1 AND owner_id=$2 AND job_id=$3`,
    [commitId,original.source.commit.producer.ownerId,original.source.commit.producer.jobId]);
  const { rows: [authority] } = await db.query(`SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_executions execution
    WHERE execution.owner_id=operation.owner_id AND execution.job_id=operation.job_id AND execution.generation=operation.generation
    AND execution.state->>'kind'='active') AS active FROM birbcrew_ts.job_operations operation WHERE operation_id=$1`,[commitId]);
  assert.ok(authority);
  if (!authority.active) {
    await db.query("SAVEPOINT ordinary_commit_authority");
    await assert.rejects(db.query(`SELECT birbcrew_ts.require_commit_preparation(operation)
      FROM birbcrew_ts.job_operations operation WHERE operation_id=$1`,[commitId]), /active workspace authority/);
    await db.query("ROLLBACK TO SAVEPOINT ordinary_commit_authority");
    await db.query("RELEASE SAVEPOINT ordinary_commit_authority");
  }
  const before = canonicalDigest(original), child = publicationRenewalChild.parse({ operationId: randomUUID(), attemptId: randomUUID() });
  const material = publicationRenewalMaterial({ original, child });
  assert.equal(material.kind, original.kind); assert.equal(material.version, original.version);
  assert.equal(material.recipe.plan.operationId, child.operationId);
  assert.deepEqual(material.source, original.source);
  assert.equal(material.workspaceLeaseDigest, original.workspaceLeaseDigest);
  assert.ok(Buffer.byteLength(JSON.stringify(material)) <= Buffer.byteLength(JSON.stringify(original)) + 32);
  assert.throws(() => publicationRenewalMaterial({ original, child: { ...child, operationId: original.recipe.plan.operationId } }), /identity_conflict/);
  assert.throws(() => publicationRenewalMaterial({ original, child: { ...child, attemptId: original.recipe.plan.operationId } }), /identity_conflict/);
  assert.throws(() => publicationRenewalMaterial({ original,
    child: publicationRenewalChild.parse({ ...child, operationId: original.recipe.plan.operationId.toUpperCase() }) }), /identity_conflict/);

  let prepared: z.infer<typeof publicationRenewalOriginal>;
  switch (original.kind) {
    case "push_commit": {
      const workflow = original.workflow.kind === "approved"
        ? { ...original.workflow, grantId: randomUUID(), commandId: randomUUID(), receiptDigest: "a".repeat(64) }
        : original.workflow;
      prepared = preparePublicationRenewal({ kind: "push_commit", original, child, workflow });
      if (original.workflow.kind === "approved") {
        const previous = original.workflow; assert.ok(workflow.kind === "approved");
        for (const changed of [previous, { ...previous, commandId: workflow.commandId },
          { ...previous, grantId: workflow.grantId },
          { ...workflow, scope: { ...workflow.scope, comparisonDigest: "0".repeat(64) } }]) {
          assert.throws(() => preparePublicationRenewal({ kind: "push_commit", original, child, workflow: changed }), /workflow_conflict/);
        }
        assert.ok(prepared.kind === "push_commit" && prepared.workflow.kind === "approved");
        assert.notEqual(prepared.workflow.grantId, previous.grantId);
        assert.notEqual(prepared.workflow.commandId, previous.commandId);
        assert.deepEqual(prepared.workflow.scope, previous.scope);
      }
      break;
    }
    case "create_draft_pr": prepared = preparePublicationRenewal({ kind: original.kind, original, child }); break;
    case "reply_to_pr": prepared = preparePublicationRenewal({ kind: original.kind, original, child }); break;
    default: { const exhaustive: never = original; return exhaustive; }
  }
  assert.equal(prepared.recipe.plan.operationId, child.operationId);
  assert.equal(publicationRenewalAnchor(prepared), publicationRenewalAnchor(original));
  const next = publicationRenewalChild.parse({ operationId: randomUUID(), attemptId: randomUUID() });
  const later = publicationRenewalMaterial({ original: prepared, child: next });
  assert.notEqual(canonicalDigest(later), canonicalDigest(material));
  assert.deepEqual(later.source, original.source);
  assert.notEqual(publicationRenewalAnchor(publicationRenewalOriginal.parse({ ...original, descriptorDigest: "0".repeat(64) })),
    publicationRenewalAnchor(original));
  if (prepared.kind !== "push_commit") {
    assert.ok(material.kind !== "push_commit" && later.kind !== "push_commit");
    const expected = `${prepared.recipe.plan.text}\n\n<!-- crew-job:${prepared.recipe.plan.jobId} crew-operation:${child.operationId} -->`;
    assert.equal(githubPublicationBody(material.recipe.plan), expected);
    assert.notEqual(githubPublicationBody(later.recipe.plan), expected);
    const changed = publicationRenewalOriginal.parse({ ...prepared, recipe: { ...prepared.recipe, plan: { ...prepared.recipe.plan, text: "Changed literal body" } } });
    assert.notEqual(publicationRenewalAnchor(changed), publicationRenewalAnchor(original));
  }
  const sql = (await db.query(`SELECT birbcrew_ts.job_publication_renewal_material($1,$2) AS material,
    birbcrew_ts.job_publication_renewal_anchor($1) AS anchor,
    birbcrew_ts.job_publication_renewal_anchor($3) AS child_anchor,
    birbcrew_ts.job_publication_renewal_projection($3) AS child_material`, [original,child.operationId,prepared])).rows[0];
  assert.deepEqual(sql.material,material); assert.deepEqual(sql.child_material,material);
  assert.equal(sql.anchor,publicationRenewalAnchor(original)); assert.equal(sql.child_anchor,sql.anchor);
  const invalid = (await db.query(`SELECT birbcrew_ts.job_publication_renewal_material($1,$2) AS same_identity,
    birbcrew_ts.job_publication_renewal_projection($3) AS extra_key`,[original,original.recipe.plan.operationId,{...original,unexpected:true}])).rows[0];
  assert.deepEqual(invalid,{same_identity:null,extra_key:null});
  assert.equal(canonicalDigest(original), before);
}


/** Controlled Root scope pins exercise data derivation only. They are not
 * physical no-writer qualification, committed consent or launch authority. */
export function exercisePublicationRenewalOffer(input: { original: z.infer<typeof publicationRenewalOriginal>;
  closed: z.infer<typeof publicationRenewalClosedReads>; identity: z.infer<typeof brokerRegistryIdentity> }) {
  const { original,closed,identity } = input, child = publicationRenewalChild.parse({ operationId: randomUUID(), attemptId: randomUUID() });
  const root = { version: 1, identity, original: closed.original, originalEvidenceDigest: closed.originalEvidenceDigest,
    closureDigest: canonicalDigest(closed), readerClosureDigest: "b".repeat(64), workspaceLeaseDigest: original.workspaceLeaseDigest, noWritersDigest: "c".repeat(64) };
  const scope = preparePublicationRenewalOffer({ original,child,closed,root });
  assert.equal(scope.source.semanticMaterialDigest,canonicalDigest(publicationRenewalMaterial({ original,child })));
  assert.equal(scope.source.contentAnchor,publicationRenewalAnchor(original));
  assert.equal(scope.workflow.kind,original.kind === "push_commit" && original.workflow.kind === "approved" ? "approval_required" : "not_required");
  assert.ok(Buffer.byteLength(JSON.stringify(scope)) < 64*1024);
  for (const id of [closed.original.operationId,closed.original.attemptId]) for (const key of ["operationId","attemptId"]) {
    assert.equal(publicationRenewalScope.safeParse({ ...scope, child: { ...child,[key]:id } }).success,false);
  }
  assert.throws(() => preparePublicationRenewalOffer({ original,child,closed,root:{ ...root,closureDigest:"d".repeat(64) } }));
  assert.throws(() => preparePublicationRenewalOffer({ original:{ ...original,descriptorDigest:"d".repeat(64) },child,closed,root }),/original_conflict/);
  const next = preparePublicationRenewalOffer({ original,child:{ ...child,attemptId:randomUUID() },closed,root });
  assert.notEqual(canonicalDigest(next),canonicalDigest(scope));
  assert.equal(next.source.semanticMaterialDigest,scope.source.semanticMaterialDigest);
  return scope;
}


export async function exercisePublicationRenewalReview(db: PoolClient, original: z.infer<typeof publicationRenewalOriginal>, scope: z.infer<typeof publicationRenewalScope>) {
  const observation = original.kind === "push_commit" ? null : codingJson.read((await db.query("SELECT state FROM birbcrew_ts.job_operations WHERE operation_id=$1",
    [original.observation.producer.operationId])).rows[0].state);
  const review = publicationRenewalReview({ original,scope,observation });
  assert.equal(review.newOperationId,scope.child.operationId); assert.equal(review.commitMessage,original.source.commit.plan.message);
  assert.equal(review.tests.length,original.source.commit.qualification.reports.length);
  assert.equal(review.publication.kind,original.kind);
  if (original.kind === "push_commit") {
    assert.ok(review.publication.kind === "push_commit"); assert.equal(review.publication.target,original.recipe.plan.target.hex);
  } else {
    assert.ok(review.publication.kind !== "push_commit");
    assert.equal(review.publication.postedBody,githubPublicationBody({ ...original.recipe.plan,operationId:scope.child.operationId }));
    assert.throws(() => publicationRenewalReview({ original,scope,observation:null }));
    const completed = brokerEffectCompletion.parse(observation);
    assert.throws(() => publicationRenewalReview({ original,scope,observation:{ ...completed,result:{ ...completed.result,text:"Changed" } } }));
  }
  assert.throws(() => publicationRenewalReview({ original,scope:{ ...scope,source:{ ...scope.source,semanticMaterialDigest:"0".repeat(64) } },observation }),/review_conflict/);
}


/** Controlled closure data exercises immutable reads and logical consent.
 * Physical closure and Root launch authority have separate qualification. */
export async function exercisePublicationRenewalScopeRead(db: PoolClient, scope: z.infer<typeof publicationRenewalScope>, actor:DeviceActor) {
  const scopes=new JobRecoveryScopes(),operations=new JobOperations(),operation=await operations.get(db,{ownerId:scope.ownerId,operationId:scope.predecessorOperationId});
  if(!publicationRenewalEligible(operation))await assert.rejects(scopes.recordPublication(db,scope),{code:"operation_conflict"});
  const lineage=(await db.query("SELECT * FROM birbcrew_ts.job_publication_lineage($1,$2)",[scope.ownerId,scope.predecessorOperationId])).rows[0];
  assert.deepEqual(lineage,{root_operation_id:operation.operationId,leaf_operation_id:operation.operationId,members:[operation.operationId],settled:false});
  const matches=async(value:unknown)=>(await db.query("SELECT birbcrew_ts.job_publication_renewal_scope_matches(operation,$2) AS matches FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",
    [scope.predecessorOperationId,value])).rows[0].matches;
  assert.equal(await matches(scope),true,"Node review derivation and independent SQL material equality agree");
  for(const changed of [{...scope,child:{...scope.child,operationId:randomUUID()}},{...scope,child:{...scope.child,attemptId:scope.predecessorOperationId}},
    {...scope,source:{...scope.source,semanticMaterialDigest:"0".repeat(64)}},{...scope,root:{...scope.root,closureDigest:"0".repeat(64)}},
    {...scope,workflow:{kind:"approval_required",scope:{}}},{...scope,extra:true}])assert.equal(await matches(changed),false);
  const artifactId=randomUUID();
  await db.query("INSERT INTO birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id,body) VALUES($1,$2,$3,$4)",[scope.ownerId,scope.jobId,artifactId,codingJson.stringify(scope)]);
  const loaded=await scopes.get(db,{ownerId:scope.ownerId,jobId:scope.jobId,artifactId});
  assert.deepEqual(loaded.body,scope); assert.equal(loaded.scopeDigest,canonicalDigest(scope));
  assert.equal(loaded.artifact.kind,"publication_recovery_scope");
  if(loaded.artifact.kind!=="publication_recovery_scope")assert.fail();
  assert.equal(loaded.artifact.review.newOperationId,scope.child.operationId);
  await exercisePublicationConsent(db,{scope,artifactId,actor});
  if(!publicationRenewalEligible(operation))assert.equal(await scopes.current(db,operation),null);
  assert.deepEqual(await operations.get(db,{ownerId:scope.ownerId,operationId:scope.predecessorOperationId}),operation);
}
