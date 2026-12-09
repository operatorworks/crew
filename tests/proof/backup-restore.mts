import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import { githubCompactPullFor } from "../../src/service/job-github-contract.ts";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobNotifications } from "../../src/service/job-notifications.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { sha256 } from "../../src/service/device-auth.ts";
import { controllerFixture } from "../service/job-controller-fixtures.ts";
import { enrolled } from "../service/native-fixtures.ts";
import { controlledRestore } from "../service/recovery-acceptance-fixture.ts";

/** End-to-end local restore proof covering device/invitation invalidation,
 * post-RPO GitHub review & quarantine, unrelated-job admission while quarantined,
 * owner Stop resolution, and rollback schema-downgrade refusal.
 * (Workspace file byte/inode preservation across kernel reboots is verified
 * separately by the Gondolin cold-workspace proof and Ubuntu VM drill.) */
test("local restore drill covers revoked devices, post-RPO GitHub quarantine, unrelated-job admission, owner Stop, and rollback refusal", async t => {
  const f = await controllerFixture(t);
  await f.controller().tick(f.key, f.context);
  const workDir = await mkdtemp(join(tmpdir(), "crew-backup-restore-proof-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  // 1. Bind job 1 to a GitHub repository; create job 2 as an unrelated clean job.
  const repository = { host: "github.com" as const, owner: "owned-fixture", name: "repository" };
  const bindCmd = randomUUID();
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.key.jobId,
    { commandId: bindCmd, action: { kind: "message", text: "Fix https://github.com/owned-fixture/repository/issues/7" } }));
  await f.store.transaction(db => new JobCommands().applyMessage(db, { ...f.key, commandId: bindCmd }));
  assert.equal((await f.store.transaction(db => new JobPublication().prepareRepository(db, { ...f.key, repository, transport: "ssh" }))).kind, "bound");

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

  // 2. Create a pending device invitation and exercise maintenance hold/release.
  const maintenance = new InstallationMaintenance(f.pool);
  const holdId = randomUUID();
  assert.equal((await maintenance.begin({ holdId, purpose: "backup" })).phase, "held");
  assert.equal((await maintenance.release(holdId)).phase, "open");
  const unusedInvite = await f.store.transaction(db => f.auth.invitation(db, f.key.ownerId));

  // 3. Perform controlled restore (accept -> bind history).
  const restore = await controlledRestore(t, f.pool);
  await restore.accept();
  const history = await restore.historyBinding();
  await restore.recovery.bindRestoredHistory(history, async () => history.observations);

  // 4. Simulate post-backup GitHub push + draft PR for job 1 and a lost post-RPO job.
  const lostJobId = randomUUID(), sha = "a".repeat(40), stamp = "2026-12-08T12:00:00Z";
  const principal = { id: 1, login: "owned-fixture" };
  const facts = { id: 2, full_name: "owned-fixture/repository", html_url: "https://github.com/owned-fixture/repository", default_branch: "main" };
  const plan = [{ repository, repositoryId: 2, principalId: 1, jobs: [{ jobId: f.key.jobId, branch: `codex/crew-${f.key.jobId}`, commit: null, pulls: [] }] }];
  const inv = await restore.recovery.inventoryRestoredGitHub(plan, async () => ({
    repository: facts, principal,
    branches: [
      { ref: `refs/heads/codex/crew-${f.key.jobId}`, object: { type: "commit", sha } },
      { ref: `refs/heads/codex/crew-${lostJobId}`, object: { type: "commit", sha } },
    ],
    pulls: [{
      pull: githubCompactPullFor({
        id: 201, number: 1, node_id: "PR_post_rpo", state: "open", draft: true, title: "Post-RPO draft", body: "", user: principal,
        head: { ref: `codex/crew-${f.key.jobId}`, sha, repo: facts }, base: { ref: "main", sha: "b".repeat(40), repo: facts },
        html_url: `${facts.html_url}/pull/1`, created_at: stamp, updated_at: stamp, merged_at: null,
      }),
      marker: { jobId: f.key.jobId, operationId: randomUUID() }, mentionsOwnership: true,
    }],
  }));
  assert.equal(inv.status, "quarantined");
  await assert.rejects(restore.recovery.resume(restore.hooks, restore.manifest), /missing or quarantined/);

  // 5. Explicitly review remote quarantine and activate restored installation.
  const reviewed = await restore.recovery.reviewRestoredGitHub({
    inventoryDigest: inv.inventoryDigest,
    quarantinedJobs: [f.key.jobId],
    acknowledgedUnmatchedIssues: [{ repository, kind: "branch", identity: `refs/heads/codex/crew-${lostJobId}`, reason: "unknown_or_changed", jobIds: [lostJobId] }],
  });
  assert.equal(reviewed.status, "reviewed");
  await restore.recovery.resume(restore.hooks, restore.manifest);

  // 6. Verify all captured devices/invitations invalidated; re-pair fresh owner device.
  assert.equal(await f.auth.validForStream(f.actor.header), false);
  await assert.rejects(f.auth.redeem({
    invitation: unusedInvite.invitation, deviceId: randomUUID(),
    bearerDigest: sha256(randomBytes(32).toString("hex")).toString("hex"), name: "Old invite", platform: "ios",
  }, "proof"), { status: 401, code: "invalid_invitation" });
  const freshOwner = await enrolled(f.auth, f.key.ownerId);

  // 7. Verify quarantined job is held AND unrelated job acquires execution WHILE quarantine is STILL unresolved!
  const quarantinedJob = await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId));
  assert.equal(quarantinedJob.work, "blocked");
  assert.equal(quarantinedJob.execution.kind, "recovery_required");
  assert.deepEqual(await f.store.transaction(db => new JobExecutions().acquire(db, { ownerId: f.key.ownerId, jobId: f.key.jobId })), { kind: "parked" });
  assert.equal((await f.store.transaction(db => new JobExecutions().acquire(db, { ownerId: f.key.ownerId, jobId: unrelatedJobId }))).kind, "acquired",
    "Unrelated clean job must acquire a slot even while another job's restore quarantine is unresolved");

  // 8. Verify exact recovery card for the quarantine and resolve via owner Stop.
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
  assert.equal((await f.store.transaction(db => new JobRecovery().resolve(db, { ownerId: f.key.ownerId, jobId: f.key.jobId, commandId: resolveCmd }))).outcome.kind, "applied");
  assert.equal((await f.store.transaction(db => f.jobs.get(db, f.key.ownerId, f.key.jobId))).execution.kind, "stopped");

  // 9. Verify rollback compatibility check refuses an older release missing the latest applied schema.
  const { rows: appliedRows } = await f.pool.query<{ version: number }>("SELECT version FROM birbcrew_ts.schema_versions ORDER BY version");
  const applied = appliedRows.map(r => r.version);
  const stagingRoot = join(workDir, "rollback-root");
  const cur = "1".repeat(40), old = "2".repeat(40);
  await mkdir(join(stagingRoot, "var/lib/crew"), { recursive: true, mode: 0o755 });
  for (const [commit, schemas] of [[cur, applied], [old, applied.slice(0, -1)]] as const) {
    const rel = join(stagingRoot, "opt/crew/releases", commit);
    const bin = join(stagingRoot, "opt/crew/runtime", commit, "bin");
    await mkdir(join(rel, "src/service/sql"), { recursive: true, mode: 0o755 });
    await mkdir(join(rel, "deploy/vm"), { recursive: true, mode: 0o755 });
    await mkdir(bin, { recursive: true, mode: 0o755 });
    for (const b of ["node", "gh", "caddy", "age", "rootlesskit", "docker"]) {
      await writeFile(join(bin, b), "#!/bin/sh\nexit 0\n", { mode: 0o555 });
    }
    const pins = JSON.parse(await readFile(resolve(import.meta.dirname, "../../deploy/vm/pins.json"), "utf8"));
    await writeFile(join(rel, "deploy/vm/pins.json"), JSON.stringify(pins), { mode: 0o644 });
    for (const v of schemas) await writeFile(join(rel, "src/service/sql", `${String(v).padStart(3, "0")}-m.sql`), "--\n", { mode: 0o644 });
    const treeScript = `import hashlib,json,os\nfrom pathlib import Path\nr=Path(${JSON.stringify(rel)})\nt={}\nfor p in sorted(r.rglob('*')):\n n=p.relative_to(r).as_posix()\n if n=='.release.json': continue\n if p.is_file(): t[n]={'sha256':hashlib.file_digest(p.open('rb'),'sha256').hexdigest(),'mode':p.stat().st_mode&0o777}\n elif p.is_dir(): t[n]={'directoryMode':p.stat().st_mode&0o777}\n(r/'.release.json').write_text(json.dumps({'version':1,'commit':${JSON.stringify(commit)},'tree':t}))\n`;
    execFileSync("/usr/bin/python3", ["-c", treeScript]);
  }
  await writeFile(join(stagingRoot, "var/lib/crew/deployment.json"), JSON.stringify({
    version: 1, installationId: randomUUID(), hostname: "crew.example.com",
    applicationCommit: cur, release: `/opt/crew/releases/${cur}`, runtime: `/opt/crew/runtime/${cur}/bin`,
  }), { mode: 0o644 });
  const check = spawnSync("/usr/bin/python3", [resolve(import.meta.dirname, "../../deploy/vm/rollback.py"), "check",
    "--root", stagingRoot, "--target-commit", old, "--applied-schemas", applied.join(",")], { encoding: "utf8" });
  assert.equal(check.status, 2);
  assert.equal(JSON.parse(check.stdout).reason, "incompatible_schema_versions");
  const inbox = await f.auth.within(freshOwner.header, (db, actor) => new JobNotifications().inbox(db, actor, {}));
  assert.ok(inbox.items.length >= 1);
});
