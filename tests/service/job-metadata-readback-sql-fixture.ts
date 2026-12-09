import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import assert from "node:assert/strict";
import { publicationRenewalClosedReads } from "../../src/service/job-publication-renewal-contract.ts";
import { exercisePublicationRenewalOffer, exercisePublicationRenewalReview, exercisePublicationRenewalScopeRead } from "./job-publication-renewal-fixture.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PoolClient } from "pg";
import type { z } from "zod";
import { operationIdSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { brokerAttempt } from "../../src/service/job-broker-contract.ts";
import { effectsCleanup } from "../../src/service/job-effects-contract.ts";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { JobController } from "../../src/service/job-activities.ts";
import type { JobEffects } from "../../src/service/job-effects.ts";
import { brokerApiReplies } from "../../src/service/job-broker-api-contract.ts";
import { brokerPushReadProbe } from "../../src/service/job-broker-read-state-contract.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { operationEffectCompletion } from "../../src/service/job-operation-effects.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { metadataReadbackJournal, metadataReadReceipt, publicationReadbackCompletion, metadataReconciledRetirement,
  pushReadPermissionTarget, pushReadStartDecision, publicationReadJournalProbe, metadataReadPermission, metadataReadbackPolicy, pushReadbackPolicy } from "../../src/service/job-publication-readback-contract.ts";
import { githubCompactPullFor, githubCompactCommentFor } from "../../src/service/job-github-contract.ts";
import type { brokerWorkerFacts } from "../../src/service/job-broker-facts.ts";
import type { ownedGitHubFixture } from "./job-github-fixture.ts";
import type { modelFixture } from "./job-model-fixtures.ts";
import { controlledCleanup, controlledEffects } from "./job-effects-fixture.ts";

type Fixture = Awaited<ReturnType<typeof modelFixture>>;

/** Actual journal/control SQL and gh inspection inside a rolled-back preview.
 * Original and reader process/death metadata is controlled. This deliberately
 * does not qualify independent reader COMMIT or physical POST interruption. */
export async function exerciseMetadataReadbackJournal(db:PoolClient,input:{f:Fixture;scope:Fixture["scope"];retained:z.infer<typeof brokerAttempt>;
  github:Pick<Awaited<ReturnType<typeof ownedGitHubFixture>>["api"],"inspectDraft"|"inspectComment">}) {
  const {f,scope,retained:normal,github}=input;
  assert.ok(normal.phase.kind === "completed");
  const { evidenceDigest: _normalDigest, ...normalDeath } = normal.phase.death;
  const maximumDeath = { ...normalDeath, observedProcesses: [normal.phase.handle.supervisor, normal.phase.handle.worker,
    ...Array.from({ length: 126 }, (_, index) => ({ bootId: normalDeath.bootId, pid: 4194304-index, birth: "9".repeat(20) }))] };
  const retained = brokerAttempt.parse({ ...normal, phase: { ...normal.phase, death: { ...maximumDeath, evidenceDigest: canonicalDigest(maximumDeath) } } });
  const jobKey={ownerId:scope.ownerId,jobId:scope.jobId},key={...jobKey,operationId:retained.operationId},journal=new JobOperations();
  assert.equal(retained.prepared.version,4);assert.equal(retained.phase.kind,"completed");
  if(retained.prepared.version!==4 || retained.prepared.kind==="read_publication_state" || retained.phase.kind!=="completed")assert.fail();
  const phase=retained.phase,recipe=retained.prepared.recipe;
  let facts:Extract<z.infer<typeof brokerWorkerFacts>,{kind:"publication_draft"|"publication_reply"}>;
  if(recipe.kind==="publication_draft") {
    const observed=await github.inspectDraft(recipe.plan);assert.equal(observed.kind,"verified");if(observed.kind!=="verified")assert.fail();
    facts={kind:"publication_draft",pull:githubCompactPullFor(observed.pull)} as const;
  } else {
    const observed=await github.inspectComment(recipe.plan);assert.equal(observed.kind,"verified");if(observed.kind!=="verified")assert.fail();
    facts={kind:"publication_reply",comment:githubCompactCommentFor(observed.comment)} as const;
  }
  await db.query("SAVEPOINT metadata_readback_preview");
  async function refused(sql:string,parameters:unknown[]) {
    await db.query("SAVEPOINT metadata_rejected");
    try {await assert.rejects(db.query(sql,parameters),error=>error instanceof Error && "code" in error && error.code==="23514");}
    finally {await db.query("ROLLBACK TO SAVEPOINT metadata_rejected");await db.query("RELEASE SAVEPOINT metadata_rejected");}
  }
  try {
    await journal.markUncertain(db,{...jobKey,generation:scope.generation,operationId:retained.operationId,attemptId:retained.attemptId,reason:"lost_reply"});
    const uncertain=brokerAttempt.parse({...retained,phase:{kind:"uncertain",launch:{kind:"spent",handle:phase.handle,start:phase.start},
      death:phase.death,reason:"result_unproven",closeObservation:{kind:"signal",signal:9}}});
    const job=await f.jobs.get(db,key.ownerId,key.jobId);
    await f.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,work:"blocked",execution:{kind:"recovery_required",operationId:operationIdSchema.parse(key.operationId)}});
    const execution=await f.executions.get(db,jobKey);assert.ok(execution);
    const {evidenceDigest:_digest,...cleanupBody}=controlledCleanup({installationId:phase.start.installationId,jobId:key.jobId,generation:scope.generation,adoptionId:execution.adoptionId});
    cleanupBody.coverage.identity.broker.instanceId=phase.start.instanceId;cleanupBody.coverage.broker.registry.instanceId=phase.start.instanceId;
    cleanupBody.coverage.broker.registry.attempts=[uncertain];
    cleanupBody.coverage.broker.scopes=[{attemptId:retained.attemptId,cgroupInode:phase.handle.cgroupInode,populated:false,pids:[]}];
    const cleanup=effectsCleanup.parse({...cleanupBody,evidenceDigest:canonicalDigest(cleanupBody)}),termination={...f.proof,workerId:scope.workerId};
    await f.executions.prepareRelease(db,{...scope,termination,cleanup:{installationId:phase.start.installationId,effects:cleanup}});
    await f.executions.release(db,{...scope,termination,installationId:phase.start.installationId,effects:cleanup});
    const context = (await db.query("SELECT birbcrew_ts.job_publication_renewal_context($1,$2) AS context",[key.ownerId,key.operationId])).rows[0].context;
    assert.equal(canonicalDigest(context),retained.prepared.observation.contextDigest);
    await db.query("SAVEPOINT metadata_active_authority");
    await assert.rejects(db.query(`SELECT birbcrew_ts.require_metadata_preparation(operation)
      FROM birbcrew_ts.job_operations operation WHERE operation_id=$1`,[key.operationId]), /current repository and workspace authority/);
    await db.query("ROLLBACK TO SAVEPOINT metadata_active_authority");
    await db.query("RELEASE SAVEPOINT metadata_active_authority");

    const evidence = new JobRecoveryResults(), originalOperation = await journal.get(db,{ownerId:key.ownerId,operationId:key.operationId});
    const originalCard = await new JobRecovery().open(db,jobKey); assert.ok(originalCard);
    const reserved=metadataReadbackJournal.parse(await journal.advancePushReadback(db,key)),first=reserved.probes[0];assert.equal(first?.kind,"reserved");assert.ok(first);
    assert.equal(first.permission.version,2);if(first.permission.version!==2)assert.fail();
    const permission=first.permission,target=pushReadPermissionTarget(permission);
    assert.equal("plan" in permission,false);assert.equal(permission.planDigest,canonicalDigest(recipe.plan));
    assert.deepEqual(await journal.advancePushReadback(db,key),reserved);
    assert.notEqual((await evidence.evidence(db,originalOperation)).digest, originalCard.evidenceDigest,
      "A newly reserved metadata probe invalidates the earlier owner decision");
    const staleCommandId = randomUUID();
    await f.jobs.admit(db,f.actor,key.jobId,{commandId:staleCommandId,action:{kind:"resolveRecovery",disposition:"retain_uncertainty_and_stop",
      acknowledgePossibleDuplication:false,cardId:originalCard.cardId,version:originalCard.version,operationId:originalCard.operationId,
      evidenceDigest:originalCard.evidenceDigest,jobRevision:originalCard.jobRevision}});
    assert.deepEqual((await new JobRecovery().resolve(db,{...jobKey,commandId:staleCommandId})).outcome,
      {kind:"rejected",reason:"Recovery evidence changed"});
    const reservedCard = await new JobRecovery().open(db,jobKey); assert.ok(reservedCard);

    const decision=pushReadStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_push_read($1) AS decision",[
      {...target,installationId:permission.installationId,instanceId:permission.instanceId,nonce:randomBytes(32).toString("hex")}])).rows[0].decision);
    assert.equal(decision.kind,"claimed");
    const claimedEvidence = await evidence.evidence(db,originalOperation);
    assert.notEqual(claimedEvidence.digest,reservedCard.evidenceDigest,"Committing a new reader start invalidates a reserved-only card");
    await db.query("SAVEPOINT metadata_card_seal");
    try {
      await f.jobs.admit(db,f.actor,key.jobId,{commandId:randomUUID(),action:{kind:"pause"}});
      await journal.advancePushReadback(db,key);
      assert.notEqual((await evidence.evidence(db,originalOperation)).digest,claimedEvidence.digest,
        "Sealing a metadata window invalidates the prior card even without a verified result");
    } finally {await db.query("ROLLBACK TO SAVEPOINT metadata_card_seal");await db.query("RELEASE SAVEPOINT metadata_card_seal");}

    const handle={...phase.handle,attemptId:permission.probeId,nonce:decision.receipt.nonce,views:{...phase.handle.views,mode:"read_only"},
      supervisor:{...phase.handle.supervisor,pid:401},worker:{...phase.handle.worker,pid:402},cgroupInode:"1000"};
    const {evidenceDigest:_oldDeath,...oldDeath}=phase.death,death={...oldDeath,attemptId:permission.probeId,cgroupInode:handle.cgroupInode,
      observedProcesses:[handle.supervisor,handle.worker,...phase.death.observedProcesses.slice(2)],observedAt:new Date().toISOString()};
    const read=metadataReadReceipt.parse({version:2,permission,handle,start:decision.receipt,exit:{kind:"exit",code:0},
      death:{...death,evidenceDigest:canonicalDigest(death)},outputDigest:"f".repeat(64),observation:{kind:"verified",facts}}),terminal={kind:"read",receipt:read};
    for(const forged of [
      {...read,permission:{...permission,planDigest:"0".repeat(64)}},
      {...read,exit:{kind:"exit",code:1}},
      {...read,handle:{...handle,views:{...handle.views,mode:"mutation"}}},
      {...read,observation:{kind:"verified",facts:{kind:"publication_refused"}}},
    ])await refused("SELECT birbcrew_ts.record_job_push_readback($1,$2)",[key,{kind:"read",receipt:forged}]);
    await db.query("SAVEPOINT metadata_unknown_closed_offer");
    try {
      const desired = (await f.jobs.get(db,key.ownerId,key.jobId)).desired;
      const negative = metadataReadReceipt.parse({ ...read, observation: { kind: "conflict" } });
      const closed = await journal.recordPushReadback(db,{ ...key,terminal:{ kind:"read",receipt:negative } });
      assert.equal(closed.closure?.reason,"conflict"); assert.equal(closed.verified,null);
      const sealed = (await db.query("SELECT birbcrew_ts.seal_job_publication_renewal_reads($1) AS value",[key])).rows[0].value;
      assert.deepEqual(sealed,closed);
      const facts = publicationRenewalClosedReads.parse((await db.query("SELECT birbcrew_ts.inspect_job_publication_closed_reads($1) AS value",[closed.original.target])).rows[0].value);
      assert.deepEqual(facts.readers.map(reader => reader.kind),["terminal"]);
      const offer = exercisePublicationRenewalOffer({ original:retained.prepared,closed:facts,
        identity:{installationId:phase.start.installationId,instanceId:phase.start.instanceId,policyDigest:"e".repeat(64)} });
      await exercisePublicationRenewalReview(db,retained.prepared,offer);
      await exercisePublicationRenewalScopeRead(db,offer,f.actor);
      assert.equal((await f.jobs.get(db,key.ownerId,key.jobId)).desired,desired,"Closing an unknown window must not auto-Pause");
      const original = await journal.get(db,{ownerId:key.ownerId,operationId:key.operationId});
      assert.equal(original.state.kind,"uncertain"); assert.equal(original.delivered,false);
      await db.query("SAVEPOINT known_original_result");
      try {
        const completion=operationEffectCompletion(original,{backend:"broker",attempt:retained}); assert.ok(completion && "version" in completion);
        await new JobRecoveryResults().record(db,{...jobKey,observation:completion});
        for(const sql of ["SELECT birbcrew_ts.inspect_job_publication_closed_reads($1)","SELECT birbcrew_ts.seal_job_publication_renewal_reads($1)"]) {
          await db.query("SAVEPOINT known_result_denial");
          await assert.rejects(db.query(sql,[sql.includes("inspect_") ? closed.original.target : key]),error=>error instanceof Error && "code" in error && error.code==="55000");
          await db.query("ROLLBACK TO SAVEPOINT known_result_denial"); await db.query("RELEASE SAVEPOINT known_result_denial");
        }
      } finally {await db.query("ROLLBACK TO SAVEPOINT known_original_result");await db.query("RELEASE SAVEPOINT known_original_result");}

    } finally { await db.query("ROLLBACK TO SAVEPOINT metadata_unknown_closed_offer"); await db.query("RELEASE SAVEPOINT metadata_unknown_closed_offer"); }
    const settled=metadataReadbackJournal.parse(await journal.recordPushReadback(db,{...key,terminal}));assert.equal(settled.verified?.probeId,permission.probeId);
    const completion=publicationReadbackCompletion(settled,read);assert.ok(completion?.version===4);
    assert.equal(completion.evidence.original.exit.kind,"signal");assert.deepEqual(completion.evidence.read.exit,{kind:"exit",code:0});
    for(const forged of [
      {...completion,result:{text:"{}",isError:false}},
      {...completion,evidence:{...completion.evidence,original:{...completion.evidence.original,exit:{kind:"exit",code:0}}}},
      {...completion,evidence:{...completion.evidence,read:{...read,outputDigest:"0".repeat(64)}}},
    ])await refused("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1",[key.operationId,codingJson.stringify(forged)]);
    await new JobRecoveryResults().record(db,{...jobKey,observation:completion});
    const recovery=new JobRecovery(),card=await recovery.open(db,jobKey);assert.ok(card?.dispositions.includes("adopt_verified_result"));
    const commandId=randomUUID();
    await f.jobs.admit(db,f.actor,key.jobId,{commandId,action:{kind:"resolveRecovery",disposition:"adopt_verified_result",acknowledgePossibleDuplication:false,
      cardId:card.cardId,version:card.version,operationId:card.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision}});
    assert.equal((await recovery.resolve(db,{...jobKey,commandId})).outcome.kind,"applied");
    const adopted=await journal.get(db,{ownerId:key.ownerId,operationId:key.operationId});assert.deepEqual(adopted.state,completion);assert.equal(adopted.delivered,true);
    assert.equal((await db.query("SELECT birbcrew_ts.inspect_job_push_read_retirement($1) AS value",[target])).rows[0].value.kind,"selected");
    const acknowledgment=metadataReconciledRetirement.parse({version:4,target:completion.target,resultDigest:canonicalDigest(completion.result),completionDigest:canonicalDigest(completion),
      retired:{backend:"broker",receipt:{kind:"publication_readback",completion}}});
    for (const [value, limit] of [[permission, metadataReadbackPolicy.permissionBytes], [read.observation, metadataReadbackPolicy.observationBytes],
      [settled.original, metadataReadbackPolicy.originalBytes], [read, pushReadbackPolicy.receiptBytes], [settled.probes[0], metadataReadbackPolicy.probeBytes],
      [settled, 8*pushReadbackPolicy.receiptBytes], [completion, metadataReadbackPolicy.completionBytes], [acknowledgment, metadataReadbackPolicy.acknowledgmentBytes]] as const) {
      const { rows: [size] } = await db.query("SELECT octet_length($1::jsonb::text) AS stored,octet_length(birbcrew_ts.job_preparation_canonical($1::jsonb)) AS canonical", [JSON.stringify(value)]);
      assert.ok(size.stored <= limit && size.canonical <= limit);
    }
    assert.equal(settled.original.death.observedProcesses.length, 128); assert.equal(read.death.observedProcesses.length, 128);
    await journal.acknowledgeEffectResult(db,{ownerId:key.ownerId,observation:acknowledgment});
    assert.deepEqual(await journal.acknowledgeEffectResult(db,{ownerId:key.ownerId,observation:acknowledgment}),acknowledgment);
    assert.equal((await db.query("SELECT birbcrew_ts.job_metadata_acknowledged(operation) AS acknowledged FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",[key.operationId])).rows[0].acknowledged,true);
    assert.equal((await db.query("SELECT birbcrew_ts.inspect_job_push_read_retirement($1) AS value",[target])).rows[0].value.kind,"acknowledged");
    assert.equal((await db.query("SELECT birbcrew_ts.inspect_job_original_retirement($1) AS value",[permission.original])).rows[0].value.kind,"acknowledged");
    assert.equal(publicationReadJournalProbe.parse((await db.query("SELECT birbcrew_ts.inspect_job_push_read($1) AS value",[target])).rows[0].value).kind,"settled");
  } finally {await db.query("ROLLBACK TO SAVEPOINT metadata_readback_preview");await db.query("RELEASE SAVEPOINT metadata_readback_preview");}
}


/** Real committed logical recovery and independent reader nonce commits. The
 * original and reader process/death metadata remains controlled; gh inspection
 * against the owned receiver is actual and never sends a replacement POST. */
export async function recoverCommittedMetadata(input: {
  f: Fixture; scope: Fixture["scope"]; retained: z.infer<typeof brokerAttempt>;
  github: Pick<Awaited<ReturnType<typeof ownedGitHubFixture>>["api"], "inspectDraft" | "inspectComment">;
}) {
  const { f, scope, retained, github } = input;
  assert.ok(retained.prepared.version === 4 && retained.prepared.kind !== "read_publication_state");
  assert.ok(retained.phase.kind === "uncertain" && retained.phase.launch.kind === "spent" && retained.phase.death);
  const launch = retained.phase.launch, originalDeath = retained.phase.death, recipe = retained.prepared.recipe;
  const key = { ownerId: scope.ownerId, jobId: scope.jobId }, operationKey = { ...key, operationId: retained.operationId };
  const journal = new JobOperations(), starts = new JobPhysicalStarts(f.pool), modelRequests = f.requests();
  await f.store.transaction(async db => {
    const job = await f.jobs.get(db, key.ownerId, key.jobId), execution = await f.executions.get(db, key); assert.ok(execution);
    await f.jobs.transition(db, key.ownerId, key.jobId, { desired: job.desired, work: "blocked",
      execution: { kind: "recovery_required", operationId: operationIdSchema.parse(retained.operationId) } });
    const { evidenceDigest: _digest, ...body } = controlledCleanup({ installationId: launch.start.installationId,
      jobId: key.jobId, generation: scope.generation, adoptionId: execution.adoptionId });
    body.coverage.identity.broker.instanceId = launch.start.instanceId;
    body.coverage.broker.registry.instanceId = launch.start.instanceId;
    body.coverage.broker.registry.attempts = [retained];
    body.coverage.broker.scopes = [{ attemptId: retained.attemptId, cgroupInode: launch.handle.cgroupInode, populated: false, pids: [] }];
    const cleanup = effectsCleanup.parse({ ...body, evidenceDigest: canonicalDigest(body) }), termination = { ...f.proof, workerId: scope.workerId };
    await f.executions.prepareRelease(db, { ...scope, termination, cleanup: { installationId: launch.start.installationId, effects: cleanup } });
    await f.executions.release(db, { ...scope, termination, installationId: launch.start.installationId, effects: cleanup });
  });
  let probe: z.infer<typeof brokerPushReadProbe> | undefined, settled = false, inspections = 0;
  const callbacks = {
    async readDispatch(value) {
      const permission = metadataReadPermission.parse(value); assert.equal(permission.version, 2); const target = pushReadPermissionTarget(permission);
      if (probe) { assert.deepEqual(probe.permission, permission); return probe; }
      const before = await starts.inspectPushRead(target); assert.equal(before.kind, "reserved");
      const request = { ...target, installationId: permission.installationId, instanceId: permission.instanceId, nonce: randomBytes(32).toString("hex") };
      await f.pool.query("CREATE TABLE birbcrew_ts.fixture_metadata_read_commit(nonce text PRIMARY KEY)");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD COLUMN fixture_metadata_read_nonce text GENERATED ALWAYS AS (push_readback#>>'{probes,0,start,nonce}') STORED");
      await f.pool.query(`INSERT INTO birbcrew_ts.fixture_metadata_read_commit(nonce)
        SELECT DISTINCT fixture_metadata_read_nonce FROM birbcrew_ts.job_operations WHERE fixture_metadata_read_nonce IS NOT NULL`);
      await f.pool.query(`ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT fixture_metadata_read_commit
        FOREIGN KEY(fixture_metadata_read_nonce) REFERENCES birbcrew_ts.fixture_metadata_read_commit(nonce) DEFERRABLE INITIALLY DEFERRED`);
      try {
        await assert.rejects(starts.claimPushRead(request), PhysicalStartRefused);
        assert.deepEqual(await new JobPhysicalStarts(f.pool).inspectPushRead(target), before,
          "A returned claim row whose COMMIT fails cannot authorize remote inspection");
        assert.equal(inspections, 0);
        await f.pool.query("INSERT INTO birbcrew_ts.fixture_metadata_read_commit(nonce) VALUES($1)", [request.nonce]);
        const decision = await starts.claimPushRead(request); assert.equal(decision.kind, "claimed");
        const committed = await new JobPhysicalStarts(f.pool).inspectPushRead(target); assert.equal(committed.kind, "claimed");
        assert.equal((await starts.claimPushRead({ ...request, nonce: randomBytes(32).toString("hex") })).kind, "spent");
        assert.ok(committed.kind === "claimed"); assert.deepEqual(committed.start, decision.receipt);
        inspections++;
        let facts: Extract<z.infer<typeof brokerWorkerFacts>, { kind: "publication_draft" | "publication_reply" }>;
        if (recipe.kind === "publication_draft") {
          const observed = await github.inspectDraft(recipe.plan); assert.ok(observed.kind === "verified");
          facts = { kind: "publication_draft", pull: githubCompactPullFor(observed.pull) };
        } else {
          assert.equal(recipe.kind, "publication_reply");
          const observed = await github.inspectComment(recipe.plan); assert.ok(observed.kind === "verified");
          facts = { kind: "publication_reply", comment: githubCompactCommentFor(observed.comment) };
        }
        const handle = { ...launch.handle, attemptId: permission.probeId, nonce: decision.receipt.nonce,
          views: { ...launch.handle.views, mode: "read_only" }, cgroupInode: "1000",
          supervisor: { ...launch.handle.supervisor, pid: 401 }, worker: { ...launch.handle.worker, pid: 402 } };
        const { evidenceDigest: _digest, ...oldDeath } = originalDeath;
        const death = { ...oldDeath, attemptId: permission.probeId, cgroupInode: handle.cgroupInode,
          observedProcesses: [handle.supervisor, handle.worker], observedAt: new Date().toISOString() };
        const read = metadataReadReceipt.parse({ version: 2, permission, handle, start: decision.receipt, exit: { kind: "exit", code: 0 },
          death: { ...death, evidenceDigest: canonicalDigest(death) }, outputDigest: "f".repeat(64), observation: { kind: "verified", facts } });
        probe = brokerPushReadProbe.parse({ permission, phase: { kind: "completed", receipt: read } }); return probe;
      } finally {
        await f.pool.query("ALTER TABLE birbcrew_ts.job_operations DROP COLUMN fixture_metadata_read_nonce CASCADE");
        await f.pool.query("DROP TABLE birbcrew_ts.fixture_metadata_read_commit");
      }
    },
    async readStatus(target) {
      assert.ok(probe); assert.deepEqual(target, pushReadPermissionTarget(probe.permission));
      return brokerApiReplies.read_status.parse({ version: 1, action: "read_status", settled, probe,
        identity: { installationId: probe.permission.installationId, instanceId: probe.permission.instanceId, policyDigest: "e".repeat(64) } });
    },
    async readRetire() { throw new Error("The selected reader must remain retained until full acknowledgment"); },
  } satisfies Pick<JobEffects, "readDispatch" | "readStatus" | "readRetire">;
  const directory = await mkdtemp(join(tmpdir(), "crew-metadata-recovery-controller-"));
  try {
    const unavailable = async () => { throw new Error("Recovery reads cannot start inference, inspect runtime scopes or authorize replacement writes"); };
    const controller = new JobController({ directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: launch.start.installationId }, { history: currentHistoryFixture,
      store: f.store, runtime: { progress: unavailable, inspectLinkedScope: unavailable, authorizeLinkedOperation: unavailable }, profile: unavailable,
      effects: { ...controlledEffects(launch.start.installationId, {}), ...callbacks,
        async status() { return { backend: "broker", attempt: retained }; } },
    });
    const context = { signal: new AbortController().signal, heartbeat() {} };
    assert.equal((await controller.tick(key, context)).kind, "waiting");
    assert.equal((await f.store.transaction(db => journal.pushReadback(db, operationKey)))?.verified ?? null, null,
      "A returned read result cannot be adopted before Root confirms whole-scope cleanup");
    settled = true;
    assert.equal((await controller.tick(key, context)).kind, "waiting");
    assert.equal((await controller.tick(key, context)).kind, "waiting");
  } finally { await rm(directory, { recursive: true, force: true }); }
  assert.equal(inspections, 1); assert.equal(f.requests(), modelRequests);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [key.jobId])).rows[0].n, 0);
  const recovery = new JobRecovery(), card = await f.store.transaction(db => recovery.open(db, key));
  assert.ok(card?.dispositions.includes("adopt_verified_result"));
  const commandId = randomUUID();
  await f.store.transaction(db => f.jobs.admit(db, f.actor, key.jobId, { commandId, action: {
    kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
    cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision,
  } }));
  assert.equal((await f.store.transaction(db => recovery.resolve(db, { ...key, commandId }))).outcome.kind, "applied");
  const adopted = await f.store.transaction(db => journal.get(db, { ownerId: key.ownerId, operationId: retained.operationId }));
  assert.ok(adopted.delivered && adopted.state.kind === "completed" && "version" in adopted.state && adopted.state.version === 4);
  assert.equal((await starts.inspectPushReadRetirement(pushReadPermissionTarget(adopted.state.evidence.read.permission))).kind, "selected");
  assert.ok(probe); return { adopted, probe };
}
