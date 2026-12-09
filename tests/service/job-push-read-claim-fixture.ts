import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { z } from "zod";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts, PhysicalStartRefused } from "../../src/service/job-physical-start.ts";
import { pushReadPermissionTarget, pushReadReceipt, pushReadbackJournal, pushReadbackCompletion, pushReconciledRetirement } from "../../src/service/job-publication-readback-contract.ts";
import { preparePushReadbackJournal } from "./job-push-readback-sql-fixture.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { preparePublicationSource } from "../../src/service/job-publication-source.ts";
import { JobController } from "../../src/service/job-activities.ts";
import type { JobEffects } from "../../src/service/job-effects.ts";
import { controlledEffects, controlledCleanup } from "./job-effects-fixture.ts";
import { brokerApiReplies } from "../../src/service/job-broker-api-contract.ts";

/** Independent COMMIT boundaries and owner adoption are real. All original,
 * reader and remote process metadata remains controlled in this SQL proof. */
export async function exerciseCommittedPushAdoption(input: Parameters<typeof preparePushReadbackJournal>[1], control?: "pause" | "stop") {
  const { f, scope } = input, requests = f.requests(), journal = new JobOperations(), starts = new JobPhysicalStarts(f.pool);
  const { key, reserved, phase, uncertain } = await f.store.transaction(db => preparePushReadbackJournal(db, input));
  const first = reserved.probes[0]; assert.ok(first?.kind === "reserved");
  const permission = first.permission, target = pushReadPermissionTarget(permission), jobKey = { ownerId: key.ownerId, jobId: key.jobId };
  const held = { kind: "held", target, reason: "not_terminal" };
  const originalHeld = { kind: "held", target: permission.original, reason: "not_acknowledged" };
  assert.deepEqual(await starts.inspectOriginalRetirement(permission.original), originalHeld);
  assert.deepEqual(await starts.inspectPushReadRetirement(target), held);
  const decision = await starts.claimPushRead({ ...target, installationId: permission.installationId, instanceId: permission.instanceId, nonce: "8".repeat(64) });
  assert.equal(decision.kind, "claimed");
  const handle = { ...phase.handle, attemptId: permission.probeId, nonce: decision.receipt.nonce,
    views: { ...phase.handle.views, mode: "read_only" }, supervisor: { ...phase.handle.supervisor, pid: 401 }, worker: { ...phase.handle.worker, pid: 402 }, cgroupInode: "1000" };
  const { evidenceDigest: _, ...oldDeath } = phase.death;
  const death = { ...oldDeath, attemptId: permission.probeId, cgroupInode: handle.cgroupInode,
    observedProcesses: [handle.supervisor, handle.worker], observedAt: new Date().toISOString() };
  const read = pushReadReceipt.parse({ version: 1, permission, handle, start: decision.receipt, exit: { kind: "exit", code: 0 },
    death: { ...death, evidenceDigest: canonicalDigest(death) }, outputDigest: "f".repeat(64),
    observation: { kind: "verified", target: permission.plan.target, ref: `refs/heads/codex/crew-${key.jobId}` } });
  const terminal = { kind: "read", receipt: read } as const;
  const writer = await f.pool.connect();
  try {
    await writer.query("BEGIN");
    assert.ok((await journal.recordPushReadback(writer, { ...key, terminal })).verified);
    assert.deepEqual(await starts.inspectPushReadRetirement(target), held, "Uncommitted settlement cannot authorize physical retirement");
    await writer.query("ROLLBACK");
    assert.deepEqual(await starts.inspectPushReadRetirement(target), held);
  } finally { await writer.query("ROLLBACK"); writer.release(); }
  let settled = false, dispatches = 0, inspections = 0;
  const callbacks = {
    async readRetire(input) {
      assert.deepEqual(input, target);
      assert.equal((await starts.inspectPushReadRetirement(target)).kind, "nonselected", "Controlled retirement follows independent committed SQL eligibility");
      return { kind: "removed" as const, target, certificateDigest: canonicalDigest(terminal) };
    },
    async readDispatch(input) { assert.deepEqual(input, permission); dispatches++; return { permission, phase: { kind: "completed", receipt: read } }; },
    async readStatus(input) { assert.deepEqual(input, target); inspections++; return brokerApiReplies.read_status.parse({ version: 1, action: "read_status",
      identity: { installationId: permission.installationId, instanceId: permission.instanceId, policyDigest: "e".repeat(64) }, settled,
      probe: { permission, phase: { kind: "completed", receipt: read } } }); },
  } satisfies Pick<JobEffects, "readDispatch" | "readStatus" | "readRetire">;
  const directory = await mkdtemp(join(tmpdir(), "crew-push-read-controller-"));
  try {
    const unavailable = async () => { throw new Error("A released recovery reader cannot start a model or coding effect"); };
    const entered = Promise.withResolvers<void>(), joined = Promise.withResolvers<void>(); let controls = 0;
    const controller = new JobController({ directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: permission.installationId }, { history: currentHistoryFixture,
      store: f.store, runtime: { progress: unavailable, inspectLinkedScope: unavailable, authorizeLinkedOperation: unavailable }, profile: unavailable,
      effects: { ...controlledEffects(permission.installationId, {}), ...callbacks,
        async quiesce(input) {
          assert.deepEqual(input, { jobId: key.jobId, generation: scope.generation }); controls++; entered.resolve(); await joined.promise; settled = true;
          const execution = await f.store.transaction(db => f.executions.get(db, jobKey)); assert.ok(execution);
          return controlledCleanup({ installationId: permission.installationId, jobId: key.jobId, generation: scope.generation, adoptionId: execution.adoptionId });
        },
        async status(input) { assert.deepEqual(input, { backend: "broker", input: permission.original }); return { backend: "broker", attempt: uncertain }; } },
    });
    const context = { signal: new AbortController().signal, heartbeat() {} };
    assert.equal((await controller.tick(jobKey, context)).kind, "waiting");
    assert.equal((await f.store.transaction(db => journal.pushReadback(db, key)))?.verified, null, "A returned receipt cannot win while Root cleanup is unsettled");
    if (control) {
      await f.store.transaction(db => f.jobs.admit(db, f.actor, key.jobId, { commandId: randomUUID(), action: { kind: control } }));
      let returned = false;
      const stopping = controller.tick(jobKey, context).finally(() => { returned = true; }); void stopping.catch(() => {});
      try {
        await Promise.race([entered.promise, stopping.then(() => { throw new Error("Read control returned without joining the new reader"); })]);
        assert.equal(returned, false); assert.equal(controls, 1, "A released coding certificate cannot replace fresh reader termination");
        assert.equal((await f.store.transaction(db => journal.pushReadback(db, key)))?.probes[0]?.kind, "claimed");
      } finally { joined.resolve(); }
      assert.equal((await stopping).kind, "waiting");
      const closed = await f.store.transaction(db => journal.pushReadback(db, key)); assert.ok(closed);
      assert.equal(closed.closure?.reason, control === "pause" ? "paused" : "stopped"); assert.equal(closed.verified, null);
      assert.equal(closed.probes[0]?.kind, "settled", "A cancelled reader's late exact observation is diagnostic history only");
      assert.deepEqual(await starts.inspectPushReadRetirement(target), { kind: "nonselected", target, terminal });
      const late = closed.probes[0]; assert.ok(late?.kind === "settled");
      await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET push_readback=jsonb_set(push_readback,'{verified}',$2::jsonb) WHERE operation_id=$1",
        [key.operationId, JSON.stringify({ probeId: permission.probeId, acceptedAt: late.recordedAt })]), { code: "23514" });
      assert.equal((await f.store.transaction(db => journal.recordPushReadback(db, { ...key, terminal }))).verified, null);
      assert.deepEqual(await starts.inspectPushReadRetirement(target), { kind: "nonselected", target, terminal }, "A settled selected-null diagnostic can never later become a winner");
      if (control === "pause") {
        await f.store.transaction(db => f.jobs.admit(db, f.actor, key.jobId, { commandId: randomUUID(), action: { kind: "resume" } }));
        const counts = { dispatches, inspections }; await controller.tick(jobKey, context);
        assert.deepEqual({ dispatches, inspections }, counts, "Resume cannot reopen the sealed original read window");
      }
      assert.equal((await f.store.transaction(db => f.executions.get(db, jobKey)))?.generation, scope.generation);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [key.jobId])).rows[0].n, 0);
      assert.equal(f.requests(), requests); return;
    }
    settled = true; assert.equal((await controller.tick(jobKey, context)).kind, "waiting");
    const idleCounts = { dispatches, inspections }; await controller.tick(jobKey, context);
    assert.deepEqual({ dispatches, inspections }, idleCounts, "A retained verified result performs no further polling or dispatch");
  } finally { await rm(directory, { recursive: true, force: true }); }
  const selected = await f.store.transaction(db => journal.pushReadback(db, key)); assert.ok(selected);
  const completion = pushReadbackCompletion(pushReadbackJournal.parse(selected), read); assert.ok(completion);
  const role = "crew_semantic_read_" + randomUUID().replaceAll("-", ""), database = (await f.pool.query("SELECT current_database() AS name")).rows[0].name;
  const url = new URL(process.env.BIRBCREW_TEST_DATABASE_URL ?? ""); url.pathname = "/" + database; url.username = role; url.password = "fixture-only-semantic-read";
  await f.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'fixture-only-semantic-read'`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO "${role}"`);
    const limited = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 10000, query_timeout: 30000 });
    try {
      const privateStarts = new JobPhysicalStarts(limited);
      await assert.rejects(privateStarts.inspectOriginalRetirement(permission.original), PhysicalStartRefused);
      await assert.rejects(privateStarts.inspectPushReadRetirement(target), PhysicalStartRefused);
      await assert.rejects(privateStarts.inspectReconciledPush(completion.target), PhysicalStartRefused);
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_push_read_retirement(jsonb) TO "${role}"`);
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_original_retirement(jsonb) TO "${role}"`);
      assert.deepEqual(await privateStarts.inspectOriginalRetirement(permission.original), originalHeld);
      await assert.rejects(privateStarts.inspect(permission.original), PhysicalStartRefused, "Retirement inspection cannot acquire first-start authority");
      for (const changed of [{ ...permission.original, ownerId: "different-owner" }, { ...permission.original, attemptId: randomUUID() },
        { ...permission.original, preparedDigest: "0".repeat(64) }]) await assert.rejects(privateStarts.inspectOriginalRetirement(changed), PhysicalStartRefused);
      for (const changed of [{ ...permission.original, unexpected: true }, { ...permission.original, generation: String(permission.original.generation) }]) {
        await assert.rejects(limited.query("SELECT birbcrew_ts.inspect_job_original_retirement($1::jsonb)", [JSON.stringify(changed)]), { code: "55000" });
      }
      assert.equal((await limited.query("SELECT has_function_privilege(current_user,'birbcrew_ts.inspect_job_reconciled_push(jsonb)','EXECUTE') AS allowed")).rows[0].allowed, false);
      const selectedFact = { kind: "selected", target, terminal };
      assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), selectedFact);
      for (const changed of [{ ...target, permissionDigest: "0".repeat(64) }, { ...target, probeId: randomUUID() },
        { ...target, original: { ...target.original, ownerId: "different-owner" } }]) {
        await assert.rejects(privateStarts.inspectPushReadRetirement(changed), PhysicalStartRefused);
      }
      for (const malformed of [{ ...target, unexpected: true },
        { ...target, original: { ...target.original, unexpected: true } },
        { ...target, original: { ...target.original, generation: String(scope.generation) } },
        { ...target, original: { ...target.original, ownerId: false } },
        { ...target, original: { ...target.original, jobId: randomUUID() } },
        { ...target, original: { ...target.original, backend: "runtime" } }]) {
        await assert.rejects(limited.query("SELECT birbcrew_ts.inspect_job_push_read_retirement($1::jsonb)",
          [JSON.stringify(malformed)]), { code: "55000" });
      }
      await assert.rejects(limited.query("UPDATE birbcrew_ts.job_operations SET push_readback=NULL"), { code: "42501" });
      await assert.rejects(limited.query("SELECT state FROM birbcrew_ts.job_operations"), { code: "42501" });
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_reconciled_push(jsonb) TO "${role}"`);
      await assert.rejects(privateStarts.inspectReconciledPush(completion.target), PhysicalStartRefused);
      await f.pool.query("CREATE TABLE birbcrew_ts.fixture_semantic_commit(operation_id uuid PRIMARY KEY)");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD COLUMN fixture_semantic_operation uuid GENERATED ALWAYS AS (CASE WHEN state->'version'='3'::jsonb THEN operation_id END) STORED");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT fixture_semantic_commit FOREIGN KEY(fixture_semantic_operation) REFERENCES birbcrew_ts.fixture_semantic_commit(operation_id) DEFERRABLE INITIALLY DEFERRED");
      const adopt = () => f.store.transaction(async db => {
        await new JobRecoveryResults().record(db, { ...jobKey, observation: completion });
        const recovery = new JobRecovery(), card = await recovery.open(db, jobKey); assert.ok(card);
        const commandId = randomUUID();
        await f.jobs.admit(db, f.actor, key.jobId, { commandId, action: { kind: "resolveRecovery", disposition: "adopt_verified_result",
          acknowledgePossibleDuplication: false, cardId: card.cardId, version: card.version, operationId: card.operationId,
          evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } });
        assert.equal((await recovery.resolve(db, { ...jobKey, commandId })).outcome.kind, "applied");
      });
      await assert.rejects(adopt(), { code: "23503" });
      assert.deepEqual(await privateStarts.inspectOriginalRetirement(permission.original), originalHeld);
      assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), selectedFact);
      await assert.rejects(privateStarts.inspectReconciledPush(completion.target), PhysicalStartRefused, "An uncommitted owner result cannot grant a physical ACK");
      assert.equal((await f.store.transaction(db => f.jobs.get(db, key.ownerId, key.jobId))).branch, null);
      await f.pool.query("INSERT INTO birbcrew_ts.fixture_semantic_commit(operation_id) VALUES($1)", [key.operationId]);
      await adopt();
      assert.deepEqual(await privateStarts.inspectOriginalRetirement(permission.original), originalHeld, "Delivered completion is earlier than full Node ACK COMMIT");
      assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), selectedFact, "Delivered semantic success is earlier than persisted full Node ACK");
      assert.deepEqual(await privateStarts.inspectReconciledPush(completion.target), completion);
      await assert.rejects(privateStarts.inspectReconciledPush({ ...completion.target, preparedDigest: "0".repeat(64) }), PhysicalStartRefused);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [key.jobId])).rows[0].n, 0);
      assert.equal((await f.store.transaction(db => f.executions.get(db, jobKey)))?.generation, scope.generation, "Readback and owner adoption cannot allocate a coding generation");
      const acknowledgment = pushReconciledRetirement.parse({ version: 3, target: completion.target, resultDigest: canonicalDigest(completion.result),
        completionDigest: canonicalDigest(completion), retired: { backend: "broker", receipt: { kind: "push_readback", completion } } });
      await f.pool.query("CREATE TABLE birbcrew_ts.fixture_retirement_commit(operation_id uuid PRIMARY KEY)");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD COLUMN fixture_retirement_operation uuid GENERATED ALWAYS AS (CASE WHEN effect_result_receipt->'version'='3'::jsonb THEN operation_id END) STORED");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT fixture_retirement_commit FOREIGN KEY(fixture_retirement_operation) REFERENCES birbcrew_ts.fixture_retirement_commit(operation_id) DEFERRABLE INITIALLY DEFERRED");
      const commitAck = () => f.store.transaction(async db => {
        await journal.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: acknowledgment });
        assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), selectedFact, "A returned full ACK row cannot authorize cleanup before COMMIT");
        assert.deepEqual(await privateStarts.inspectOriginalRetirement(permission.original), originalHeld);
      });
      await assert.rejects(commitAck(), { code: "23503" });
      assert.deepEqual(await privateStarts.inspectOriginalRetirement(permission.original), originalHeld, "Failed ACK COMMIT cannot authorize original removal");
      assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), selectedFact, "Failed ACK COMMIT leaves the winner retained");
      await f.pool.query("INSERT INTO birbcrew_ts.fixture_retirement_commit(operation_id) VALUES($1)", [key.operationId]);
      await commitAck();
      const acknowledgedFact = { kind: "acknowledged", target, terminal, completion, acknowledgment };
      const originalAcknowledged = { kind: "acknowledged", target: permission.original, completion, acknowledgment };
      assert.deepEqual(await privateStarts.inspectOriginalRetirement(permission.original), originalAcknowledged);
      assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), acknowledgedFact);
      // Only after full adoption/ACK, explicitly acquire a successor to test
      // historical receipts and the next publication source. No model runs.
      const next = await f.store.transaction(db => f.executions.acquire(db, jobKey)); assert.equal(next.kind, "acquired"); if (next.kind !== "acquired") assert.fail();
      await f.store.transaction(db => f.executions.recordBrokerWorkspace(db, { ...jobKey, generation: next.execution.generation, workerId: next.execution.workerId,
        installationId: permission.installationId, preparation: { version: 1, jobId: key.jobId, generation: next.execution.generation, adoptionId: next.execution.adoptionId,
          identity: { installationId: permission.installationId, instanceId: permission.instanceId, policyDigest: "e".repeat(64) },
          workspaceLeaseDigest: permission.workspaceLeaseDigest, preparedAt: new Date().toISOString() } }));
      assert.deepEqual(await f.store.transaction(db => journal.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: acknowledgment })), acknowledgment);
      const prepared = input.retained.prepared; assert.equal(prepared.version, 3); if (prepared.version !== 3) assert.fail();
      const source = await f.store.transaction(db => preparePublicationSource(db, { ...jobKey, generation: next.execution.generation, commitId: prepared.source.commit.producer.operationId }));
      assert.equal(source.selection.baseline.kind, "push");
      assert.deepEqual(await privateStarts.inspectReconciledPush(completion.target), completion);
      assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), acknowledgedFact);
      await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton", [randomUUID()]);
      assert.deepEqual(await privateStarts.inspectOriginalRetirement(permission.original), originalAcknowledged, "Historical committed facts survive new authority and maintenance freeze");
      assert.deepEqual(await privateStarts.inspectReconciledPush(completion.target), completion);
      assert.deepEqual(await privateStarts.inspectPushReadRetirement(target), acknowledgedFact);
    } finally { await limited.end(); }
  } finally { await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
  assert.equal(f.requests(), requests);
}

/** Committed qualified journal, independent private-service transactions and a
 * real deferred COMMIT failure. Physical/remote metadata remains controlled. */
export async function exerciseCommittedPushReadClaim(input: Parameters<typeof preparePushReadbackJournal>[1]) {
  const { f, scope } = input, beforeRequests = f.requests(), journal = new JobOperations();
  const { key, reserved } = await f.store.transaction(db => preparePushReadbackJournal(db, input));
  const first = reserved.probes[0]; assert.ok(first?.kind === "reserved");
  const target = pushReadPermissionTarget(first.permission), starts = new JobPhysicalStarts(f.pool);
  const before = await f.store.transaction(db => journal.get(db, { ownerId: key.ownerId, operationId: key.operationId }));
  const nonce = async () => z.strictObject({ nonce: z.string() }).parse((await f.pool.query(
    'SELECT physical_start_nonce AS nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1', [key.operationId])).rows[0]).nonce;
  const originalNonce = await nonce();
  const operationCount = (await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE job_id=$1", [scope.jobId])).rows[0].n;
  assert.deepEqual(await starts.inspectPushRead(target), first);
  assert.deepEqual(await new JobPhysicalStarts(f.pool).inspectPushRead(target), first);
  assert.deepEqual(await f.store.transaction(db => journal.get(db, { ownerId: key.ownerId, operationId: key.operationId })), before);
  for (const changed of [{ ...target, permissionDigest: "0".repeat(64) }, { ...target, probeId: randomUUID() },
    { ...target, original: { ...target.original, generation: target.original.generation + 1 } },
    { ...target, original: { ...target.original, ownerId: "different-owner" } }]) await assert.rejects(starts.inspectPushRead(changed), PhysicalStartRefused);
  await assert.rejects(f.pool.query("SELECT birbcrew_ts.inspect_job_push_read($1::jsonb)", [JSON.stringify({ ...target, unexpected: true })]), { code: "55000" });
  assert.deepEqual(await f.store.transaction(db => journal.pushReadback(db, key)), reserved, "Inspection cannot advance a probe or its journal revision");
  const request = { ...target, installationId: first.permission.installationId, instanceId: first.permission.instanceId,
    nonce: randomBytes(32).toString("hex") }, other = { ...request, nonce: randomBytes(32).toString("hex") };
  const role = "crew_push_read_" + randomUUID().replaceAll("-", "");
  const database = (await f.pool.query("SELECT current_database() AS name")).rows[0].name;
  const url = new URL(process.env.BIRBCREW_TEST_DATABASE_URL ?? ""); url.pathname = "/" + database;
  url.username = role; url.password = "fixture-only-read-start";
  await f.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'fixture-only-read-start'`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO "${role}"`);
    const limited = new Pool({ connectionString: url.toString(), max: 2, connectionTimeoutMillis: 10000, query_timeout: 30000 });
    try {
      const physical = new JobPhysicalStarts(limited);
      await assert.rejects(physical.inspectPushRead(target), PhysicalStartRefused);
      await assert.rejects(physical.claimPushRead(request), PhysicalStartRefused);
      await assert.rejects(physical.withdrawPushRead(target), PhysicalStartRefused);
      await f.pool.query(`GRANT EXECUTE ON FUNCTION birbcrew_ts.inspect_job_push_read(jsonb),birbcrew_ts.claim_job_push_read(jsonb),birbcrew_ts.withdraw_job_push_read(jsonb) TO "${role}"`);
      assert.deepEqual(await physical.inspectPushRead(target), first);
      await assert.rejects(limited.query("SELECT push_readback FROM birbcrew_ts.job_operations"), { code: "42501" });
      await assert.rejects(limited.query("UPDATE birbcrew_ts.job_operations SET push_readback=NULL"), { code: "42501" });
      await f.pool.query("CREATE TABLE birbcrew_ts.fixture_read_commit(nonce text PRIMARY KEY)");
      await f.pool.query("ALTER TABLE birbcrew_ts.job_operations ADD COLUMN fixture_read_nonce text GENERATED ALWAYS AS (push_readback#>>'{probes,0,start,nonce}') STORED");
      await f.pool.query(`ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT fixture_read_commit
        FOREIGN KEY(fixture_read_nonce) REFERENCES birbcrew_ts.fixture_read_commit(nonce) DEFERRABLE INITIALLY DEFERRED`);
      await assert.rejects(physical.claimPushRead(request), PhysicalStartRefused);
      assert.deepEqual(await starts.inspectPushRead(target), first, "A returned SQL row cannot grant a gate when COMMIT fails");
      await f.pool.query("INSERT INTO birbcrew_ts.fixture_read_commit(nonce) VALUES($1),($2)", [request.nonce, other.nonce]);
      const decisions = await Promise.all([physical.claimPushRead(request), new JobPhysicalStarts(limited).claimPushRead(other)]);
      assert.equal(decisions.filter(decision => decision.kind === "claimed").length, 1); assert.equal(decisions.filter(decision => decision.kind === "spent").length, 1);
      const claimed = decisions.find(decision => decision.kind === "claimed"); assert.ok(claimed);
      assert.deepEqual(decisions[0].receipt, decisions[1].receipt);
      const saved = await new JobPhysicalStarts(f.pool).inspectPushRead(target); assert.equal(saved.kind, "claimed");
      assert.deepEqual(await physical.withdrawPushRead(target), saved, "Withdrawal cannot revoke or erase a committed start");
      assert.deepEqual(saved.start, claimed.receipt, "A separate connection sees the claim before the service returns permission");
      const after = await f.store.transaction(db => journal.get(db, { ownerId: key.ownerId, operationId: key.operationId }));
      assert.deepEqual(after, before); assert.equal(await nonce(), originalNonce);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE job_id=$1", [scope.jobId])).rows[0].n, operationCount);
      assert.equal((await f.store.transaction(db => f.jobs.get(db, scope.ownerId, scope.jobId))).branch, null);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [scope.jobId])).rows[0].n, 0);
      assert.equal((await f.store.transaction(db => f.executions.get(db, { ownerId: scope.ownerId, jobId: scope.jobId })))?.state.kind, "released");
      await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton", [randomUUID()]);
      assert.deepEqual(await physical.inspectPushRead(target), saved);
      assert.deepEqual(await physical.withdrawPushRead(target), saved);
      assert.deepEqual(await physical.claimPushRead({ ...request, nonce: "0".repeat(64) }), { kind: "spent", receipt: claimed.receipt });
    } finally { await limited.end(); }
  } finally { await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
  assert.equal(f.requests(), beforeRequests);
}
