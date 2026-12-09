import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { operationIdSchema, recoveryCardSchema } from "@birbcrew/client/contract";
import { nativeDatabase, enrolled } from "./native-fixtures.ts";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { ownedGitHubFixture, type Reply } from "./job-github-fixture.ts";
import { controllerFixture, createCleanRunnableJob } from "./job-controller-fixtures.ts";
import { cleanupFixture } from "./job-recovery-cleanup-fixtures.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobRecoveryScopes } from "../../src/service/job-recovery-scopes.ts";
import { githubCompactPullFor } from "../../src/service/job-github-contract.ts";
import { runtimeDispatch, runtimeWorkspaceAttempt } from "../../src/service/job-runtime-contract.ts";
import { workspaceToolKind } from "@birbcrew/client/contract";

const repository={host:"github.com",owner:"owned-fixture",name:"repository"},principal={id:1,login:"owned-fixture"};
const facts={id:2,full_name:"owned-fixture/repository",html_url:"https://github.com/owned-fixture/repository",default_branch:"main"};
test("durable post-RPO quarantine survives retry and prevents actual Core/fence activation",async t=>{
  const db=await nativeDatabase(t),f=await controlledRestore(t,db.pool);
  await f.accept();const history=await f.historyBinding();await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  const lostJob=randomUUID(),fixture=await ownedGitHubFixture(t,(request):Reply=>{
    assert.equal(request.method,"GET");
    if(request.path==="/user")return {status:200,body:principal};
    if(request.path==="/repos/owned-fixture/repository")return {status:200,body:facts};
    if(request.path.includes("matching-refs"))return {status:200,body:[{ref:`refs/heads/codex/crew-${lostJob}`,object:{type:"commit",sha:"a".repeat(40)}}]};
    return {status:200,body:[]};
  });
  const plan=[{repository,repositoryId:2,principalId:1,jobs:[]}];
  assert.equal((await f.recovery.inventoryRestoredGitHub(plan,value=>fixture.api.recoveryInventory(value))).status,"quarantined");
  const before=(await db.pool.query("SELECT github_inventories FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].github_inventories;
  assert.equal(before.length,1);assert.equal(before[0].repositories[0].issues[0].identity,`refs/heads/codex/crew-${lostJob}`);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  assert.equal((await f.recovery.status()).control.phase,"restored");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"restored");
  await assert.rejects(db.pool.query("UPDATE birbcrew_ts.recovery_runs SET github_inventories='[]'"),{code:"23514"});
  assert.deepEqual((await db.pool.query("SELECT github_inventories FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].github_inventories,before);
  await f.recovery.inventoryRestoredGitHub(plan,value=>fixture.api.recoveryInventory(value));
  assert.equal((await db.pool.query("SELECT jsonb_array_length(github_inventories) AS n FROM birbcrew_ts.recovery_runs WHERE generation=$1",[f.manifest.generation])).rows[0].n,2);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  const role="remote_inventory_"+randomUUID().replaceAll("-",""),connection=await db.pool.connect();
  try{
    await connection.query(`CREATE ROLE ${role}`);
    await connection.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO ${role}`);
    await connection.query(`GRANT SELECT,UPDATE ON birbcrew_ts.recovery_runs TO ${role}`);
    await connection.query(`SET SESSION AUTHORIZATION ${role}`);
    await assert.rejects(connection.query("UPDATE birbcrew_ts.recovery_runs SET github_inventories=github_inventories||jsonb_build_array($1::jsonb)",
      [JSON.stringify(before[0])]),{code:"42501"});
  }finally{
    await connection.query("RESET SESSION AUTHORIZATION");
    await connection.query(`REVOKE ALL ON birbcrew_ts.recovery_runs FROM ${role}`);
    await connection.query(`REVOKE USAGE ON SCHEMA birbcrew_ts FROM ${role}`);
    await connection.query(`DROP ROLE ${role}`);connection.release();
  }
});

test("a bound restored job requires complete repository coverage before activation",async t=>{
  const db=await controllerFixture(t),publication=new JobPublication();await db.controller().tick(db.key,db.context);
  const commandId=randomUUID();
  await db.auth.within(db.actor.header,(connection,actor)=>db.jobs.admit(connection,actor,db.key.jobId,
    {commandId,action:{kind:"message",text:"Inspect https://github.com/owned-fixture/repository/issues/1"}}));
  await db.store.transaction(connection=>new JobCommands().applyMessage(connection,{...db.key,commandId}));
  assert.equal((await db.store.transaction(connection=>publication.prepareRepository(connection,{...db.key,repository,transport:"ssh"}))).kind,"bound");
  const f=await controlledRestore(t,db.pool);await f.accept();const history=await f.historyBinding();
  await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);
  let reads=0;
  const inspect=async()=>{reads++;return {repository:facts,principal,branches:[],pulls:[]};};
  const expected={repository,repositoryId:2,principalId:1,jobs:[]};
  await assert.rejects(f.recovery.inventoryRestoredGitHub([expected],inspect),/missing or quarantined/);assert.equal(reads,0);
  const plan=[{...expected,jobs:[{jobId:db.key.jobId,branch:`codex/crew-${db.key.jobId}`,commit:null,pulls:[]}]}];
  assert.equal((await f.recovery.inventoryRestoredGitHub(plan,inspect)).status,"recorded");assert.equal(reads,1);
  await f.recovery.resume(f.hooks,f.manifest);assert.equal((await f.recovery.status()).control.phase,"active");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"active");
  await assert.rejects(f.recovery.inventoryRestoredGitHub(plan,inspect));
});

test("explicit operator review quarantines affected jobs, preserves unrelated jobs, and supports owner Stop resolution",async t=>{
  const db=await controllerFixture(t),publication=new JobPublication();await db.controller().tick(db.key,db.context);
  const affectedJobId=db.key.jobId;
  const bindCmd=randomUUID();
  await db.auth.within(db.actor.header,(connection,actor)=>db.jobs.admit(connection,actor,affectedJobId,
    {commandId:bindCmd,action:{kind:"message",text:"Inspect https://github.com/owned-fixture/repository/issues/1"}}));
  await db.store.transaction(connection=>new JobCommands().applyMessage(connection,{...db.key,commandId:bindCmd}));
  assert.equal((await db.store.transaction(connection=>publication.prepareRepository(connection,{...db.key,repository,transport:"ssh"}))).kind,"bound");
  // Create a second unrelated clean job for the same owner/agent.
  const unrelatedJobId = await createCleanRunnableJob(db);

  const f=await controlledRestore(t,db.pool);await f.accept();const history=await f.historyBinding();
  await f.recovery.bindRestoredHistory(history,async()=>history.observations);
  const lostJobId=randomUUID(),sha="a".repeat(40),stamp="2026-12-08T00:00:00Z";
  const inspect=async()=>({
    repository:facts,principal,
    branches:[
      {ref:`refs/heads/codex/crew-${affectedJobId}`,object:{type:"commit",sha}},
      {ref:`refs/heads/codex/crew-${lostJobId}`,object:{type:"commit",sha}},
    ],
    pulls:[
      {pull:githubCompactPullFor({id:101,number:1,node_id:"PR_1",state:"open",draft:true,title:"Private",body:"",user:principal,
        head:{ref:`codex/crew-${affectedJobId}`,sha,repo:facts},base:{ref:"main",sha:"b".repeat(40),repo:facts},
        html_url:`${facts.html_url}/pull/1`,created_at:stamp,updated_at:stamp,merged_at:null}),
        marker:{jobId:affectedJobId,operationId:randomUUID()},mentionsOwnership:true},
    ],
  });
  const plan=[{repository,repositoryId:2,principalId:1,jobs:[{jobId:affectedJobId,branch:`codex/crew-${affectedJobId}`,commit:null,pulls:[]}]}];
  const inv=await f.recovery.inventoryRestoredGitHub(plan,inspect);
  assert.equal(inv.status,"quarantined");
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);

  // Omitting an affected job, omitting an unmatched lost-job issue, or supplying the wrong digest is refused.
  const lostIssue={repository,kind:"branch" as const,identity:`refs/heads/codex/crew-${lostJobId}`,reason:"unknown_or_changed" as const,jobIds:[lostJobId]};
  await assert.rejects(f.recovery.reviewRestoredGitHub({inventoryDigest:"0".repeat(64),quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[lostIssue]}),/review does not match/);
  await assert.rejects(f.recovery.reviewRestoredGitHub({inventoryDigest:inv.inventoryDigest,quarantinedJobs:[],acknowledgedUnmatchedIssues:[lostIssue]}),/review does not match/);
  await assert.rejects(f.recovery.reviewRestoredGitHub({inventoryDigest:inv.inventoryDigest,quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[]}),/review does not match/);

  // Non-operator role cannot write github_reviews directly.
  const role="remote_review_"+randomUUID().replaceAll("-",""),conn=await db.pool.connect();
  const {rows:[ctrl]}=await conn.query<{generation:string;accepted_restore_key:string}>("SELECT generation,accepted_restore_key FROM birbcrew_ts.recovery_control WHERE singleton");
  try{
    await conn.query(`CREATE ROLE ${role}`);
    await conn.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO ${role}`);
    await conn.query(`GRANT SELECT,INSERT ON birbcrew_ts.recovery_github_reviews TO ${role}`);
    await conn.query(`GRANT USAGE,SELECT ON SEQUENCE birbcrew_ts.recovery_github_reviews_review_id_seq TO ${role}`);
    await conn.query(`SET SESSION AUTHORIZATION ${role}`);
    await assert.rejects(conn.query(`INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,inventory_digest,review_digest,receipt)
      VALUES($1,$2,$3,$4,$5::jsonb)`,[ctrl.generation,ctrl.accepted_restore_key,inv.inventoryDigest,"b".repeat(64),JSON.stringify({acceptanceKey:ctrl.accepted_restore_key,inventoryDigest:inv.inventoryDigest})]),
      {code:"42501",message:/Remote recovery review requires the operator session/});
  }finally{
    await conn.query("RESET SESSION AUTHORIZATION");
    await conn.query(`REVOKE ALL ON SEQUENCE birbcrew_ts.recovery_github_reviews_review_id_seq FROM ${role}`);
    await conn.query(`REVOKE ALL ON birbcrew_ts.recovery_github_reviews FROM ${role}`);
    await conn.query(`REVOKE USAGE ON SCHEMA birbcrew_ts FROM ${role}`);
    await conn.query(`DROP ROLE ${role}`);conn.release();
  }

  const reviewed=await f.recovery.reviewRestoredGitHub({inventoryDigest:inv.inventoryDigest,quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[lostIssue]});
  assert.equal(reviewed.status,"reviewed");
  assert.deepEqual(reviewed.quarantinedJobs,[affectedJobId]);
  assert.equal(reviewed.acknowledgedUnmatchedIssues,1);

  // A newer inventory with different observations invalidates the earlier review.
  const secondInv=await f.recovery.inventoryRestoredGitHub(plan,async()=>({
    repository:facts,principal,
    branches:[{ref:`refs/heads/codex/crew-${affectedJobId}`,object:{type:"commit",sha:"c".repeat(40)}}],
    pulls:[],
  }));
  assert.notEqual(secondInv.inventoryDigest,inv.inventoryDigest);
  await assert.rejects(f.recovery.resume(f.hooks,f.manifest),/missing or quarantined/);

  // Review the latest inventory and activate.
  const latestReview=await f.recovery.reviewRestoredGitHub({inventoryDigest:secondInv.inventoryDigest,quarantinedJobs:[affectedJobId],acknowledgedUnmatchedIssues:[]});
  assert.equal(latestReview.status,"reviewed");
  await f.recovery.resume(f.hooks,f.manifest);
  assert.equal((await f.recovery.status()).control.phase,"active");
  assert.equal((await f.fence.observeOwnership(f.manifest.installation)).phase,"active");

  // Affected job is durably quarantined with an open owner recovery card and cannot acquire execution slots.
  const affected=await db.store.transaction(c=>db.jobs.get(c,db.key.ownerId,affectedJobId));
  assert.equal(affected.work,"blocked");
  assert.equal(affected.execution.kind,"recovery_required");
  assert.deepEqual(await db.store.transaction(c=>new JobExecutions().acquire(c,{ownerId:db.key.ownerId,jobId:affectedJobId})),{kind:"parked"});
  const {rows:[cardRow]}=await db.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL",[affectedJobId]);
  const card=recoveryCardSchema.parse(cardRow.body);
  assert.equal(card.terminationProven,false);
  assert.deepEqual(card.dispositions,["retain_uncertainty_and_stop"]);
  assert.deepEqual(card.linkedScope,{kind:"unavailable",reason:"runtime_ineligible"});
  assert.equal(card.operationId,affected.execution.operationId);

  // Unrelated clean job remains untouched and eligible for execution.
  const unrelated=await db.store.transaction(c=>db.jobs.get(c,db.key.ownerId,unrelatedJobId));
  assert.equal(unrelated.desired,"running");assert.equal(unrelated.work,"implementing");assert.equal(unrelated.execution.kind,"idle");
  const acquired=await db.store.transaction(c=>new JobExecutions().acquire(c,{ownerId:db.key.ownerId,jobId:unrelatedJobId}));
  assert.equal(acquired.kind,"acquired");

  // Quarantine history is immutable against deletion/truncation/mutation.
  await assert.rejects(db.pool.query("DELETE FROM birbcrew_ts.job_restore_quarantines"),{code:"23514"});
  await assert.rejects(db.pool.query("TRUNCATE birbcrew_ts.job_restore_quarantines"),{code:"23514"});
  await assert.rejects(db.pool.query("UPDATE birbcrew_ts.job_restore_quarantines SET issues='[]'::jsonb"),{code:"23514"});

  // Re-paired owner resolves the quarantine card with retain_uncertainty_and_stop; job settles to stopped.
  const repairedOwner=await enrolled(db.auth,db.key.ownerId);
  const resolveCmd=randomUUID();
  await db.auth.within(repairedOwner.header,(c,actor)=>db.jobs.admit(c,actor,affectedJobId,{
    commandId:resolveCmd,
    action:{kind:"resolveRecovery",disposition:"retain_uncertainty_and_stop",acknowledgePossibleDuplication:false,
      cardId:card.cardId,version:card.version,operationId:card.operationId,evidenceDigest:card.evidenceDigest,jobRevision:card.jobRevision},
  }));
  const resolvedReceipt=await db.store.transaction(c=>new JobRecovery().resolve(c,{ownerId:db.key.ownerId,jobId:affectedJobId,commandId:resolveCmd}));
  assert.equal(resolvedReceipt.outcome.kind,"applied");
  const stoppedJob=await db.store.transaction(c=>db.jobs.get(c,db.key.ownerId,affectedJobId));
  assert.equal(stoppedJob.desired,"stopped");assert.equal(stoppedJob.work,"blocked");assert.equal(stoppedJob.execution.kind,"stopped");
  const {rows:[qRow]}=await db.pool.query("SELECT resolved_at,resolution_command_id FROM birbcrew_ts.job_restore_quarantines WHERE quarantine_id=$1",[card.operationId]);
  assert.ok(qRow.resolved_at);assert.equal(qRow.resolution_command_id,resolveCmd);
});

test("second restore supersedes unresolved quarantine and resolving quarantine restores displaced local recovery card", async t => {
  const db = await controllerFixture(t);
  await db.controller().tick(db.key, db.context);
  const jobId = db.key.jobId;
  const cmd = randomUUID();
  await db.auth.within(db.actor.header, (c, actor) => db.jobs.admit(c, actor, jobId,
    { commandId: cmd, action: { kind: "message", text: "Check https://github.com/owned-fixture/repository/issues/11" } }));
  await db.store.transaction(c => new JobCommands().applyMessage(c, { ownerId: db.key.ownerId, jobId, commandId: cmd }));
  assert.equal((await db.store.transaction(c => new JobPublication().prepareRepository(c, { ownerId: db.key.ownerId, jobId, repository, transport: "ssh" }))).kind, "bound");

  // Seed an uncertain local model segment on this job so it already has a local recovery card.
  const localSegId = randomUUID();
  const { rows: [jobRow] } = await db.pool.query("SELECT active_episode_id FROM birbcrew_ts.coding_jobs WHERE job_id=$1", [jobId]);
  const exec = await db.store.transaction(c => new JobExecutions().acquire(c, { ownerId: db.key.ownerId, jobId }));
  assert.equal(exec.kind, "acquired");
  const { rows: [execRow] } = await db.pool.query("SELECT worker_id,generation FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind'<>'released' LIMIT 1", [jobId]);
  await db.pool.query(`INSERT INTO birbcrew_ts.job_model_segments(segment_id,owner_id,job_id,episode_id,generation,worker_id,session_id,input_digest,model_digest,purpose,state)
    VALUES($1,$2,$3,$4,$5,$6,$7,repeat('f',64),repeat('e',64),'{"kind":"coding"}'::jsonb,'{"kind":"started"}'::jsonb)`,
    [localSegId, db.key.ownerId, jobId, jobRow.active_episode_id, execRow.generation, execRow.worker_id, randomUUID()]);
  await db.store.transaction(async c => {
    const j = await db.jobs.get(c, db.key.ownerId, jobId, true);
    await db.jobs.transition(c, db.key.ownerId, jobId, { desired: j.desired, work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(localSegId) } });
    await new JobRecovery().open(c, { ownerId: db.key.ownerId, jobId });
  });

  const plan = [{ repository, repositoryId: 2, principalId: 1, jobs: [{ jobId, branch: `codex/crew-${jobId}`, commit: null, pulls: [] }] }];
  const observed = { repository: facts, principal, branches: [{ ref: `refs/heads/codex/crew-${jobId}`, object: { type: "commit" as const, sha: "d".repeat(40) } }], pulls: [] };

  // First restore + review + activation -> creates first quarantine (unresolved).
  const first = await controlledRestore(t, db.pool);
  await first.accept();
  const h1 = await first.historyBinding();
  await first.recovery.bindRestoredHistory(h1, async () => h1.observations);
  const inv1 = await first.recovery.inventoryRestoredGitHub(plan, async () => observed);
  await first.recovery.reviewRestoredGitHub({ inventoryDigest: inv1.inventoryDigest, quarantinedJobs: [jobId], acknowledgedUnmatchedIssues: [] });
  await first.recovery.resume(first.hooks, first.manifest);
  const { rows: [q1] } = await db.pool.query<{ quarantine_id: string }>("SELECT quarantine_id FROM birbcrew_ts.job_restore_quarantines WHERE job_id=$1 AND resolved_at IS NULL AND superseded_at IS NULL", [jobId]);
  assert.ok(q1);

  // Second restore while q1 is still unresolved -> supersedes q1 cleanly without 23505!
  const second = await controlledRestore(t, db.pool);
  await second.accept();
  const h2 = await second.historyBinding();
  await second.recovery.bindRestoredHistory(h2, async () => h2.observations);
  const inv2 = await second.recovery.inventoryRestoredGitHub(plan, async () => observed);
  await second.recovery.reviewRestoredGitHub({ inventoryDigest: inv2.inventoryDigest, quarantinedJobs: [jobId], acknowledgedUnmatchedIssues: [] });
  await second.recovery.resume(second.hooks, second.manifest);

  const { rows: qAll } = await db.pool.query<{ quarantine_id: string; superseded_at: Date | null }>("SELECT quarantine_id,superseded_at FROM birbcrew_ts.job_restore_quarantines WHERE job_id=$1 ORDER BY created_at", [jobId]);
  assert.equal(qAll.length, 2);
  assert.ok(qAll[0].superseded_at, "First unresolved quarantine must be marked superseded");
  assert.equal(qAll[1].superseded_at, null);

  // While quarantined with a captured active execution, JobExecutions.acquire MUST return parked (never existing)!
  assert.deepEqual(
    await db.store.transaction(c => new JobExecutions().acquire(c, { ownerId: db.key.ownerId, jobId })),
    { kind: "parked" },
    "Quarantined job with captured active execution must still return parked from acquire",
  );

  // Owner resolves the active second quarantine -> displaced local recovery card is restored!
  const owner = await enrolled(db.auth, db.key.ownerId);
  const { rows: [qCardRow] } = await db.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [jobId]);
  const qCard = recoveryCardSchema.parse(qCardRow.body);
  assert.equal(qCard.operationId, qAll[1].quarantine_id);
  const resolveCmd = randomUUID();
  await db.auth.within(owner.header, (c, actor) => db.jobs.admit(c, actor, jobId, {
    commandId: resolveCmd,
    action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop", acknowledgePossibleDuplication: false,
      cardId: qCard.cardId, version: qCard.version, operationId: qCard.operationId, evidenceDigest: qCard.evidenceDigest, jobRevision: qCard.jobRevision },
  }));
  const receipt = await db.store.transaction(c => new JobRecovery().resolve(c, { ownerId: db.key.ownerId, jobId, commandId: resolveCmd }));
  assert.equal(receipt.outcome.kind, "applied");
  const afterJob = await db.store.transaction(c => db.jobs.get(c, db.key.ownerId, jobId));
  assert.equal(afterJob.execution.kind, "recovery_required");
  assert.equal(afterJob.execution.operationId, localSegId, "Must restore displaced local recovery operationId");
  const { rows: [localCardRow] } = await db.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [jobId]);
  assert.ok(localCardRow, "Displaced local recovery card must be re-opened");
  assert.equal(recoveryCardSchema.parse(localCardRow.body).operationId, localSegId);
});

test("conflicting cross-repo ref stays unmatched without quarantining clean job, review retry is idempotent, and unresolved execution never synthesizes stopped", async t => {
  const db = await controllerFixture(t);
  await db.controller().tick(db.key, db.context);
  const jobA = db.key.jobId;
  const cmdA = randomUUID();
  await db.auth.within(db.actor.header, (c, actor) => db.jobs.admit(c, actor, jobA,
    { commandId: cmdA, action: { kind: "message", text: "Check https://github.com/owned-fixture/repository/issues/21" } }));
  await db.store.transaction(c => new JobCommands().applyMessage(c, { ownerId: db.key.ownerId, jobId: jobA, commandId: cmdA }));
  assert.equal((await db.store.transaction(c => new JobPublication().prepareRepository(c, { ownerId: db.key.ownerId, jobId: jobA, repository, transport: "ssh" }))).kind, "bound");

  const repoB = { host: "github.com" as const, owner: "owned-fixture", name: "other-repo" };
  const factsB = { id: 3, full_name: "owned-fixture/other-repo", html_url: "https://github.com/owned-fixture/other-repo", default_branch: "main" };
  const jobB = randomUUID(), cmdB = randomUUID();
  const { rows: [member] } = await db.pool.query<{ member_id: string }>("SELECT member_id FROM birbcrew_ts.coding_jobs WHERE job_id=$1", [jobA]);
  await db.auth.within(db.actor.header, (c, actor) => db.jobs.create(c, actor, member.member_id, {
    jobId: jobB, commandId: cmdB, title: "Clean repo B job",
    text: "Check https://github.com/owned-fixture/other-repo/issues/22",
  }));
  await db.store.transaction(async c => {
    await new JobCommands().initialize(c, { ownerId: db.key.ownerId, jobId: jobB }, { api: "fixture", provider: "fixture", id: "fixture" });
    await new JobCommands().applyMessage(c, { ownerId: db.key.ownerId, jobId: jobB, commandId: cmdB });
  });
  assert.equal((await db.store.transaction(c => new JobPublication().prepareRepository(c, { ownerId: db.key.ownerId, jobId: jobB, repository: repoB, transport: "ssh" }))).kind, "bound");

  // Seed an active execution + completed prior recovery_required state on jobA so
  // resolving quarantine while execution is unreleased must NOT synthesize stopped.
  assert.equal((await db.store.transaction(c => new JobExecutions().acquire(c, { ownerId: db.key.ownerId, jobId: jobA }))).kind, "acquired");
  const priorSettledOpId = randomUUID();
  await db.store.transaction(async c => {
    const j = await db.jobs.get(c, db.key.ownerId, jobA, true);
    await db.jobs.transition(c, db.key.ownerId, jobA, { desired: j.desired, work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(priorSettledOpId) } });
  });

  const restore = await controlledRestore(t, db.pool);
  await restore.accept();
  const h = await restore.historyBinding();
  await restore.recovery.bindRestoredHistory(h, async () => h.observations);

  const plan = [
    { repository, repositoryId: 2, principalId: 1, jobs: [{ jobId: jobA, branch: `codex/crew-${jobA}`, commit: null, pulls: [] }] },
    { repository: repoB, repositoryId: 3, principalId: 1, jobs: [{ jobId: jobB, branch: `codex/crew-${jobB}`, commit: null, pulls: [] }] },
  ];
  // Put a branch named codex/crew-<jobB> in repo A while repo B itself is completely clean!
  const inv = await restore.recovery.inventoryRestoredGitHub(plan, async targetRepo => targetRepo.name === repository.name
    ? {
        repository: facts, principal,
        branches: [
          { ref: `refs/heads/codex/crew-${jobA}`, object: { type: "commit" as const, sha: "c".repeat(40) } },
          { ref: `refs/heads/codex/crew-${jobB}`, object: { type: "commit" as const, sha: "d".repeat(40) } },
        ],
        pulls: [],
      }
    : { repository: factsB, principal, branches: [], pulls: [] });
  assert.equal(inv.status, "quarantined");

  // Review MUST quarantine ONLY jobA (NOT clean jobB) and acknowledge the cross-repo ref in repo A as unmatched!
  const reviewInput = {
    inventoryDigest: inv.inventoryDigest,
    quarantinedJobs: [jobA],
    acknowledgedUnmatchedIssues: [{
      repository, kind: "branch" as const, identity: `refs/heads/codex/crew-${jobB}`,
      reason: "unknown_or_changed" as const, jobIds: [jobB],
    }],
  };
  const rev1 = await restore.recovery.reviewRestoredGitHub(reviewInput);
  const rev2 = await restore.recovery.reviewRestoredGitHub(reviewInput);
  assert.equal(rev1.reviewDigest, rev2.reviewDigest);
  const { rows: [runRow] } = await db.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM birbcrew_ts.recovery_github_reviews rev
     JOIN birbcrew_ts.recovery_control c ON c.generation=rev.generation AND c.accepted_restore_key=rev.acceptance_key
     WHERE c.singleton AND rev.status='reviewed'`);
  assert.equal(runRow.n, 1, "Exact review retry must be idempotent and not append duplicate reviewed rows");

  await restore.recovery.resume(restore.hooks, restore.manifest);
  // Clean jobB stays unquarantined and eligible!
  assert.equal((await db.store.transaction(c => db.jobs.get(c, db.key.ownerId, jobB))).execution.kind, "idle");

  // Resolve jobA quarantine while its execution is still active -> must transition to stopping (NOT stopped)!
  const owner = await enrolled(db.auth, db.key.ownerId);
  const { rows: [cardRow] } = await db.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [jobA]);
  const card = recoveryCardSchema.parse(cardRow.body);
  const stopCmd = randomUUID();
  await db.auth.within(owner.header, (c, actor) => db.jobs.admit(c, actor, jobA, {
    commandId: stopCmd,
    action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop", acknowledgePossibleDuplication: false,
      cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision },
  }));
  assert.equal((await db.store.transaction(c => new JobRecovery().resolve(c, { ownerId: db.key.ownerId, jobId: jobA, commandId: stopCmd }))).outcome.kind, "applied");
  const afterA = await db.store.transaction(c => db.jobs.get(c, db.key.ownerId, jobA));
  assert.equal(afterA.desired, "stopped");
  assert.equal(afterA.execution.kind, "stopping", "Must keep non-terminal stopping state while an execution row remains unreleased");

  // Once the remaining execution is released, confirmStop must honor the resolved
  // quarantine's Stop consent and transition the job cleanly to stopped.
  const activeExec = await db.store.transaction(c => new JobExecutions().get(c, { ownerId: db.key.ownerId, jobId: jobA }));
  assert.ok(activeExec);
  const { rows: [ctrl] } = await db.pool.query<{ installationId: string }>(
    `SELECT installation_id AS "installationId" FROM birbcrew_ts.recovery_control WHERE singleton`);
  const execScope = { ownerId: db.key.ownerId, jobId: jobA, generation: activeExec.generation, workerId: activeExec.workerId };
  const termination = { ...db.proof, workerId: activeExec.workerId };
  await db.store.transaction(c => new JobExecutions().prepareRelease(c, { ...execScope, termination }));
  await db.store.transaction(c => new JobExecutions().release(c, {
    ...execScope, termination, installationId: ctrl.installationId,
    effects: controlledCleanup({ installationId: ctrl.installationId, jobId: jobA, generation: activeExec.generation, adoptionId: activeExec.adoptionId }),
  }));
  const confirmed = await db.store.transaction(c => new JobRecovery().confirmStop(c, execScope));
  assert.equal(confirmed.execution.kind, "stopped", "confirmStop must settle stopping->stopped after releasing execution under resolved quarantine");
});

test("multi-issue quarantine with supplementary emoji across 256-byte handle boundary activates cleanly, failed re-inventory invalidates prior review, and confirmStop refuses active quarantine", async t => {
  const db = await controllerFixture(t);
  await db.controller().tick(db.key, db.context);
  const jobId = db.key.jobId;
  const cmd = randomUUID();
  await db.auth.within(db.actor.header, (c, actor) => db.jobs.admit(c, actor, jobId,
    { commandId: cmd, action: { kind: "message", text: "Check https://github.com/owned-fixture/repository/issues/31" } }));
  await db.store.transaction(c => new JobCommands().applyMessage(c, { ownerId: db.key.ownerId, jobId, commandId: cmd }));
  assert.equal((await db.store.transaction(c => new JobPublication().prepareRepository(c, { ownerId: db.key.ownerId, jobId, repository, transport: "ssh" }))).kind, "bound");

  const restore = await controlledRestore(t, db.pool);
  await restore.accept();
  const h = await restore.historyBinding();
  await restore.recovery.bindRestoredHistory(h, async () => h.observations);

  // Build an unattributed branch ref whose formatted attemptHandle puts a 4-byte
  // supplementary Unicode emoji (🚀) straddling the 256-byte preview boundary!
  // Prefix: "owned-fixture/repository:branch:refs/heads/codex/crew-" (54 ASCII bytes)
  const emojiRef = `refs/heads/codex/crew-${"x".repeat(200)}🚀tail`;
  const stamp = "2026-12-08T00:00:00Z";
  const plan = [{ repository, repositoryId: 2, principalId: 1, jobs: [{ jobId, branch: `codex/crew-${jobId}`, commit: null, pulls: [] }] }];
  const observed = {
    repository: facts, principal,
    branches: [
      { ref: `refs/heads/codex/crew-${jobId}`, object: { type: "commit" as const, sha: "a".repeat(40) } },
      { ref: emojiRef, object: { type: "commit" as const, sha: "b".repeat(40) } },
    ],
    pulls: [{
      pull: githubCompactPullFor({
        id: 202, number: 2, node_id: "PR_2", state: "open", draft: true, title: "Multi-issue PR", body: "", user: principal,
        head: { ref: `codex/crew-${jobId}`, sha: "a".repeat(40), repo: facts },
        base: { ref: "main", sha: "c".repeat(40), repo: facts },
        html_url: `${facts.html_url}/pull/2`, created_at: stamp, updated_at: stamp, merged_at: null,
      }),
      marker: { jobId, operationId: randomUUID() }, mentionsOwnership: true,
    }],
  };

  assert.deepEqual(await restore.recovery.inspectRestoredGitHubInventory(), { status: "absent" });
  const inv1 = await restore.recovery.inventoryRestoredGitHub(plan, async () => observed);
  assert.equal(inv1.status, "quarantined");
  assert.ok(inv1.requiredReview);
  const statusUnreviewed = await restore.recovery.inspectRestoredGitHubInventory();
  assert.equal(statusUnreviewed.status, "current");
  assert.equal(statusUnreviewed.reviewed, false);
  await restore.recovery.reviewRestoredGitHub(inv1.requiredReview);
  const statusReviewed = await restore.recovery.inspectRestoredGitHubInventory();
  assert.equal(statusReviewed.status, "current");
  assert.equal(statusReviewed.reviewed, true);

  // A subsequent failed re-inventory MUST durably invalidate the prior accepted review!
  await assert.rejects(restore.recovery.inventoryRestoredGitHub(plan, async () => { throw new Error("network_failure"); }), /network_failure/);
  assert.deepEqual(await restore.recovery.inspectRestoredGitHubInventory(), { status: "stale" });
  await assert.rejects(restore.recovery.resume(restore.hooks, restore.manifest), /missing or quarantined/,
    "Failed re-inventory must invalidate earlier review so resume cannot activate stale approval");

  // Re-run inventory cleanly, review, and activate with 3 issues including the emoji handle!
  const inv2 = await restore.recovery.inventoryRestoredGitHub(plan, async () => observed);
  assert.equal(inv2.status, "quarantined");
  assert.ok(inv2.requiredReview);
  await restore.recovery.reviewRestoredGitHub(inv2.requiredReview);
  await restore.recovery.resume(restore.hooks, restore.manifest);

  const { rows: [cardRow] } = await db.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [jobId]);
  const card = recoveryCardSchema.parse(cardRow.body);
  assert.equal(card.attemptHandles.length, 3, "Multi-issue quarantine card must carry all 3 issue handles");
  for (const handle of card.attemptHandles) {
    assert.ok(Buffer.byteLength(handle, "utf8") <= 256, `Handle exceeded 256 UTF-8 bytes: ${Buffer.byteLength(handle, "utf8")}`);
  }

  // confirmStop must refuse to overwrite an active quarantine's recovery_required state.
  await assert.rejects(
    db.store.transaction(c => new JobRecovery().confirmStop(c, { ownerId: db.key.ownerId, jobId, generation: 1, workerId: randomUUID() })),
    /recovery_required/,
  );

  // On a restore with zero captured repository bindings, a failed first
  // inventory attempt must still block activation until a fresh inventory succeeds.
  const zeroBoundDb = await nativeDatabase(t);
  const zeroRestore = await controlledRestore(t, zeroBoundDb.pool);
  await zeroRestore.accept();
  const zh = await zeroRestore.historyBinding();
  await zeroRestore.recovery.bindRestoredHistory(zh, async () => zh.observations);
  const zeroPlan = [{ repository, repositoryId: 2, principalId: 1, jobs: [] }];
  await assert.rejects(
    zeroRestore.recovery.inventoryRestoredGitHub(zeroPlan, async () => { throw new Error("first_attempt_failed"); }),
    /first_attempt_failed/,
  );
  await assert.rejects(
    zeroRestore.recovery.resume(zeroRestore.hooks, zeroRestore.manifest),
    /missing or quarantined/,
    "Failed first inventory attempt on a 0-bound-repo restore must block resume until a fresh inventory succeeds",
  );
  const cleanZeroInv = await zeroRestore.recovery.inventoryRestoredGitHub(zeroPlan, async () => ({
    repository: facts, principal, branches: [], pulls: [],
  }));
  assert.equal(cleanZeroInv.status, "recorded");
  await zeroRestore.recovery.resume(zeroRestore.hooks, zeroRestore.manifest);
});

test("quarantine Stop cancels unstarted owner-linked children when reopening a local card and settles stopping on retry ticks without Source result replay", async t => {
  // Scenario 1 (Sol A1): owner authorizes a generation-free owner_linked child
  // before its permission is saved (so parent still has linked_successor_id IS NULL),
  // then restore quarantines the job. Resolving quarantine with Stop reopens the
  // parent's local recovery card AND immediately cancels/delivers the linked child.
  const f = await cleanupFixture(t), scopes = new JobRecoveryScopes();
  await f.release([f.attempt]);
  assert.ok(f.attempt.phase.kind === "uncertain" && f.attempt.phase.termination);
  const terminationDigest = canonicalDigest(f.attempt.phase.termination);
  const scope = await f.store.transaction(c => scopes.record(c, {
    ...f.key, installationId: f.config.installationId,
    observation: {
      jobId: f.key.jobId, generation: f.scope.generation, operationId: f.operationId, attemptId: f.operation.attemptId,
      installationId: f.config.installationId, policyDigest: "c".repeat(64), workspaceDigest: "d".repeat(64),
      inputDigest: f.operation.inputDigest, terminationDigest,
    },
  }));
  const authCmd = randomUUID();
  await f.admit({
    commandId: authCmd,
    action: {
      kind: "resolveRecovery", disposition: "authorize_linked_operation", acknowledgePossibleDuplication: true,
      cardId: f.card.cardId, version: f.card.version, operationId: f.operationId,
      evidenceDigest: f.card.evidenceDigest, jobRevision: f.card.jobRevision,
      scopeArtifactId: scope.artifactId, scopeDigest: scope.scopeDigest,
    },
  });
  await f.pool.query("UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}',$2::jsonb) WHERE command_id=$1",
    [authCmd, JSON.stringify({ kind: "applied", eventSequence: f.card.jobRevision })]);
  const child = await f.store.transaction(c => f.operations.authorizeLinked(c, {
    ...f.key, commandId: authCmd, scopeArtifactId: scope.artifactId, scopeDigest: scope.scopeDigest,
  }));
  assert.equal(child.origin.kind, "owner_linked");
  assert.equal(child.generation, null);
  assert.equal(child.state.kind, "authorized");

  // Restore + quarantine this unbound captured job via a post-RPO remote branch.
  const restore = await controlledRestore(t, f.pool);
  await restore.accept();
  const h = await restore.historyBinding();
  await restore.recovery.bindRestoredHistory(h, async () => h.observations);
  const plan = [{ repository, repositoryId: 2, principalId: 1, jobs: [] }];
  const inv = await restore.recovery.inventoryRestoredGitHub(plan, async () => ({
    repository: facts, principal,
    branches: [{ ref: `refs/heads/codex/crew-${f.key.jobId}`, object: { type: "commit", sha: "e".repeat(40) } }],
    pulls: [],
  }));
  assert.equal(inv.status, "quarantined"); assert.ok(inv.requiredReview);
  await restore.recovery.reviewRestoredGitHub(inv.requiredReview);
  await restore.recovery.resume(restore.hooks, restore.manifest);

  const freshOwner = await enrolled(f.auth, f.key.ownerId);
  const { rows: [qCardRow] } = await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [f.key.jobId]);
  const qCard = recoveryCardSchema.parse(qCardRow.body);
  const stopQCmd = randomUUID();
  await f.auth.within(freshOwner.header, (c, actor) => f.jobs.admit(c, actor, f.key.jobId, {
    commandId: stopQCmd,
    action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop", acknowledgePossibleDuplication: false,
      cardId: qCard.cardId, version: qCard.version, operationId: qCard.operationId, evidenceDigest: qCard.evidenceDigest, jobRevision: qCard.jobRevision },
  }));
  await f.store.transaction(c => new JobRecovery().resolve(c, { ...f.key, commandId: stopQCmd }));

  // Reopened local recovery card points at f.operationId, AND the generation-free authorized child was already cancelled & delivered!
  const afterQStop = await f.store.transaction(c => f.jobs.get(c, f.key.ownerId, f.key.jobId));
  assert.equal(afterQStop.execution.kind, "recovery_required");
  assert.equal(afterQStop.execution.operationId, f.operationId);
  const { rows: [childRow] } = await f.pool.query<{ kind: string; delivered: Date | null }>(
    "SELECT state->>'kind' AS kind, delivered_at AS delivered FROM birbcrew_ts.job_operations WHERE operation_id=$1", [child.operationId]);
  assert.equal(childRow.kind, "cancelled_unstarted", "Quarantine Stop reopening a local card must cancel generation-free authorized linked children");
  assert.ok(childRow.delivered, "Cancelled linked child must be delivered");

  // Scenario 2 (Sol A2): when a resolved quarantine transitions to `stopping`
  // BEFORE a controller tick runs and a delivered unacknowledged Source completion exists
  // on the same generation, a retry tick reaches scoped termination without calling runtime.acknowledge/status!
  const db2 = await controllerFixture(t, true);
  const job2Id = db2.key.jobId;
  let ackAttempted = false;
  const sourceRuntime = {
    ...db2.runtime,
    async dispatch(input: unknown) {
      const { request, ...target } = runtimeDispatch.parse(input);
      return runtimeWorkspaceAttempt.parse({
        ...target, inputDigest: canonicalDigest(request), toolKind: workspaceToolKind.parse(request.kind),
        containerName: `crew-attempt-${target.attemptId}`,
        phase: {
          kind: "completed",
          result: { text: "Source completed", isError: false },
          exit: { containerId: "a".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) },
        },
      });
    },
    async acknowledge(): Promise<never> { ackAttempted = true; throw new Error("Source ack lost before backup"); },
  };
  await assert.rejects(db2.controller(db2.profile, sourceRuntime).tick(db2.key, db2.context), /Source ack lost/);
  assert.equal(ackAttempted, true);
  // Confirm we now have an active execution AND a delivered, unsettled Source completion!
  const { rows: [unsettled] } = await db2.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM birbcrew_ts.job_operations
     WHERE job_id=$1 AND state->>'kind'='completed' AND delivered_at IS NOT NULL AND NOT birbcrew_ts.job_result_settled(job_operations)`,
    [db2.key.jobId]);
  assert.equal(unsettled.n, 1);

  const r2 = await controlledRestore(t, db2.pool);
  await r2.accept();
  const h2 = await r2.historyBinding();
  await r2.recovery.bindRestoredHistory(h2, async () => h2.observations);
  const p2 = [{ repository, repositoryId: 2, principalId: 1, jobs: [] }];
  const i2 = await r2.recovery.inventoryRestoredGitHub(p2, async () => ({
    repository: facts, principal,
    branches: [{ ref: `refs/heads/codex/crew-${job2Id}`, object: { type: "commit", sha: "e".repeat(40) } }],
    pulls: [],
  }));
  assert.equal(i2.status, "quarantined"); assert.ok(i2.requiredReview);
  await r2.recovery.reviewRestoredGitHub(i2.requiredReview);
  await r2.recovery.resume(r2.hooks, r2.manifest);

  const owner2 = await enrolled(db2.auth, db2.key.ownerId);
  const { rows: [q2Row] } = await db2.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL AND body->>'kind'='recovery'", [job2Id]);
  const q2Card = recoveryCardSchema.parse(q2Row.body);
  const stop2Cmd = randomUUID();
  await db2.auth.within(owner2.header, (c, actor) => db2.jobs.admit(c, actor, job2Id, {
    commandId: stop2Cmd,
    action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop", acknowledgePossibleDuplication: false,
      cardId: q2Card.cardId, version: q2Card.version, operationId: q2Card.operationId, evidenceDigest: q2Card.evidenceDigest, jobRevision: q2Card.jobRevision },
  }));
  // Commit quarantine Stop BEFORE running controller.tick() (simulating a retry tick!).
  await db2.store.transaction(c => new JobRecovery().resolve(c, { ...db2.key, commandId: stop2Cmd }));
  assert.equal((await db2.store.transaction(c => db2.jobs.get(c, db2.key.ownerId, job2Id))).execution.kind, "stopping");
  // db2.runtime.acknowledge and db2.runtime.status both throw if called — tick must reach terminate & stopped directly!
  await db2.controller().tick(db2.key, db2.context);
  assert.equal((await db2.store.transaction(c => db2.jobs.get(c, db2.key.ownerId, job2Id))).execution.kind, "stopped");
  assert.ok(db2.events.includes("terminate"));
});
