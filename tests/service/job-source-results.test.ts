import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { recoveryCardSchema, workspaceToolKind } from "@birbcrew/client/contract";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { controlledJobController, controlledToolRelay } from "./job-effects-fixture.ts";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";
import { enrolled } from "./native-fixtures.ts";
import { runtimeDispatch, runtimeWorkspaceAttempt, runtimeTarget } from "../../src/service/job-runtime-contract.ts";
import { restoredHistorySource, restoredOperationObservation } from "../../src/service/job-restored-history-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { recoveryFixture } from "./job-recovery-fixtures.ts";
import { qualifyNativeCheckout, checkoutScenarios } from "./job-publication-checkout-fixture.ts";

async function fixture(t: TestContext, bare: boolean) {
  const f = await controllerFixture(t, true);
  let attempt: ReturnType<typeof runtimeWorkspaceAttempt.parse> | undefined;
  let source: ReturnType<typeof restoredHistorySource.parse> | undefined;
  const calls = { status: 0, progress: 0, acknowledgment: 0 };
  const runtime = { ...f.runtime, async dispatch(input: unknown) {
    const { request, ...target } = runtimeDispatch.parse(input);
    attempt = runtimeWorkspaceAttempt.parse({ ...target, inputDigest: canonicalDigest(request), toolKind: workspaceToolKind.parse(request.kind),
      containerName: `crew-attempt-${target.attemptId}`, phase: { kind: "completed", result: { text: "Original source result\u0000retained", isError: false },
        exit: { containerId: "a".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) } } });
    throw new Error("Controlled lost original dispatch reply");
  }, async status(): Promise<never> { calls.status++; throw new Error("No original attempt in the fresh runtime"); },
  async progress(): Promise<never> { calls.progress++; throw new Error("No original progress in the fresh runtime"); },
  async acknowledge(): Promise<never> { calls.acknowledgment++; throw new Error("No original attempt to acknowledge in the fresh runtime"); } };
  const controller = () => controlledJobController(f.config, { store: f.store, runtime, profile: async () => f.profile,
    history: { async operation() {
      assert.ok(attempt); assert.ok(source);
      return restoredOperationObservation.parse({ kind: "restored", source, observation: { backend: "runtime", attempt } });
    } } });
  t.mock.method(console, "error", () => {});
  await controller().tick(f.key, f.context); assert.ok(attempt);
  assert.equal((await f.job()).execution.kind, "recovery_required");
  if (bare) {
    await f.store.transaction(db => new JobRecoveryResults().record(db, { ...f.key, observation: attempt }));
    await f.store.transaction(db => new JobRecovery().open(db, f.key));
  }
  const oldCard = recoveryCardSchema.parse((await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL")).rows[0].body);
  const restore = await controlledRestore(t, f.pool); await restore.accept();
  const installed = await restore.historyBinding();
  await assert.rejects(restore.recovery.bindRestoredHistory(installed, async () => ({ ...installed.observations,
    broker: { ...installed.observations.broker, jobs: installed.observations.broker.jobs.map(job => ({ ...job,
      readAdmission: { sealedThrough: 0, revision: 0, pending: false } })) } })), /exact closed import/,
    "A binding must inspect the exact fresh import, including the absence of preexisting read or publication state");
  await restore.recovery.bindRestoredHistory(installed, async () => installed.observations);
  source = restoredHistorySource.strip().parse(installed.binding.imported);
  await restore.recovery.resume(restore.hooks, restore.manifest);
  const actor = await enrolled(f.auth, f.key.ownerId);
  await controller().tick(f.key, f.context);
  const card = recoveryCardSchema.parse((await f.pool.query("SELECT body FROM birbcrew_ts.job_cards WHERE closed_at IS NULL")).rows[0].body);
  const action = (review: typeof card) => ({ kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
    cardId: review.cardId, version: review.version, operationId: review.operationId, evidenceDigest: review.evidenceDigest, jobRevision: review.jobRevision });
  const admit = (review = card, commandId = randomUUID()) => f.auth.within(actor.header, (db, owner) => f.jobs.admit(db, owner, f.key.jobId, { commandId, action: action(review) }));
  return { ...f, attempt, calls, controller, card, oldCard, restore, installed, admit };
}

for (const bare of [false, true]) test(`owner-adopted Source results finalize without current ACK; prior bare evidence=${bare}`, async t => {
  const f = await fixture(t, bare), operations = new JobOperations();
  assert.ok(f.card.dispositions.some(choice => choice === "adopt_verified_result"));
  assert.notEqual(f.card.evidenceDigest, f.oldCard.evidenceDigest);
  assert.ok(f.card.version > f.oldCard.version);
  const scope = { ...f.key, generation: f.attempt.generation, operationId: f.attempt.operationId };
  assert.deepEqual(await f.store.transaction(db => operations.finalizedResult(db, scope)), { kind: "source_held" });
  const stale = await f.admit(f.oldCard);
  await f.store.transaction(db => new JobRecovery().resolve(db, { ...f.key, commandId: stale.commandId }));
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, stale.commandId))).outcome.kind, "rejected");
  const receipt = await f.admit();
  await assert.rejects(f.store.transaction(db => db.query("SELECT birbcrew_ts.prepare_job_source_finalization($1,$2)",
    [scope.operationId, receipt.commandId])), { code: "23514" }, "Preparing a source finalization without delivery and applied consent cannot commit");
  assert.equal((await f.pool.query("SELECT source_finalization FROM birbcrew_ts.job_recovery_results WHERE operation_id=$1", [scope.operationId])).rows[0].source_finalization, null);
  await f.controller().tick(f.key, f.context);
  assert.equal((await f.store.transaction(db => f.jobs.receipt(db, f.key.ownerId, f.key.jobId, receipt.commandId))).outcome.kind, "applied");
  const { rows: [row] } = await f.pool.query(`SELECT o.state,o.delivered_at,r.observation,r.source_evidence,r.source_finalization,
    birbcrew_ts.job_result_settled(o) AS settled,birbcrew_ts.job_result_acknowledged(o.runtime_result_receipt,o.effect_result_receipt) AS physically_retired
    FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.job_recovery_results r USING(operation_id) WHERE o.operation_id=$1`, [scope.operationId]);
  assert.equal(row.state.kind, "completed"); assert.ok(row.delivered_at);
  assert.equal(row.settled, true); assert.equal(row.physically_retired, false);
  assert.equal(row.source_finalization.commandId, receipt.commandId);
  assert.deepEqual(codingJson.read(row.source_evidence.original.observation.attempt), f.attempt);
  assert.deepEqual(f.calls, { status: 0, progress: 0, acknowledgment: 0 });
  assert.equal((await f.store.transaction(db => new JobOperations().finalizedResult(db, scope))).kind, "source_finalized");
  // A restarted owner receipt and result lookup replay committed history.
  assert.equal((await f.store.transaction(db => new JobRecovery().resolve(db, { ...f.key, commandId: receipt.commandId }))).outcome.kind, "applied");
  const mutations = [
    "UPDATE birbcrew_ts.job_recovery_results SET source_evidence=NULL",
    "UPDATE birbcrew_ts.job_recovery_results SET source_finalization=NULL",
    "UPDATE birbcrew_ts.job_recovery_results SET observation=jsonb_set(observation,'{phase,result,text}','\"replacement\"')",
    "DELETE FROM birbcrew_ts.job_recovery_results",
    "TRUNCATE birbcrew_ts.job_recovery_results",
    "UPDATE birbcrew_ts.job_operations SET delivered_at=NULL",
    "UPDATE birbcrew_ts.job_operations SET state=jsonb_set(state,'{result,text}','\"replacement\"')",
    "UPDATE birbcrew_ts.job_commands SET receipt=jsonb_set(receipt,'{outcome}','{\"kind\":\"rejected\",\"reason\":\"replacement\"}') WHERE receipt->'outcome'->>'kind'='applied'",
    "UPDATE birbcrew_ts.job_cards SET closed_at=NULL",
    "UPDATE birbcrew_ts.job_events SET event=jsonb_set(event,'{provenance}','\"system\"') WHERE event->'payload'->>'kind'='card_closed'",
  ];
  for (const mutation of mutations) await assert.rejects(f.pool.query(mutation), { code: "23514" }, mutation);
  const later = await controlledRestore(t, f.pool, f.restore.fence); await later.accept();
  const installed = await later.historyBinding();
  await later.recovery.bindRestoredHistory(installed, async () => installed.observations);
  await later.recovery.resume(later.hooks, later.manifest);
  assert.notEqual(installed.key, f.installed.key);
  assert.equal((await f.store.transaction(db => operations.finalizedResult(db, scope))).kind, "source_finalized");
});

test("an unfinalized Source binding from an earlier target is held at both offering and resolution", async t => {
  const f = await fixture(t, false), command = await f.admit();
  const later = await controlledRestore(t, f.pool, f.restore.fence); await later.accept();
  const installed = await later.historyBinding();
  await later.recovery.bindRestoredHistory(installed, async () => installed.observations);
  await later.recovery.resume(later.hooks, later.manifest);
  const card = recoveryCardSchema.parse(await f.store.transaction(db => new JobRecovery().open(db, f.key)));
  assert.notEqual(card.evidenceDigest, f.card.evidenceDigest);
  assert.equal(card.dispositions.some(choice => choice === "adopt_verified_result"), false);
  const rejected = await f.store.transaction(db => new JobRecovery().resolve(db, { ...f.key, commandId: command.commandId }));
  assert.equal(rejected.outcome.kind, "rejected");
  const { rows: [row] } = await f.pool.query("SELECT o.state,r.source_finalization,r.source_evidence FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.job_recovery_results r USING(operation_id)");
  assert.equal(row.state.kind, "uncertain"); assert.equal(row.source_finalization, null);
  assert.equal(row.source_evidence.acceptanceKey, f.installed.key);
  assert.deepEqual(f.calls, { status: 0, progress: 0, acknowledgment: 0 });
});

test("a Source envelope without accepted installed lineage cannot become adoptable recovery evidence", async t => {
  const f = await recoveryFixture(t);
  const operation = await f.store.transaction(db => new JobOperations().get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  const attempt = runtimeWorkspaceAttempt.parse({ ...runtimeTarget.strip().parse(operation), inputDigest: operation.inputDigest,
    containerName: `crew-attempt-${operation.attemptId}`, toolKind: operation.kind,
    phase: { kind: "completed", result: { text: "Fabricated provenance", isError: false }, exit: { containerId: "a".repeat(64),
      finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) } } });
  const inspection = restoredOperationObservation.parse({ kind: "restored", source: { generation: randomUUID(), manifestSha256: "a".repeat(64), epoch: 1,
    sourceBroker: { installationId: randomUUID(), instanceId: randomUUID(), policyDigest: "c".repeat(64) }, sourceRuntimePolicyDigest: "d".repeat(64) },
    observation: { backend: "runtime", attempt } });
  await assert.rejects(f.store.transaction(db => new JobRecoveryResults().record(db, { ...f.key, operationId: operation.operationId, inspection })), { code: "recovery_required" });
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_recovery_results")).rows[0].n, 0);
});

test("bare evidence from a capture stays held until a fresh original-history observation binds it", async t => {
  const f = await recoveryFixture(t), results = new JobRecoveryResults();
  const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  const observation = runtimeWorkspaceAttempt.parse({ ...runtimeTarget.strip().parse(operation), inputDigest: operation.inputDigest,
    toolKind: operation.kind, containerName: `crew-attempt-${operation.attemptId}`, phase: { kind: "completed",
      result: { text: "Evidence already recorded in the capture", isError: false }, exit: { containerId: "a".repeat(64),
        finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "b".repeat(64) } } });
  await f.store.transaction(db => results.record(db, { ...f.key, observation }));
  const prior = recoveryCardSchema.parse(await f.store.transaction(db => f.recovery.open(db, f.key)));
  assert.ok(prior.dispositions.some(choice => choice === "adopt_verified_result"));
  const restore = await controlledRestore(t, f.pool); await restore.accept();
  assert.equal((await f.store.transaction(db => results.evidence(db, operation))).adoptable, false, "An unbound acceptance cannot authorize recovery adoption");
  const { rows: [unbound] } = await f.pool.query(`SELECT birbcrew_ts.job_result_requires_source(o) AS captured,
    birbcrew_ts.job_result_requires_source(jsonb_populate_record(NULL::birbcrew_ts.job_operations,to_jsonb(o)||jsonb_build_object('generation',o.generation+1))) AS above_floor,
    birbcrew_ts.job_result_requires_source(jsonb_populate_record(NULL::birbcrew_ts.job_operations,to_jsonb(o)||jsonb_build_object('job_id',$2::uuid))) AS outside_floor
    FROM birbcrew_ts.job_operations o WHERE operation_id=$1`, [operation.operationId, randomUUID()]);
  assert.equal(unbound.captured, true); assert.equal(unbound.above_floor, false); assert.equal(unbound.outside_floor, false);
  const installed = await restore.historyBinding();
  await restore.recovery.bindRestoredHistory(installed, async () => installed.observations);
  await restore.recovery.resume(restore.hooks, restore.manifest);
  // No source-history operation has been read. A verified import/floor alone
  // cannot turn the captured bare result into current-runtime evidence.
  const evidence = await f.store.transaction(db => results.evidence(db, operation));
  assert.equal(evidence.adoptable, false); assert.equal(evidence.scope, null);
  const card = recoveryCardSchema.parse(await f.store.transaction(db => f.recovery.open(db, f.key)));
  assert.notEqual(card.evidenceDigest, prior.evidenceDigest);
  assert.equal(card.dispositions.some(choice => choice === "adopt_verified_result"), false);
  const actor = await enrolled(f.auth, f.key.ownerId), commandId = randomUUID();
  await f.auth.within(actor.header, (db, owner) => f.jobs.admit(db, owner, f.key.jobId, { commandId,
    action: { kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
      cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } }));
  const scope = { ...f.key, generation: operation.generation, operationId: operation.operationId, attemptId: operation.attemptId };
  await assert.rejects(f.store.transaction(db => f.operations.adoptRecoveryResult(db, { ...scope, commandId })), { code: "23514" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1",
    [operation.operationId, codingJson.stringify(observation.phase)]), { code: "23514" });
  assert.equal((await f.resolve(commandId)).outcome.kind, "rejected");
  let backendCalls = 0;
  const forbidden = async (): Promise<never> => { backendCalls++; throw new Error("No current backend call for captured evidence"); };
  const relay = controlledToolRelay({ store: f.store, runtime: { dispatch: forbidden, status: forbidden, acknowledge: forbidden, progress: forbidden } });
  await assert.rejects(relay.releaseResult({ ...f.key, generation: operation.generation, operationId: operation.operationId }), { code: "recovery_required" }); assert.equal(backendCalls, 0);
  const { rows: [current] } = await f.pool.query(`SELECT state,r.source_evidence,r.source_finalization,
    birbcrew_ts.job_result_requires_source(jsonb_populate_record(NULL::birbcrew_ts.job_operations,to_jsonb(o)||jsonb_build_object('generation',o.generation+1))) AS above_floor,
    birbcrew_ts.job_result_requires_source(jsonb_populate_record(NULL::birbcrew_ts.job_operations,to_jsonb(o)||jsonb_build_object('job_id',$2::uuid))) AS outside_floor
    FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.job_recovery_results r USING(operation_id) WHERE o.operation_id=$1`, [operation.operationId, randomUUID()]);
  assert.equal(current.state.kind, "uncertain"); assert.equal(current.source_evidence, null); assert.equal(current.source_finalization, null);
  assert.equal(current.above_floor, false); assert.equal(current.outside_floor, false);
});

test("acknowledged Source publication results including semantic readbacks finalize from SQL after restore without old backends", async t => {
  let exercised = false;
  await qualifyNativeCheckout(t, checkoutScenarios[1], undefined, async ({ f, watch }) => {
    exercised = true;
    const { rows: acked } = await f.pool.query<{ operation_id: string; generation: string; version: string | null; backend: string }>(
      `SELECT operation_id,generation::text AS generation,state->>'version' AS version,backend FROM birbcrew_ts.job_operations
       WHERE owner_id=$1 AND job_id=$2 AND state->>'kind'='completed' AND (runtime_result_receipt IS NOT NULL OR effect_result_receipt IS NOT NULL)
       ORDER BY created_at,operation_id`, [watch.ownerId, watch.jobId]);
    assert.ok(acked.length >= 2, "Expected acknowledged checkout/commit/push/PR operations");
    assert.ok(acked.some(op => op.version === "4"), `Expected acknowledged semantic v4 metadata readback row, saw versions=${acked.map(o => o.version).join(",")}`);
    const restore = await controlledRestore(t, f.pool); await restore.accept();
    const installed = await restore.historyBinding();
    await restore.recovery.bindRestoredHistory(installed, async () => installed.observations);
    const repository = watch.registration.binding.repository;
    await restore.recovery.inventoryRestoredGitHub([{ repository, repositoryId: 99, principalId: 123,
      jobs: [{ jobId: watch.jobId, branch: `codex/crew-${watch.jobId}`, commit: null, pulls: [] }] }], async () => ({
      repository: { id: 99, full_name: "Acme/Widget", html_url: "https://github.com/Acme/Widget", default_branch: "main" },
      principal: { id: 123, login: "fixture-principal" }, branches: [], pulls: [],
    }));
    await restore.recovery.resume(restore.hooks, restore.manifest);
    let backendCalls = 0;
    const forbidden = async (): Promise<never> => { backendCalls++; throw new Error("Restored acknowledged results must not call target backends"); };
    const relay = new JobToolRelay({
      history: { current: async () => ({ version: 1, installationId: randomUUID(), instanceId: randomUUID(), floor: 0, observations: [] }) } as never,
      store: f.store,
      runtime: { progress: forbidden },
      effects: { dispatch: forbidden, status: forbidden, acknowledge: forbidden, readCandidateSource: forbidden, readPublicationSource: forbidden, readRetire: forbidden },
    });
    for (const op of acked) {
      const target = { ownerId: watch.ownerId, jobId: watch.jobId, generation: Number(op.generation), operationId: op.operation_id };
      const finalized = await f.store.transaction(db => new JobOperations().finalizedResult(db, target));
      assert.equal(finalized.kind, op.version === "3" || op.version === "4" ? "source_acknowledged" : "physically_retired");
      await relay.releaseResult(target);
    }
    assert.equal(backendCalls, 0);
  }, { metadataBody: "Owned acknowledged source restore fixture", minimalWatch: true });
  assert.equal(exercised, true);
});
