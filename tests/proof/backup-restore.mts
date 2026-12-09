import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { githubCompactPullFor } from "../../src/service/job-github-contract.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { jobWatchRegistration } from "../../src/service/job-watch-contract.ts";
import { sha256 } from "../../src/service/device-auth.ts";
import { controllerFixture } from "../service/job-controller-fixtures.ts";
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
  const bindCmd = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId,
    { commandId: bindCmd, action: { kind: "message", text: "Fix https://github.com/owned-fixture/repository/issues/7" } }));
  await f.store.transaction(db => new JobCommands().applyMessage(db, { ...f.key, commandId: bindCmd }));
  const bound = await f.store.transaction(db => new JobPublication().prepareRepository(db, { ...f.key, repository, transport: "ssh" }));
  assert.equal(bound.kind, "bound");
  if (bound.kind !== "bound") assert.fail();

  // Seed an active PR watch, queued repair cycle, and prior open recovery card
  // on job 1 before capture so restore activation proves cleanup by exact ID.
  const priorWatchId = randomUUID(), priorCycleId = randomUUID(), priorReadId = randomUUID(), priorCardId = randomUUID(), priorOpId = randomUUID();
  const registration = jobWatchRegistration.parse({
    ...f.key, bindingRevision: 1, authorizationDigest: bound.binding.scopeDigest,
    binding: { repository, jobId: f.key.jobId, head: `codex/crew-${f.key.jobId}`, base: "main", registration: { id: 4321, number: 17, nodeId: "PR_prior", repositoryId: 2 } },
    publication: {
      producer: { ...f.key, generation: 1, backend: "broker", operationId: randomUUID(), attemptId: randomUUID(), inputDigest: "1".repeat(64), preparedDigest: "2".repeat(64) },
      completionDigest: "3".repeat(64), retirementDigest: "4".repeat(64), planDigest: "5".repeat(64),
      identity: { id: 4321, number: 17, nodeId: "PR_prior", repositoryId: 2 },
    },
  });
  await f.store.transaction(async db => {
    const job1 = await f.jobs.get(db, f.key.ownerId, f.key.jobId, true);
    await db.query(`INSERT INTO birbcrew_ts.job_watches(owner_id,job_id,watch_id,binding_revision,registration,registration_digest,head_sha)
      VALUES($1,$2,$3,1,$4,$5,$6)`,
      [f.key.ownerId, f.key.jobId, priorWatchId, codingJson.stringify(registration), canonicalDigest(registration), "a".repeat(40)]);
    const req = { binding: registration.binding, cacheDigest: canonicalDigest({ bindingDigest: canonicalDigest(registration.binding), updatedThrough: null, pages: [] }) };
    await db.query(`INSERT INTO birbcrew_ts.job_watch_reads(watch_id,read_id,sequence,purpose,state,request,request_digest,completed_at,head_sha,remote_lifecycle)
      VALUES($1,$2,1,'repair_dispatch','applied',$3,$4,clock_timestamp(),$5,'open')`,
      [priorWatchId, priorReadId, codingJson.stringify(req), canonicalDigest(req), "a".repeat(40)]);
    await db.query(`INSERT INTO birbcrew_ts.job_watch_cycles(watch_id,cycle_id,cause_kind,cause_key,read_id,head_sha,state)
      VALUES($1,$2,'observation',$3,$4,$5,'queued')`,
      [priorWatchId, priorCycleId, `observation:${priorReadId}`, priorReadId, "a".repeat(40)]);
    await db.query("UPDATE birbcrew_ts.job_watches SET active_cycle_id=$2 WHERE watch_id=$1", [priorWatchId, priorCycleId]);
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

  const unrelatedJobId = randomUUID(), unrelatedCmd = randomUUID();
  const { rows: [member] } = await f.pool.query("SELECT member_id FROM birbcrew_ts.coding_jobs WHERE job_id=$1", [f.key.jobId]);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.create(db, actor, member.member_id,
    { jobId: unrelatedJobId, commandId: unrelatedCmd, title: "Unrelated local job", text: "Work locally" }));
  await f.store.transaction(async db => {
    await new JobCommands().initialize(db, { ownerId: f.key.ownerId, jobId: unrelatedJobId }, { api: "fixture", provider: "fixture", id: "fixture" });
    await new JobCommands().applyMessage(db, { ownerId: f.key.ownerId, jobId: unrelatedJobId, commandId: unrelatedCmd });
    const clean = await f.jobs.get(db, f.key.ownerId, unrelatedJobId, true);
    await f.jobs.transition(db, f.key.ownerId, unrelatedJobId, { desired: "running", work: "implementing", execution: clean.execution });
  });

  // 2. Create a pending device invitation before restore.
  const unusedInvite = await f.store.transaction(db => f.auth.invitation(db, f.key.ownerId));

  // 3. Perform controlled restore (accept -> bind history).
  const restore = await controlledRestore(t, f.pool);
  await restore.accept();
  const history = await restore.historyBinding();
  await restore.recovery.bindRestoredHistory(history, async () => history.observations);

  // 4. Simulate post-backup GitHub push + extra draft PR for job 1 (alongside
  // its already-captured PR 17 from the pre-capture watch) and a lost post-RPO job.
  const lostJobId = randomUUID(), priorSha = "a".repeat(40), postRpoSha = "d".repeat(40), stamp = "2026-12-08T12:00:00Z";
  const principal = { id: 1, login: "owned-fixture" };
  const facts = { id: 2, full_name: "owned-fixture/repository", html_url: "https://github.com/owned-fixture/repository", default_branch: "main" };
  const capturedPull = githubCompactPullFor({
    id: 4321, number: 17, node_id: "PR_prior", state: "open", draft: true, title: "Captured pre-backup draft", body: "", user: principal,
    head: { ref: `codex/crew-${f.key.jobId}`, sha: priorSha, repo: facts }, base: { ref: "main", sha: "b".repeat(40), repo: facts },
    html_url: `${facts.html_url}/pull/17`, created_at: stamp, updated_at: stamp, merged_at: null,
  });
  const plan = [{
    repository, repositoryId: 2, principalId: 1,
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
  await assert.rejects(restore.recovery.resume(restore.hooks, restore.manifest), /missing or quarantined/);

  // 5. Explicitly review remote quarantine using the requiredReview computed by inventory and activate.
  assert.ok(inv.requiredReview);
  assert.deepEqual(inv.requiredReview.quarantinedJobs, [f.key.jobId]);
  assert.deepEqual(inv.requiredReview.acknowledgedUnmatchedIssues, [
    { repository, kind: "branch", identity: `refs/heads/codex/crew-${lostJobId}`, reason: "unknown_or_changed", jobIds: [lostJobId] },
  ]);
  const reviewed = await restore.recovery.reviewRestoredGitHub(inv.requiredReview);
  assert.equal(reviewed.status, "reviewed");
  await restore.recovery.resume(restore.hooks, restore.manifest);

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
  const resolveCmd = randomUUID();
  await f.auth.within(freshOwner.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId, {
    commandId: resolveCmd,
    action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop", acknowledgePossibleDuplication: false,
      cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision },
  }));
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
