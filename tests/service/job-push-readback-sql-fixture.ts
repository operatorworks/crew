import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { operationIdSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerAttempt } from "../../src/service/job-broker-contract.ts";
import { effectsCleanup } from "../../src/service/job-effects-contract.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { pushReadPermissionTarget, pushReadStartDecision, pushReadReceipt, pushReadbackJournal, pushReadJournalProbe, pushReadbackCompletion, pushReconciledRetirement } from "../../src/service/job-publication-readback-contract.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import type { modelFixture } from "./job-model-fixtures.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { exercisePublicationRenewalOffer, exercisePublicationRenewalReview, exercisePublicationRenewalScopeRead } from "./job-publication-renewal-fixture.ts";
import { publicationRenewalClosedReads } from "../../src/service/job-publication-renewal-contract.ts";
import { exerciseRootPushReadState } from "./job-push-read-root-fixture.ts";

type Fixture = Awaited<ReturnType<typeof modelFixture>>;

export async function preparePushReadbackJournal(db: PoolClient, input: { f: Fixture; scope: Fixture["scope"]; retained: z.infer<typeof brokerAttempt> }) {
  const { f, scope, retained } = input, jobKey = { ownerId: scope.ownerId, jobId: scope.jobId }, key = { ...jobKey, operationId: retained.operationId };
  assert.equal(retained.phase.kind, "completed"); if (retained.phase.kind !== "completed") assert.fail();
  const phase = retained.phase;
  const uncertain = brokerAttempt.parse({ ...retained, phase: { kind: "uncertain", launch: { kind: "spent", handle: phase.handle, start: phase.start },
    death: phase.death, reason: "result_unproven", closeObservation: { kind: "signal", signal: 9 } } });
  const journal = new JobOperations(), termination = { ...f.proof, workerId: scope.workerId };
  const job = await f.jobs.get(db, key.ownerId, key.jobId);
  await f.jobs.transition(db, key.ownerId, key.jobId, { desired: job.desired, work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(retained.operationId) } });
  const execution = await f.executions.get(db, jobKey); assert.ok(execution);
  const original = controlledCleanup({ installationId: phase.start.installationId, jobId: key.jobId, generation: scope.generation, adoptionId: execution.adoptionId });
  const { evidenceDigest: _, ...body } = structuredClone(original);
  body.coverage.identity.broker.instanceId = phase.start.instanceId;
  body.coverage.broker.registry.instanceId = phase.start.instanceId;
  body.coverage.broker.registry.attempts = [uncertain];
  body.coverage.broker.scopes = [{ attemptId: retained.attemptId, cgroupInode: phase.handle.cgroupInode, populated: false, pids: [] }];
  const cleanup = effectsCleanup.parse({ ...body, evidenceDigest: canonicalDigest(body) });
  await f.executions.prepareRelease(db, { ...scope, termination, cleanup: { installationId: phase.start.installationId, effects: cleanup } });
  await f.executions.release(db, { ...scope, termination, installationId: phase.start.installationId, effects: cleanup });
  assert.equal((await f.executions.get(db, jobKey))?.state.kind, "released");
  const reserved = pushReadbackJournal.parse(await journal.advancePushReadback(db, key));
  return { key, phase, uncertain, reserved };
}

/** Real qualified source/journal/control SQL inside a rollback-only preview.
 * All process, exit and remote metadata is controlled; no physical read occurs.
 * Committed independent claims and actual post-effect kills have separate proof. */
export async function exercisePushReadbackJournal(db: PoolClient, input: { f: Fixture; scope: Fixture["scope"]; retained: z.infer<typeof brokerAttempt> }) {
  const { f, scope, retained } = input, jobKey = { ownerId: scope.ownerId, jobId: scope.jobId }, key = { ...jobKey, operationId: retained.operationId };
  const journal = new JobOperations(), beforeRequests = f.requests();
  async function refused(sql: string, parameters: string[], code = "23514") {
    await db.query("SAVEPOINT rejected_readback");
    try { await assert.rejects(db.query(sql, parameters), error => error instanceof Error && "code" in error && error.code === code); }
    finally { await db.query("ROLLBACK TO SAVEPOINT rejected_readback"); await db.query("RELEASE SAVEPOINT rejected_readback"); }
  }
  await db.query("SAVEPOINT readback_preview");
  try {
    const operationCount = (await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2", [key.ownerId, key.jobId])).rows[0].n;
    const { phase, uncertain, reserved } = await preparePushReadbackJournal(db, input), first = reserved.probes[0];
    assert.ok(first?.kind === "reserved");
    assert.equal(reserved.original.exit.kind, "signal");
    assert.deepEqual(await new JobOperations().advancePushReadback(db, key), reserved);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2", [key.ownerId, key.jobId])).rows[0].n, operationCount);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [key.jobId])).rows[0].n, 0);
    const request = { ...pushReadPermissionTarget(first.permission), installationId: first.permission.installationId,
      instanceId: first.permission.instanceId, nonce: randomBytes(32).toString("hex") };
    const inspect = async () => pushReadJournalProbe.parse((await db.query("SELECT birbcrew_ts.inspect_job_push_read($1::jsonb) AS probe",
      [JSON.stringify(pushReadPermissionTarget(first.permission))])).rows[0].probe);
    assert.deepEqual(await inspect(), first);
    await refused("SELECT birbcrew_ts.seal_job_publication_renewal_reads($1)", [JSON.stringify(key)], "55000");
    const claim = async () => pushReadStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_push_read($1::jsonb) AS decision", [JSON.stringify(request)])).rows[0].decision);
    const premature = { version: 1, permission: first.permission, observedAt: new Date().toISOString() };
    await refused("SELECT birbcrew_ts.record_job_push_readback($1::jsonb,$2::jsonb)", [JSON.stringify(key), JSON.stringify({ kind: "never_launched",
      receipt: { ...premature, proofDigest: canonicalDigest(premature) } })]);
    await db.query("SAVEPOINT withdrawal_preview");
    try {
      const withdraw = async () => pushReadJournalProbe.parse((await db.query("SELECT birbcrew_ts.withdraw_job_push_read($1::jsonb) AS probe",
        [JSON.stringify(pushReadPermissionTarget(first.permission))])).rows[0].probe);
      const withdrawn = await withdraw(); assert.equal(withdrawn.kind, "revoked");
      if (withdrawn.kind !== "revoked") assert.fail();
      assert.equal(withdrawn.reason, "withdrawn"); assert.deepEqual(await withdraw(), withdrawn); assert.deepEqual(await inspect(), withdrawn);
      await refused("SELECT birbcrew_ts.claim_job_push_read($1::jsonb)", [JSON.stringify(request)], "55000");
      const negative = { version: 1, permission: first.permission, observedAt: new Date().toISOString() };
      const settled = await journal.recordPushReadback(db, { ...key, terminal: { kind: "never_launched", receipt: { ...negative, proofDigest: canonicalDigest(negative) } } });
      assert.equal(settled.closure, null); assert.equal(settled.verified, null); assert.equal(settled.probes[0]?.kind, "settled");
      assert.deepEqual(await journal.advancePushReadback(db, key), settled, "Withdrawal cannot reset the retry delay or spend another probe");
    } finally { await db.query("ROLLBACK TO SAVEPOINT withdrawal_preview"); await db.query("RELEASE SAVEPOINT withdrawal_preview"); }
    for (const kind of ["pause", "freeze"] as const) {
      await db.query("SAVEPOINT before_read_seal");
      try {
        if (kind === "pause") {
          const receipt = await f.jobs.admit(db, f.actor, key.jobId, { commandId: randomUUID(), action: { kind: "pause" } });
          assert.equal(receipt.outcome.kind, "admitted");
          assert.equal((await journal.pushReadback(db, key))?.closure?.reason, "paused");
          await refused("UPDATE birbcrew_ts.job_execution_authority SET read_sealed=false WHERE owner_id=$1 AND job_id=$2", [key.ownerId, key.jobId]);
        } else {
          await db.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton", [randomUUID()]);
          await refused("SELECT birbcrew_ts.claim_job_push_read($1::jsonb)", [JSON.stringify(request)], "55000");
          await db.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL WHERE singleton");
        }
        await refused("SELECT birbcrew_ts.claim_job_push_read($1::jsonb)", [JSON.stringify(request)], "55000");
        const closed = await journal.advancePushReadback(db, key);
        assert.ok(closed.closure); assert.equal(closed.verified, null); assert.equal(closed.probes[0]?.kind, "revoked");
        assert.deepEqual(await inspect(), closed.probes[0]);
        if (kind === "pause") {
          const desired = (await f.jobs.get(db,key.ownerId,key.jobId)).desired;
          const snapshot = async () => publicationRenewalClosedReads.parse((await db.query(`SELECT birbcrew_ts.job_publication_closed_reads(operation) AS value
            FROM birbcrew_ts.job_operations operation WHERE operation_id=$1`,[key.operationId])).rows[0].value);
          const before = await snapshot();
          assert.ok(retained.prepared.version === 3);
          const offer = exercisePublicationRenewalOffer({ original: retained.prepared, closed: before,
            identity: { installationId: phase.start.installationId, instanceId: phase.start.instanceId, policyDigest: "e".repeat(64) } });
          await exercisePublicationRenewalReview(db,retained.prepared,offer);
          await exercisePublicationRenewalScopeRead(db,offer,f.actor);

          assert.deepEqual((await db.query("SELECT birbcrew_ts.inspect_job_publication_closed_reads($1) AS value",[before.original])).rows[0].value,before);

          assert.deepEqual(before.readers.map(reader => reader.kind),["revoked"]);
          assert.equal(before.original.operationId,key.operationId);
          assert.equal(before.readbackDigest,canonicalDigest(closed));
          const sealed = pushReadbackJournal.parse((await db.query("SELECT birbcrew_ts.seal_job_publication_renewal_reads($1) AS value",[key])).rows[0].value);
          assert.deepEqual(sealed,closed);
          assert.deepEqual((await db.query("SELECT birbcrew_ts.seal_job_publication_renewal_reads($1) AS value",[key])).rows[0].value,closed);
          assert.deepEqual(await snapshot(),before);
          assert.equal((await f.jobs.get(db,key.ownerId,key.jobId)).desired,desired);
          const job = await f.jobs.get(db,key.ownerId,key.jobId);
          await f.jobs.transition(db,key.ownerId,key.jobId,{ desired: "paused", work: job.work, execution: job.execution });
          const { rows: [floor] } = await db.query(`SELECT sealed_through FROM birbcrew_ts.job_remote_read_seals
            WHERE owner_id=$1 AND job_id=$2 AND generation=$3`,[key.ownerId,key.jobId,retained.generation]);
          assert.ok(Number(floor.sealed_through)>before.readEpoch);
          assert.deepEqual(await snapshot(),before,"A stronger permanent floor preserves the reviewed closed-window facts");

        }

        const negative = { version: 1, permission: first.permission, observedAt: new Date().toISOString() };
        const settled = await journal.recordPushReadback(db, { ...key, terminal: { kind: "never_launched", receipt: { ...negative, proofDigest: canonicalDigest(negative) } } });
        assert.equal(settled.probes[0]?.kind, "settled");
        assert.deepEqual(await inspect(), settled.probes[0]);
        assert.deepEqual(await journal.advancePushReadback(db, key), settled);
      } finally { await db.query("ROLLBACK TO SAVEPOINT before_read_seal"); await db.query("RELEASE SAVEPOINT before_read_seal"); }
    }
    const claimed = await claim(); assert.equal(claimed.kind, "claimed");
    const repeated = pushReadStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_push_read($1::jsonb) AS decision", [JSON.stringify({ ...request, nonce: "0".repeat(64) })])).rows[0].decision);
    assert.deepEqual(repeated, { kind: "spent", receipt: claimed.receipt });
    const current = await journal.pushReadback(db, key); assert.ok(current);
    for (const change of ["nonce", "deadline", "delete", "binding"] as const) {
      const corrupt = structuredClone(current); corrupt.revision++;
      if (change === "nonce") { const probe = corrupt.probes[0]; assert.ok(probe?.kind === "claimed"); probe.start.nonce = "0".repeat(64); }
      if (change === "deadline") corrupt.deadline = new Date(Date.parse(corrupt.deadline) + 600000).toISOString();
      if (change === "delete") corrupt.probes = [];
      if (change === "binding") { const probe = corrupt.probes[0]; assert.ok(probe); probe.permission.bindingRevision++; }
      await refused("UPDATE birbcrew_ts.job_operations SET push_readback=$2::jsonb WHERE operation_id=$1", [key.operationId, JSON.stringify(corrupt)]);
    }
    const handle = { ...phase.handle, attemptId: first.permission.probeId, nonce: claimed.receipt.nonce,
      views: { ...phase.handle.views, mode: "read_only" }, supervisor: { ...phase.handle.supervisor, pid: 401 }, worker: { ...phase.handle.worker, pid: 402 }, cgroupInode: "1000" };
    const death = { ...phase.death, attemptId: first.permission.probeId, cgroupInode: handle.cgroupInode,
      observedProcesses: [handle.supervisor, handle.worker], observedAt: new Date().toISOString() };
    const { evidenceDigest: oldDigest, ...deathFacts } = death;
    const read = pushReadReceipt.parse({ version: 1, permission: first.permission, handle, start: claimed.receipt, exit: { kind: "exit", code: 0 },
      death: { ...deathFacts, evidenceDigest: canonicalDigest(deathFacts) }, outputDigest: "f".repeat(64),
      observation: { kind: "verified", target: first.permission.plan.target, ref: `refs/heads/codex/crew-${key.jobId}` } });
    await exerciseRootPushReadState({ original: uncertain, receipt: read });
    const interrupted = { version: 1, permission: first.permission, launch: { kind: "spent", handle: read.handle, start: read.start },
      exit: { kind: "unobserved" }, death: read.death, reason: "result_unproven" };
    for (const terminal of [
      { kind: null, receipt: interrupted },
      { kind: "read", receipt: { ...read, exit: { kind: "exit", code: 1 } } },
      { kind: "read", receipt: { ...read, handle: { ...read.handle, attemptId: retained.attemptId } } },
      { kind: "read", receipt: { ...read, handle: { ...read.handle, views: { ...read.handle.views, mode: "mutation" } } } },
      { kind: "read", receipt: { ...read, observation: { kind: "verified", target: first.permission.plan.target, ref: "refs/heads/main" } } },
      { kind: "read", receipt: { ...read, death: { ...read.death, evidenceDigest: "0".repeat(64) } } },
      { kind: "read", receipt: { ...read, unexpected: true } },
    ]) await refused("SELECT birbcrew_ts.record_job_push_readback($1::jsonb,$2::jsonb)", [JSON.stringify(key), JSON.stringify(terminal)]);
    for (const timing of ["before_stop", "after_stop", "inconclusive"] as const) {
      await db.query("SAVEPOINT observation_order");
      try {
        if (timing === "after_stop") await f.jobs.admit(db, f.actor, key.jobId, { commandId: randomUUID(), action: { kind: "stop" } });
        if (timing === "after_stop") assert.equal((await claim()).kind, "spent", "Historical facts cannot reopen the gate");
        const receipt = timing === "inconclusive" ? pushReadReceipt.parse({ ...read, observation: { kind: "absent", ref: read.observation.ref } }) : read;
        const terminal = { kind: "read", receipt };
        let settled = pushReadbackJournal.parse(await journal.recordPushReadback(db, { ...key, terminal }));
        assert.deepEqual(await new JobOperations().recordPushReadback(db, { ...key, terminal }), settled);
        assert.equal(settled.verified !== null, timing === "before_stop");
        if (timing === "before_stop") {
          await f.jobs.admit(db, f.actor, key.jobId, { commandId: randomUUID(), action: { kind: "stop" } });
          const stopped = pushReadbackJournal.parse(await journal.pushReadback(db, key)); assert.ok(stopped);
          assert.deepEqual(stopped.verified, settled.verified); assert.equal(stopped.closure?.reason, "stopped"); settled = stopped;
        }
        assert.deepEqual(await journal.advancePushReadback(db, key), settled);
        assert.equal(pushReadbackJournal.parse(settled).probes.length, 1);
        const completion = pushReadbackCompletion(settled, receipt);
        assert.equal(completion !== null, timing === "before_stop", "A late exact observation cannot become an owner-adoptable result");
        if (completion) {
          assert.equal(completion.version, 3); assert.deepEqual(completion.evidence.original, settled.original);
          assert.deepEqual(completion.evidence.read, receipt); assert.deepEqual(completion.evidence.original.exit, { kind: "signal", signal: 9 });
          assert.equal(pushReadbackCompletion(settled, { ...receipt, outputDigest: "0".repeat(64) }), null, "Root must retain the exact selected receipt");
          for (const forged of [
            { ...completion, target: { ...completion.target, attemptId: randomUUID() } },
            { ...completion, evidence: { ...completion.evidence, original: { ...completion.evidence.original, exit: { kind: "exit", code: 0 } } } },
            { ...completion, evidence: { ...completion.evidence, read: { ...receipt, exit: { kind: "exit", code: 1 } } } },
            { ...completion, evidence: { ...completion.evidence, read: { ...receipt, outputDigest: "0".repeat(64) } } },
            { ...completion, result: { ...completion.result, text: "{}" } },
          ]) {
            await refused("UPDATE birbcrew_ts.job_operations SET state=$2::jsonb WHERE operation_id=$1", [key.operationId, codingJson.stringify(forged)]);
            await refused("INSERT INTO birbcrew_ts.job_recovery_results(owner_id,job_id,operation_id,observation) VALUES($1,$2,$3,$4::jsonb)",
              [key.ownerId, key.jobId, key.operationId, codingJson.stringify(forged)]);
          }
          const recovery = new JobRecovery();
          await new JobRecoveryResults().record(db, { ...jobKey, observation: completion });
          const card = await recovery.open(db, jobKey); assert.ok(card);
          assert.ok(card.dispositions.includes("adopt_verified_result"));
          const commandId = randomUUID();
          await f.jobs.admit(db, f.actor, key.jobId, { commandId, action: { kind: "resolveRecovery", disposition: "adopt_verified_result",
            acknowledgePossibleDuplication: false, cardId: card.cardId, version: card.version, operationId: card.operationId,
            evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } });
          assert.equal((await recovery.resolve(db, { ...jobKey, commandId })).outcome.kind, "applied");
          const adopted = await journal.get(db, { ownerId: key.ownerId, operationId: key.operationId });
          assert.deepEqual(adopted.state, completion); assert.equal(adopted.delivered, true);
          const stoppedJob = await f.jobs.get(db, key.ownerId, key.jobId);
          assert.equal(stoppedJob.desired, "stopped"); assert.equal(stoppedJob.branch, `codex/crew-${key.jobId}`);
          const ack = pushReconciledRetirement.parse({ version: 3, target: completion.target, resultDigest: canonicalDigest(completion.result),
            completionDigest: canonicalDigest(completion), retired: { backend: "broker", receipt: { kind: "push_readback", completion } } });
          for (const wrong of [{ ...ack, version: 2 }, { ...ack, completionDigest: ack.resultDigest },
            { ...ack, retired: { backend: "broker", receipt: { kind: "push_readback", completion: { ...completion, result: { text: "{}", isError: false } } } } }])
            await refused("UPDATE birbcrew_ts.job_operations SET effect_result_receipt=$2::jsonb WHERE operation_id=$1", [key.operationId, codingJson.stringify(wrong)]);
          assert.deepEqual(await journal.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: ack }), ack);
          assert.deepEqual(await journal.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: ack }), ack);
          const inspected = (await db.query("SELECT birbcrew_ts.inspect_job_reconciled_push($1::jsonb) AS completion", [JSON.stringify(completion.target)])).rows[0].completion;
          assert.deepEqual(codingJson.read(inspected), completion);
          assert.equal((await db.query("SELECT birbcrew_ts.job_commit_source_retired(operation) AS ready FROM birbcrew_ts.job_operations operation WHERE operation_id=$1", [key.operationId])).rows[0].ready, true);
        }
      } finally { await db.query("ROLLBACK TO SAVEPOINT observation_order"); await db.query("RELEASE SAVEPOINT observation_order"); }
    }
    assert.equal(f.requests(), beforeRequests);
  } finally { await db.query("ROLLBACK TO SAVEPOINT readback_preview"); await db.query("RELEASE SAVEPOINT readback_preview"); }
}
