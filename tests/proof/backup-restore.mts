import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { githubCompactPullFor } from "../../src/service/job-github-contract.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { sha256 } from "../../src/service/device-auth.ts";
import { restoreFencedWatchDigest } from "../../src/service/recovery.ts";
import { admitQuarantineStop, bindJobToRepository, controllerFixture, createCleanJob } from "../service/job-controller-fixtures.ts";
import { seedOpenWatchWithQueuedCycle } from "../service/job-watch-fixture.ts";
import { enrolled } from "../service/native-fixtures.ts";
import { controlledRestore } from "../service/recovery-acceptance-fixture.ts";

/** End-to-end local restore proof covering device/invitation invalidation,
 * post-RPO GitHub review & quarantine, unrelated-job admission while quarantined,
 * and owner Stop resolution.
 * (Workspace file byte/inode preservation across kernel reboots is verified
 * separately by the Gondolin cold-workspace proof and Ubuntu VM drill;
 * rollback schema-downgrade checks are owned by tests/service/vm-rollback.test.ts.) */
test("local restore drill covers revoked devices, post-RPO GitHub quarantine, unrelated-job admission, and owner Stop", async t => {
  const f = await controllerFixture(t);
  await f.controller().tick(f.key, f.context);

  // 1. Bind job 1 to a GitHub repository; create job 2 as an unrelated clean job.
  const repository = { host: "github.com" as const, owner: "owned-fixture", name: "repository" };
  const binding = await bindJobToRepository(f, f.key.jobId, repository, "Fix https://github.com/owned-fixture/repository/issues/7");

  // Seed an active PR watch, queued repair cycle, and prior open recovery card
  // on job 1 before capture so restore activation proves read retirement and cleanup by exact ID.
  // (Prior-instance job_watch_read_claims fencing with a full acknowledged publication
  // is exercised separately in tests/service/job-watch-controller.test.ts.)
  const { watchId: priorWatchId, readId: priorReadId, cycleId: priorCycleId, registration, headSha: priorSha } = await seedOpenWatchWithQueuedCycle(f.pool, {
    ownerId: f.key.ownerId, jobId: f.key.jobId, repository, authorizationDigest: binding.scopeDigest,
  });
  const priorCardId = randomUUID(), priorOpId = randomUUID();
  await f.store.transaction(async db => {
    const job1 = await f.jobs.get(db, f.key.ownerId, f.key.jobId, true);
    const priorCard = recoveryCardSchema.parse({
      kind: "recovery", cardId: priorCardId, version: 1, jobRevision: job1.revision,
      operationId: priorOpId, evidenceDigest: "9".repeat(64), attemptHandles: ["prior-attempt"],
      partialEffect: "Prior open recovery card before restore.",
      linkedScope: { kind: "unavailable", reason: "runtime_ineligible" },
      terminationProven: false, dispositions: ["retain_uncertainty_and_stop"],
    });
    await db.query(`INSERT INTO birbcrew_ts.job_cards(owner_id,job_id,card_id,version,body) VALUES($1,$2,$3,1,$4)`,
      [f.key.ownerId, f.key.jobId, priorCard.cardId, codingJson.stringify(priorCard)]);
  });

  const unrelatedJobId = await createCleanJob(f, { title: "Unrelated local job", text: "Work locally" });

  // 2. Create a pending device invitation before restore.
  const unusedInvite = await f.store.transaction(db => f.auth.invitation(db, f.key.ownerId));

  // A private archive can restore an encrypted credential and an apparently ready model.
  const slotId = randomUUID();
  await f.pool.query("INSERT INTO birbcrew_ts.provider_settings VALUES($1,'openai',1,$2)", [f.key.ownerId,slotId]);
  await f.pool.query("INSERT INTO birbcrew_ts.provider_secrets VALUES($1,'openai',1,$2,1,$3,$4,$5)",
    [f.key.ownerId,slotId,randomBytes(12),randomBytes(48),randomBytes(16)]);
  await f.pool.query(`INSERT INTO birbcrew_ts.provider_models(owner_id,provider,revision,slot_id,template_id,engine,model,profile,policy_digest,status,lease_until)
    VALUES($1,'openai',1,$2,'fixture','codex','fixture','managed-'||repeat('0',64),repeat('0',64),'ready',clock_timestamp()+interval '1 hour')`,[f.key.ownerId,slotId]);

  // 3. Perform controlled restore (accept -> bind history).
  const restore = await controlledRestore(t, f.pool);
  await restore.accept();
  const history = await restore.historyBinding();
  await restore.recovery.bindRestoredHistory(history, async () => history.observations);

  // 4. Simulate post-backup GitHub push + extra draft PR for job 1 (alongside
  // its already-captured PR derived directly from the seeded watch) and a lost post-RPO job.
  const lostJobId = randomUUID(), postRpoSha = "d".repeat(40), stamp = "2026-12-08T12:00:00Z";
  const seededPull = registration.binding.registration;
  const principal = { id: 1, login: "owned-fixture" };
  const facts = { id: seededPull.repositoryId, full_name: "owned-fixture/repository", html_url: "https://github.com/owned-fixture/repository", default_branch: "main" };
  const capturedPull = githubCompactPullFor({
    id: seededPull.id, number: seededPull.number, node_id: seededPull.nodeId, state: "open", draft: true, title: "Captured pre-backup draft", body: "", user: principal,
    head: { ref: `codex/crew-${f.key.jobId}`, sha: priorSha, repo: facts }, base: { ref: "main", sha: "b".repeat(40), repo: facts },
    html_url: `${facts.html_url}/pull/${seededPull.number}`, created_at: stamp, updated_at: stamp, merged_at: null,
  });
  const plan = [{
    repository, repositoryId: seededPull.repositoryId, principalId: 1,
    jobs: [{
      jobId: f.key.jobId, branch: `codex/crew-${f.key.jobId}`, commit: priorSha,
      pulls: [{
        id: capturedPull.id, number: capturedPull.number,
        operationId: registration.publication.producer.operationId,
        contentDigest: canonicalDigest(capturedPull),
      }],
    }],
  }];
  const inv = await restore.recovery.inventoryRestoredGitHub(plan, async () => ({
    repository: facts, principal,
    branches: [
      { ref: `refs/heads/codex/crew-${f.key.jobId}`, object: { type: "commit", sha: postRpoSha } },
      { ref: `refs/heads/codex/crew-${lostJobId}`, object: { type: "commit", sha: postRpoSha } },
    ],
    pulls: [
      { pull: capturedPull, marker: { jobId: f.key.jobId, operationId: registration.publication.producer.operationId }, mentionsOwnership: true },
      {
        pull: githubCompactPullFor({
          id: 201, number: 1, node_id: "PR_post_rpo", state: "open", draft: true, title: "Post-RPO draft", body: "", user: principal,
          head: { ref: `codex/crew-${f.key.jobId}`, sha: postRpoSha, repo: facts }, base: { ref: "main", sha: "b".repeat(40), repo: facts },
          html_url: `${facts.html_url}/pull/1`, created_at: stamp, updated_at: stamp, merged_at: null,
        }),
        marker: { jobId: f.key.jobId, operationId: randomUUID() }, mentionsOwnership: true,
      },
    ],
  }));
  assert.equal(inv.status, "quarantined");
  const inspected = await restore.recovery.inspectRestoredGitHubInventory();
  assert.equal(inspected.status, "current");
  assert.equal(inspected.reviewed, false);
  const persistedIssues = inspected.receipt.repositories[0].issues;
  assert.deepEqual(persistedIssues, [
    { kind: "branch", identity: `refs/heads/codex/crew-${f.key.jobId}`, reason: "unknown_or_changed", jobIds: [f.key.jobId] },
    { kind: "branch", identity: `refs/heads/codex/crew-${lostJobId}`, reason: "unknown_or_changed", jobIds: [lostJobId] },
    { kind: "pull", identity: "1", reason: "unknown_or_changed", jobIds: [f.key.jobId] },
  ], "Inventory receipt must record exact changed branch, lost branch, and extra post-RPO PR without flagging matching captured PR");
  await assert.rejects(restore.recovery.resume(restore.hooks, restore.manifest), /missing or quarantined/);

  // 5. Explicitly review remote quarantine using the requiredReview computed by inventory and activate.
  assert.ok(inv.requiredReview);
  assert.deepEqual(inv.requiredReview.quarantinedJobs, [f.key.jobId]);
  assert.deepEqual(inv.requiredReview.acknowledgedUnmatchedIssues, [
    { repository, kind: "branch", identity: `refs/heads/codex/crew-${lostJobId}`, reason: "unknown_or_changed", jobIds: [lostJobId] },
  ]);
  const reviewed = await restore.recovery.reviewRestoredGitHub(inv.requiredReview);
  assert.equal(reviewed.status, "reviewed");
  const { rows: [acceptedCtrl] } = await f.pool.query<{ accepted_restore_key: string }>(
    "SELECT accepted_restore_key FROM birbcrew_ts.recovery_control WHERE singleton");
  await restore.recovery.resume(restore.hooks, restore.manifest);
  assert.equal((await f.pool.query("SELECT FROM birbcrew_ts.provider_secrets")).rowCount,0);
  assert.equal((await f.pool.query("SELECT FROM birbcrew_ts.provider_models")).rowCount,0);
  assert.deepEqual((await f.pool.query("SELECT revision,slot_id FROM birbcrew_ts.provider_settings WHERE owner_id=$1",[f.key.ownerId])).rows,
    [{revision:2,slot_id:null}]);

  // 6. Verify all captured devices/invitations invalidated; re-pair fresh owner device.
  assert.equal(await f.auth.validForStream(f.actor.header), false);
  await assert.rejects(f.auth.redeem({
    invitation: unusedInvite.invitation, deviceId: randomUUID(),
    bearerDigest: sha256(randomBytes(32).toString("hex")).toString("hex"), name: "Old invite", platform: "ios",
  }, "proof"), { status: 401, code: "invalid_invitation" });
  const freshOwner = await enrolled(f.auth, f.key.ownerId);

  // 7. Verify quarantined job stopped its pre-capture watch/cycle, expired its
  // prior recovery card, is held, AND unrelated job acquires execution WHILE quarantine is STILL unresolved!
  const { rows: [stoppedWatch] } = await f.pool.query<{ lifecycle: string; active_cycle_id: string | null }>(
    "SELECT lifecycle, active_cycle_id FROM birbcrew_ts.job_watches WHERE watch_id=$1", [priorWatchId]);
  assert.equal(stoppedWatch.lifecycle, "stopped", "Quarantine activation must stop pre-capture active watch");
  assert.equal(stoppedWatch.active_cycle_id, null, "Quarantine activation must clear active_cycle_id on stopped watch");
  const { rows: [cancelledCycle] } = await f.pool.query<{ state: string }>(
    "SELECT state FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=$1", [priorCycleId]);
  assert.equal(cancelledCycle.state, "cancelled", "Quarantine activation must cancel pre-capture queued watch cycle");
  const { rows: [retiredRead] } = await f.pool.query<{ restore_retired: boolean; retirement_digest: string | null }>(
    "SELECT restore_retired, retirement_digest FROM birbcrew_ts.job_watch_reads WHERE read_id=$1", [priorReadId]);
  assert.equal(retiredRead.restore_retired, true, "Restore activation must mark pre-restore watch read as restore_retired");
  assert.equal(
    retiredRead.retirement_digest,
    restoreFencedWatchDigest("read", acceptedCtrl.accepted_restore_key, priorReadId),
    "Retired pre-restore watch read must carry deterministic retirement_digest",
  );
  const { rows: [expiredCard] } = await f.pool.query<{ closed_at: Date | null }>(
    "SELECT closed_at FROM birbcrew_ts.job_cards WHERE card_id=$1", [priorCardId]);
  assert.ok(expiredCard?.closed_at, "Quarantine activation must close prior open recovery card");
  const { rows: expiredEvents } = await f.pool.query<{ event: { payload: { kind: string; cardId?: string; resolution?: string } } }>(
    "SELECT event FROM birbcrew_ts.job_events WHERE job_id=$1 AND event->'payload'->>'kind'='card_closed' AND event->'payload'->>'cardId'=$2",
    [f.key.jobId, priorCardId]);
  assert.equal(expiredEvents.length, 1);
  assert.equal(expiredEvents[0].event.payload.resolution, "expired");

  const quarantinedJob = await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId));
  assert.equal(quarantinedJob.work, "blocked");
  assert.equal(quarantinedJob.execution.kind, "recovery_required");
  assert.deepEqual(await f.store.transaction(db => new JobExecutions().acquire(db, { ownerId: f.key.ownerId, jobId: f.key.jobId })), { kind: "parked" });
  assert.equal((await f.store.transaction(db => new JobExecutions().acquire(db, { ownerId: f.key.ownerId, jobId: unrelatedJobId }))).kind, "acquired",
    "Unrelated clean job must acquire a slot even while another job's restore quarantine is unresolved");

  // 8. Verify exact recovery card for the quarantine and resolve via owner Stop
  // routed through the real JobController command-processing entry point.
  const { rows: cardRows } = await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [f.key.jobId]);
  assert.equal(cardRows.length, 1);
  const card = recoveryCardSchema.parse(cardRows[0].body);
  assert.equal(card.operationId, quarantinedJob.execution.operationId);
  assert.deepEqual(card.dispositions, ["retain_uncertainty_and_stop"]);
  const resolveCmd = await admitQuarantineStop(f, freshOwner.header, f.key.jobId, card);
  await f.controller().tick(f.key, f.context);
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, resolveCmd))).outcome.kind, "applied");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).execution.kind, "stopped");
  const { rows: [resolvedQ] } = await f.pool.query<{ resolved_at: Date | null; superseded_at: Date | null; resolution_command_id: string | null }>(
    "SELECT resolved_at,superseded_at,resolution_command_id FROM birbcrew_ts.job_restore_quarantines WHERE quarantine_id=$1", [card.operationId]);
  assert.ok(resolvedQ?.resolved_at, "Owner Stop must resolve the durable job_restore_quarantines row");
  assert.equal(resolvedQ.superseded_at, null);
  assert.equal(resolvedQ.resolution_command_id, resolveCmd);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [f.key.jobId])).rows[0].n, 0,
    "Recovery card must be closed after owner Stop");
});
