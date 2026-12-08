import { reviewNoRemoteFixture } from "./recovery-remote-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { RestoredJobHistory } from "../../src/service/job-restored-history.ts";
import { restoredAuthorityImport } from "../../src/service/job-authority-import-contract.ts";
import { restoredHistorySource, restoredOperationObservation } from "../../src/service/job-restored-history-contract.ts";
import { brokerApiRequest, brokerApiReply, brokerReplyMatches } from "../../src/service/job-broker-api-contract.ts";
import { brokerTarget } from "../../src/service/job-broker-contract.ts";
import { syntheticBrokerHistory } from "./job-broker-history-fixture.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";
import { controlledJobController } from "./job-effects-fixture.ts";
import { runtimeDispatch, runtimeWorkspaceAttempt, runtimeProgress, type RuntimeWorkspaceAttempt } from "../../src/service/job-runtime-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { workspaceToolKind } from "@birbcrew/client/contract";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";

function fixture() {
  const { receipt } = syntheticBrokerHistory(), target = brokerTarget.strip().parse(receipt.attempt);
  const restoration = restoredAuthorityImport.parse({ version: 1, installationId: receipt.identity.installationId, generation: randomUUID(),
    manifestSha256: "c".repeat(64), epoch: 2, sourceBroker: receipt.identity,
    targetBroker: { ...receipt.identity, instanceId: randomUUID(), policyDigest: "d".repeat(64) },
    sourceRuntimePolicyDigest: "e".repeat(64), targetRuntimePolicyDigest: "f".repeat(64),
    floors: [{ jobId: target.jobId, generation: target.generation, adoptionId: randomUUID() }] });
  return { receipt, target, restoration };
}

test("imported floors route only genuinely current queries to the live backend", async () => {
  const f = fixture(), jobId = randomUUID();
  const restoration = restoredAuthorityImport.parse({ ...f.restoration, floors: [...f.restoration.floors, { jobId, generation: 1, adoptionId: randomUUID() }] });
  const history = new RestoredJobHistory({ currentBroker: restoration.targetBroker, restoration, selector: null });
  await assert.rejects(history.operation({ backend: "broker", input: f.target }), /restored_history_required/);
  assert.deepEqual(await history.operation({ backend: "runtime", input: { version: "legacy_runtime", ownerId: "fixture", jobId, generation: 2,
    operationId: randomUUID(), attemptId: randomUUID(), inputDigest: "a".repeat(64) } }), { kind: "current" });
  assert.deepEqual(await history.operation({ backend: "broker", input: { ...f.target, jobId: randomUUID() } }), { kind: "current" });
  assert.throws(() => new RestoredJobHistory({ currentBroker: f.receipt.identity, restoration: f.restoration, selector: null }));
});

test("history replies bind original evidence separately from the current serving identity", () => {
  const f = fixture(), input = { backend: "broker", input: f.target }, request = brokerApiRequest.parse({ version: 1,
    expectedIdentity: f.restoration.targetBroker, action: "history_operation", input });
  const result = restoredOperationObservation.parse({ kind: "restored", source: restoredHistorySource.strip().parse(f.restoration),
    observation: { backend: "broker", attempt: f.receipt.attempt } });
  const reply = brokerApiReply.parse({ version: 1, identity: f.restoration.targetBroker, action: "history_operation", target: input, result });
  assert.equal(brokerReplyMatches(request, reply), true);
  assert.equal(brokerReplyMatches(request, brokerApiReply.parse({ ...reply, identity: f.receipt.identity })), false);
  assert.equal(brokerReplyMatches(request, brokerApiReply.parse({ ...reply, target: { ...input, input: { ...f.target, operationId: randomUUID() } } })), false);
  assert.equal(restoredOperationObservation.safeParse({ ...result, source: { ...result.source, sourceBroker: { ...f.receipt.identity, instanceId: randomUUID() } } }).success, false);
});

test("historical observations cannot request current runtime status or progress or adopt a result", async t => {
  for (const phase of ["starting", "running", "completed"] as const) await t.test(phase, async t => {
  const f = await controllerFixture(t, true); let provenance = fixture().restoration;
  let observation: RuntimeWorkspaceAttempt | undefined, progress = 0, status = 0, reads = 0;
  const runtime = { ...f.runtime,
    async dispatch(input: unknown) {
      const { request, ...target } = runtimeDispatch.parse(input);
      observation = runtimeWorkspaceAttempt.parse({ ...target, inputDigest: canonicalDigest(request), toolKind: workspaceToolKind.parse(request.kind),
        containerName: `crew-attempt-${target.attemptId}`, phase: phase === "completed" ? { kind: "completed", result: { text: "Retained original output", isError: false },
          exit: { containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "c".repeat(64) } } :
          { kind: phase, containerId: "b".repeat(64), deadline: new Date(Date.now() + 60000).toISOString() } });
      throw new Error("Controlled lost original dispatch reply");
    },
    async status(): Promise<never> { status++; throw new Error("Current status must not read source history"); },
    async progress() { progress++; return runtimeProgress.parse({ kind: "unavailable" }); },
  };
  const controller = controlledJobController(f.config, { store: f.store, runtime, profile: async () => f.profile,
    history: { async operation() {
      reads++; assert.ok(observation);
      return restoredOperationObservation.parse({ kind: "restored", source: restoredHistorySource.strip().parse(provenance), observation: { backend: "runtime", attempt: observation } });
    } } });
  t.mock.method(console, "error", () => {});
  await controller.tick(f.key, f.context);
  assert.equal((await f.job()).execution.kind, "recovery_required");
  if (phase === "completed") {
    const restore = await controlledRestore(t, f.pool); await restore.accept();
    const installed = await restore.historyBinding();
    await restore.recovery.bindRestoredHistory(installed, async () => installed.observations);
    provenance = installed.binding.imported;
    await reviewNoRemoteFixture(restore.recovery);
    await restore.recovery.resume(restore.hooks, restore.manifest);
  }
  await controller.tick(f.key, f.context);
  assert.ok(reads > 0);
  assert.equal(progress, 0); assert.equal(status, 0);
  assert.equal((await f.job()).execution.kind, "recovery_required");
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_recovery_results")).rows[0].n, phase === "completed" ? 1 : 0);
  assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_operations")).rows[0].kind, "uncertain");
  });
});
