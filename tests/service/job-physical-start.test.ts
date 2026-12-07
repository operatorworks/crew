import { syntheticPublicationGrant, syntheticPublicationOwner, syntheticPublicationControl } from "./job-publication-grant-fixture.ts";
import { physicalStartCatalogDigest } from "../../src/service/job-tool-catalog.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { enrolled, nativeDatabase } from "./native-fixtures.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobOperations, OperationRefused } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { physicalStartRequest, physicalStartTarget, physicalStartProtocol } from "../../src/service/job-physical-start-contract.ts";
import { runtimeStartRequest,runtimeStartServiceReply,runtimeStartReplyMatches } from "../../src/service/job-runtime-start-contract.ts";
import { InstallationMaintenance } from "../../src/service/installation-maintenance.ts";

test("watch preflight refuses each disabled admission guard and a missing control inspector", async t => {
  const {pool} = await nativeDatabase(t), starts = new JobPhysicalStarts(pool);
  await starts.assertWatchControls();
  for (const [table, trigger] of [
    ["job_operations", "watch_operation_origin"], ["job_operations", "watch_operation_first_start"],
    ["job_watch_reads", "watch_publication_read_binding"], ["job_executions", "watch_execution_guard"],
    ["job_watch_cycles", "watch_owner_admission"], ["job_operations", "watch_owner_first_start"],
  ]) {
    await pool.query(`ALTER TABLE birbcrew_ts.${table} DISABLE TRIGGER ${trigger}`);
    await assert.rejects(starts.assertWatchControls(), PhysicalStartRefused);
    await pool.query(`ALTER TABLE birbcrew_ts.${table} ENABLE TRIGGER ${trigger}`);
    await starts.assertWatchControls();
  }
  await pool.query("DROP FUNCTION birbcrew_ts.inspect_job_watch_controls()");
  await assert.rejects(starts.assertWatchControls(), PhysicalStartRefused);
});

async function fixture(t: TestContext,dispatch = true,firstStart: typeof physicalStartProtocol.options[number] = "sql_nonce_v1") {
  const { store, auth, pool } = await nativeDatabase(t), actor = await enrolled(auth), jobs = new JobStore(), journal = new JobOperations();
  const member = await store.spawn({ ownerId: actor.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" }), jobId = randomUUID();
  await auth.within(actor.header,(db,device) => jobs.create(db,device,member.memberId,{ jobId, commandId: randomUUID(), title: "First start", text: "Controlled SQL fixture; no process is launched" }));
  const job = await store.transaction(db => jobs.get(db,actor.ownerId,jobId));
  const generation = await store.transaction(db => journal.adopt(db,{ ownerId: actor.ownerId, jobId, previousGeneration: 0, adoptionId: randomUUID() }));
  const scope = { ownerId: actor.ownerId, jobId, generation };
  const operation = await store.transaction(db => journal.reserve(db,{ ...scope, episodeId: job.activeEpisode, nativeCallId: "first-start", kind: "command",
    input: { command: "printf fixture", purpose: "test", cwd: "." }, firstStart }));
  const target = { ...scope, operationId: operation.operationId, attemptId: operation.attemptId };
  if (dispatch) await store.transaction(db => journal.claimStart(db,{ ...target, firstStart }));
  const { rows: [control] } = await pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control WHERE singleton');
  const request = physicalStartRequest.parse({ ...target, backend: operation.backend, inputDigest: operation.inputDigest, preparedDigest: operation.preparedDigest,
    ...control, nonce: randomBytes(32).toString("hex") });
  const starts = new JobPhysicalStarts(pool), probe = physicalStartTarget.strip().parse(request);
  return { pool, store, auth, actor, jobs, journal, scope, target, request, probe, starts };
}

test("independent SQL first start commits one immutable claim without changing logical operation facts", async t => {
  const f = await fixture(t), key = { ownerId: f.scope.ownerId, operationId: f.target.operationId }, before = await f.store.transaction(db => f.journal.get(db,key));
  assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "unclaimed" });
  const claimed = await f.starts.claim(f.request); assert.equal(claimed.kind,"claimed");
  assert.equal(claimed.receipt.catalogDigest,physicalStartCatalogDigest);
  assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "spent", receipt: claimed.receipt });
  const repeated = await new JobPhysicalStarts(f.pool).claim({ ...f.request, nonce: "f".repeat(64) });
  assert.deepEqual(repeated,{ kind: "spent", receipt: claimed.receipt });
  assert.deepEqual(await f.store.transaction(db => f.journal.get(db,key)),before);
  const { rows: [actual] } = await f.pool.query("SELECT physical_start_nonce,count(*) OVER()::int AS operations FROM birbcrew_ts.job_operations");
  assert.equal(actual.physical_start_nonce,f.request.nonce); assert.equal(actual.operations,1);
});

test("maintenance refuses a fresh physical nonce while preserving a historical spent receipt", async t => {
  const f = await fixture(t), maintenance = new InstallationMaintenance(f.pool), holdId = randomUUID();
  await maintenance.begin({ holdId, purpose: "backup" });
  await assert.rejects(f.starts.claim(f.request), PhysicalStartRefused);
  assert.deepEqual(await f.starts.inspect(f.probe), { kind: "unclaimed" });
  await maintenance.release(holdId);
  const started = await f.starts.claim(f.request); assert.equal(started.kind, "claimed");
  await maintenance.begin({ holdId: randomUUID(), purpose: "backup" });
  assert.deepEqual(await f.starts.claim(f.request), { kind: "spent", receipt: started.receipt });
});

test("runtime start proxy binds the full request and preserves spent as a historical fact rather than fresh permission",async t=>{
  const f=await fixture(t),request=runtimeStartRequest.parse(f.request);
  const claimed=await f.starts.claim(request),reply=runtimeStartServiceReply.parse({version:1,request,decision:claimed});
  assert.equal(runtimeStartReplyMatches(request,reply),true);
  const nonce=(request.nonce[0]==="0"?"1":"0")+request.nonce.slice(1),retry={...request,nonce};
  assert.equal(runtimeStartReplyMatches(retry,{...reply,request:retry}),false,"An echoed request cannot relabel an old claimed grant");
  const spent=await f.starts.claim(retry);assert.equal(spent.kind,"spent");
  assert.equal(runtimeStartReplyMatches(retry,{version:1,request:retry,decision:spent}),true);
  assert.equal(spent.receipt.nonce,request.nonce,"The historical receipt retains its original nonce");
  for(const changed of [{...request,jobId:randomUUID()},{...request,attemptId:randomUUID()},{...request,inputDigest:"f".repeat(64)}])
    assert.equal(runtimeStartReplyMatches(changed,{...reply,request:changed}),false);
  assert.equal(runtimeStartReplyMatches(request,{...reply,decision:{...claimed,receipt:{...claimed.receipt,catalogDigest:"f".repeat(64)}}}),false);
  assert.equal(runtimeStartRequest.safeParse({...request,backend:"broker"}).success,false);
});

test("competing physical first-start requests produce one grant and one spent receipt", async t => {
  const f = await fixture(t), decisions = await Promise.all([f.starts.claim(f.request),f.starts.claim({ ...f.request, nonce: "e".repeat(64) })]);
  assert.equal(decisions.filter(value => value.kind === "claimed").length,1);
  assert.equal(decisions.filter(value => value.kind === "spent").length,1);
  assert.deepEqual(decisions[0].receipt,decisions[1].receipt);
});

test("read seals survive Resume and a fresh physical service without blocking the newer epoch", async t => {
  const f = await fixture(t), query = { scope: { jobId: f.scope.jobId, generation: f.scope.generation },
    identity: { installationId: f.request.installationId, instanceId: f.request.instanceId, policyDigest: "e".repeat(64) } };
  const epoch = async () => Number((await f.pool.query("SELECT read_epoch FROM birbcrew_ts.job_execution_authority WHERE job_id=$1", [f.scope.jobId])).rows[0].read_epoch);
  const admit = (kind: "pause" | "resume" | "stop") => f.auth.within(f.actor.header, (db, device) =>
    f.jobs.admit(db, device, f.scope.jobId, { commandId: randomUUID(), action: { kind } }));
  const before = await epoch(); assert.equal((await f.starts.readSeal(query)).sealedThrough, 0);
  await admit("pause");
  const paused = await f.starts.readSeal(query);
  assert.ok(paused.sealedThrough >= before); assert.equal(paused.sealedThrough, await epoch() - 1);
  await admit("resume");
  const resumedEpoch = await epoch(); assert.ok(resumedEpoch > paused.sealedThrough);
  assert.deepEqual(await new JobPhysicalStarts(f.pool).readSeal(query), paused);
  await admit("pause");
  assert.equal((await f.starts.readSeal(query)).sealedThrough, resumedEpoch);
  await admit("resume");
  const stoppingEpoch = await epoch(); await admit("stop");
  const stopped = await f.starts.readSeal(query); assert.equal(stopped.sealedThrough, stoppingEpoch);
  const key = [f.scope.jobId, f.scope.generation];
  for (const sql of [
    "UPDATE birbcrew_ts.job_remote_read_seals SET sealed_through=0 WHERE job_id=$1 AND generation=$2",
    "UPDATE birbcrew_ts.job_remote_read_seals SET sealed_through=9007199254740991 WHERE job_id=$1 AND generation=$2",
    "UPDATE birbcrew_ts.job_remote_read_seals SET instance_id=gen_random_uuid() WHERE job_id=$1 AND generation=$2",
    "DELETE FROM birbcrew_ts.job_remote_read_seals WHERE job_id=$1 AND generation=$2",
  ]) await assert.rejects(f.pool.query(sql, key), { code: "23514" });
  await assert.rejects(f.pool.query("TRUNCATE birbcrew_ts.job_remote_read_seals"), { code: "23514" });
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton", [randomUUID()]);
  assert.deepEqual(await new JobPhysicalStarts(f.pool).readSeal(query), stopped, "Termination can read its boundary during a freeze");
  assert.equal((await f.starts.readSeal({ ...query, scope: { ...query.scope, generation: 2 } })).sealedThrough, 0);
  assert.equal((await f.starts.readSeal({ ...query, identity: { ...query.identity, instanceId: randomUUID() } })).sealedThrough, 0);
});

test("a legacy runtime dispatch cannot acquire a new first-start grant", async t => {
  const f = await fixture(t,true,"legacy_runtime");
  await assert.rejects(f.starts.claim(f.request),PhysicalStartRefused);
  await assert.rejects(f.starts.inspect(f.probe),PhysicalStartRefused);
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET physical_start_protocol='sql_nonce_v1' WHERE operation_id=$1",[f.target.operationId]),{ code: "23514" });
});

test("the ordinary runtime dispatch path cannot start a reservation for the SQL-gated protocol", async t => {
  const f = await fixture(t,false);
  await assert.rejects(f.store.transaction(db => f.journal.claimStart(db,f.target)),error => error instanceof OperationRefused && error.code === "operation_conflict");
  assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "unclaimed" });
  await f.store.transaction(db => f.journal.claimStart(db,{ ...f.target, firstStart: "sql_nonce_v1" }));
  assert.equal((await f.starts.claim(f.request)).kind,"claimed");
});

test("both digests, stable target, backend and installation epoch are checked before any claim", async t => {
  const f = await fixture(t);
  for (const request of [
    { ...f.request, inputDigest: "0".repeat(64) }, { ...f.request, preparedDigest: "0".repeat(64) },
    { ...f.request, attemptId: randomUUID() }, { ...f.request, operationId: randomUUID() },
    { ...f.request, jobId: randomUUID() }, { ...f.request, generation: 2 },
    { ...f.request, installationId: randomUUID() }, { ...f.request, instanceId: randomUUID() },
  ]) await assert.rejects(f.starts.claim(request),PhysicalStartRefused);
  await assert.rejects(f.pool.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2)",
    [JSON.stringify({ ...f.request, backend: "broker" }),physicalStartCatalogDigest]),{ code: "55000" });
  await assert.rejects(f.pool.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2)",[JSON.stringify(f.request),"0".repeat(64)]),{ code: "55000" });
  assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "unclaimed" });
});

test("an uncommitted logical dispatch cannot authorize physical work", async t => {
  const f = await fixture(t,false), writer = await f.pool.connect(); let decision;
  try {
    await writer.query("BEGIN"); await f.journal.claimStart(writer,{ ...f.target, firstStart: "sql_nonce_v1" });
    const pending = f.starts.claim(f.request).then(value => ({ kind: "returned", value }),() => ({ kind: "refused" }));
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      const { rowCount } = await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%claim_job_physical_start%' LIMIT 1");
      if (rowCount) { waiting = true; break; } await delay(10);
    }
    assert.equal(waiting,true); await writer.query("ROLLBACK"); decision = await pending;
  } finally { await writer.query("ROLLBACK"); writer.release(); }
  assert.deepEqual(decision,{ kind: "refused" }); assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "unclaimed" });
});

test("a failed commit cannot return launch permission even after SQL produced a claimed row", async t => {
  const f = await fixture(t);
  await f.pool.query("CREATE TABLE birbcrew_ts.fixture_committed_nonce(nonce text PRIMARY KEY)");
  await f.pool.query(`ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT fixture_commit_nonce
    FOREIGN KEY(physical_start_nonce) REFERENCES birbcrew_ts.fixture_committed_nonce(nonce) DEFERRABLE INITIALLY DEFERRED`);
  await assert.rejects(f.starts.claim(f.request),PhysicalStartRefused);
  assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "unclaimed" });
  await f.pool.query("INSERT INTO birbcrew_ts.fixture_committed_nonce VALUES($1)",[f.request.nonce]);
  assert.equal((await f.starts.claim(f.request)).kind,"claimed");
});

test("owner steering, Pause, a higher generation and recovery holds stop a fresh physical claim", async t => {
  for (const action of ["message","pause","generation","recovery"] as const) await t.test(action,async t => {
    const f = await fixture(t);
    if (action === "message" || action === "pause") await f.auth.within(f.actor.header,(db,device) => f.jobs.admit(db,device,f.scope.jobId,
      { commandId: randomUUID(), action: action === "pause" ? { kind: "pause" } : { kind: "message", text: "New owner steering" } }));
    if (action === "generation") await f.pool.query("UPDATE birbcrew_ts.job_execution_authority SET generation=generation+1 WHERE job_id=$1",[f.scope.jobId]);
    if (action === "recovery") await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton",[randomUUID()]);
    await assert.rejects(f.starts.claim(f.request),PhysicalStartRefused);
    assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "unclaimed" });
  });
});

test("claimed metadata cannot be cleared or replaced and remains read-only evidence under a recovery hold", async t => {
  const f = await fixture(t), first = await f.starts.claim(f.request);
  for (const update of [
    "physical_start_protocol='legacy_runtime'",
    "physical_start_nonce=NULL,physical_start_installation_id=NULL,physical_start_instance_id=NULL,physical_start_catalog_digest=NULL,physical_start_claimed_at=NULL",
    "physical_start_nonce=repeat('0',64)","physical_start_installation_id=gen_random_uuid()","physical_start_instance_id=gen_random_uuid()",
    "physical_start_catalog_digest=repeat('0',64)","physical_start_claimed_at=clock_timestamp()",
  ]) await assert.rejects(f.pool.query(`UPDATE birbcrew_ts.job_operations SET ${update} WHERE operation_id=$1`,[f.target.operationId]),{ code: "23514" });
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton",[randomUUID()]);
  assert.deepEqual(await f.starts.inspect(f.probe),{ kind: "spent", receipt: first.receipt });
  assert.deepEqual(await f.starts.claim(f.request),{ kind: "spent", receipt: first.receipt });
});

test("a narrowly granted physical-service login can claim and inspect, but cannot read or rewrite the journal", async t => {
  const f = await fixture(t), role = "crew_first_start_" + randomUUID().replaceAll("-","");
  const { rows: [database] } = await f.pool.query("SELECT current_database() AS name");
  const url = new URL(process.env.BIRBCREW_TEST_DATABASE_URL ?? ""); url.pathname = "/" + database.name; url.username = role; url.password = "fixture-only-first-start";
  await f.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'fixture-only-first-start'`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO "${role}"`);
    const limited = new Pool({ connectionString: url.toString() });
    try {
      const starts = new JobPhysicalStarts(limited);
      await assert.rejects(starts.inspect(f.probe),PhysicalStartRefused);
      await assert.rejects(starts.claim(f.request),PhysicalStartRefused);
      const sealQuery = { scope: { jobId: f.scope.jobId, generation: f.scope.generation },
        identity: { installationId: f.request.installationId, instanceId: f.request.instanceId, policyDigest: "e".repeat(64) } };
      await assert.rejects(starts.readSeal(sealQuery), PhysicalStartRefused);
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_physical_start(jsonb),birbcrew_ts.claim_job_physical_start(jsonb,text) TO "${role}"`);
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_remote_read_seal(jsonb,jsonb) TO "${role}"`);
      assert.equal((await starts.claim(f.request)).kind,"claimed"); assert.equal((await starts.inspect(f.probe)).kind,"spent");
      assert.equal((await starts.readSeal(sealQuery)).sealedThrough, 0);
      await assert.rejects(limited.query("SELECT * FROM birbcrew_ts.job_remote_read_seals"), { code: "42501" });
      await assert.rejects(limited.query("SELECT input FROM birbcrew_ts.job_operations"),{ code: "42501" });
      await assert.rejects(limited.query("UPDATE birbcrew_ts.job_operations SET physical_start_nonce=NULL"),{ code: "42501" });
    } finally { await limited.end(); }
  } finally { await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
});

test("publication grant inspection returns no grant when its independent commit fails",async t=>{
  const {pool}=await nativeDatabase(t),starts=new JobPhysicalStarts(pool),{request,inspection}=syntheticPublicationGrant();
  await assert.rejects(starts.inspectPublicationGrant(request),PhysicalStartRefused,"An absent applied child cannot authorize a grant");
  // Replace this isolated database's inspector solely to exercise the real
  // connection/COMMIT boundary with valid, explicitly controlled result data.
  await pool.query("CREATE TABLE birbcrew_ts.fixture_grant_response(response jsonb NOT NULL)");
  await pool.query("INSERT INTO birbcrew_ts.fixture_grant_response VALUES($1)",[inspection]);
  await pool.query("CREATE TABLE birbcrew_ts.fixture_grant_parent(id integer PRIMARY KEY)");
  await pool.query(`CREATE TABLE birbcrew_ts.fixture_grant_commit(id integer REFERENCES birbcrew_ts.fixture_grant_parent(id) DEFERRABLE INITIALLY DEFERRED)`);
  await pool.query(`CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_publication_grant(request jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO birbcrew_ts.fixture_grant_commit VALUES(1);
      RETURN (SELECT response FROM birbcrew_ts.fixture_grant_response); END $$`);
  await assert.rejects(starts.inspectPublicationGrant(request),PhysicalStartRefused);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.fixture_grant_commit")).rows[0].n,0);
  await pool.query("INSERT INTO birbcrew_ts.fixture_grant_parent VALUES(1)");
  assert.deepEqual(await starts.inspectPublicationGrant(request),inspection);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.fixture_grant_commit")).rows[0].n,1);
});

test("named publication adoption returns no authority before its independent inspection commits",async t=>{
  const {pool}=await nativeDatabase(t),starts=new JobPhysicalStarts(pool),{adoption,inspection}=syntheticPublicationOwner();
  await assert.rejects(starts.inspectPublicationOwner(adoption),PhysicalStartRefused,"A grant does not supply a live named execution slot");
  await assert.rejects(pool.query("SELECT birbcrew_ts.inspect_job_publication_owner($1)",[adoption]),{code:"55000"});
  await pool.query("CREATE TABLE birbcrew_ts.fixture_owner_response(response jsonb NOT NULL)");
  await pool.query("INSERT INTO birbcrew_ts.fixture_owner_response VALUES($1)",[inspection]);
  await pool.query("CREATE TABLE birbcrew_ts.fixture_owner_parent(id integer PRIMARY KEY)");
  await pool.query("CREATE TABLE birbcrew_ts.fixture_owner_commit(id integer REFERENCES birbcrew_ts.fixture_owner_parent(id) DEFERRABLE INITIALLY DEFERRED)");
  await pool.query(`CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_publication_owner(request jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO birbcrew_ts.fixture_owner_commit VALUES(1);
      RETURN (SELECT response FROM birbcrew_ts.fixture_owner_response); END $$`);
  await assert.rejects(starts.inspectPublicationOwner(adoption),PhysicalStartRefused);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.fixture_owner_commit")).rows[0].n,0);
  await pool.query("INSERT INTO birbcrew_ts.fixture_owner_parent VALUES(1)");
  const wrong={...adoption,workerId:randomUUID()};
  await assert.rejects(starts.inspectPublicationOwner(wrong),PhysicalStartRefused,"A returned proof for another worker cannot authorize adoption");
  assert.deepEqual(await starts.inspectPublicationOwner(adoption),inspection);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.fixture_owner_commit")).rows[0].n,1);
});

test("partial owner adoption control requires an independently committed exact slot",async t=>{
  const {pool}=await nativeDatabase(t),starts=new JobPhysicalStarts(pool),{scope,inspection}=syntheticPublicationControl();
  await assert.rejects(starts.inspectPublicationControl(scope),PhysicalStartRefused,"A future generation alone is no control authority");
  await assert.rejects(pool.query("SELECT birbcrew_ts.inspect_job_publication_control($1)",[scope]),{code:"55000"});
  await pool.query("CREATE TABLE birbcrew_ts.fixture_control_response(response jsonb NOT NULL)");
  await pool.query("INSERT INTO birbcrew_ts.fixture_control_response VALUES($1)",[inspection]);
  await pool.query("CREATE TABLE birbcrew_ts.fixture_control_parent(id integer PRIMARY KEY)");
  await pool.query("CREATE TABLE birbcrew_ts.fixture_control_commit(id integer REFERENCES birbcrew_ts.fixture_control_parent(id) DEFERRABLE INITIALLY DEFERRED)");
  await pool.query(`CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_publication_control(scope jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO birbcrew_ts.fixture_control_commit VALUES(1);
      RETURN (SELECT response FROM birbcrew_ts.fixture_control_response); END $$`);
  await assert.rejects(starts.inspectPublicationControl(scope),PhysicalStartRefused);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.fixture_control_commit")).rows[0].n,0);
  await pool.query("INSERT INTO birbcrew_ts.fixture_control_parent VALUES(1)");
  await assert.rejects(starts.inspectPublicationControl({...scope,generation:scope.generation+1}),PhysicalStartRefused);
  assert.deepEqual(await starts.inspectPublicationControl(scope),inspection);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.fixture_control_commit")).rows[0].n,1);
});
