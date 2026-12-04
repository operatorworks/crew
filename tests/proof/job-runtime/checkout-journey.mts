import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { contentText, fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { brokerWorkerFacts } from "../../../src/service/job-broker-facts.ts";
import { gitObjectId } from "../../../src/service/job-git-objects.ts";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import { codingJson } from "../../../src/service/coding-json.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "../../../src/service/job-effect-contract.ts";
import { operationEffectTarget, operationEffectAcknowledgment, operationEffectRetirement } from "../../../src/service/job-operation-effects.ts";
import { JobStore } from "../../../src/service/job-store.ts";
import { JobOperations } from "../../../src/service/job-operations.ts";
import { JobExecutions } from "../../../src/service/job-executions.ts";
import type { DeviceAuth } from "../../../src/service/device-auth.ts";
import type { MemberStore } from "../../../src/service/store.ts";
import type { JobEffects } from "../../../src/service/job-effects.ts";
import type { JobReconciler } from "../../../src/service/job-reconciliation.ts";
import { until } from "../delegation-control-fixture.mts";

export const checkoutPrompt = "fixture: fetch and check out fixture/repository main, then verify the installed history and bytes";
const readbackCommand = "set -eu; git rev-parse HEAD; git status --porcelain=v1; git remote; git fsck --strict; cat README.md";

/** Controlled proposals pass through the actual offline Native SDK. All
 * effects, source selection, physical starts and result delivery remain real. */
export function checkoutProposal(context: Context, expected: z.infer<typeof gitObjectId>) {
  const results = context.messages.filter(message => message.role === "toolResult");
  for (const result of results) assert.equal(result.isError, false, contentText(result.content));
  if (!results.length) return fauxAssistantMessage([fauxToolCall("fetch_repository", {
    repository: { host: "github.com", owner: "fixture", name: "repository" }, branch: "main", transport: "ssh",
  }, { id: "checkout-owned-fetch" })], { stopReason: "toolUse" });
  assert.equal(results[0].toolCallId, "checkout-owned-fetch");
  const fetched = brokerWorkerFacts.parse(JSON.parse(contentText(results[0].content)));
  assert.equal(fetched.kind, "fetch"); if (fetched.kind !== "fetch") throw new Error("Expected actual fetch result");
  assert.deepEqual(fetched.commit, expected);
  if (results.length === 1) return fauxAssistantMessage([fauxToolCall("checkout_repository", {
    fetchOperationId: fetched.bundle.bundleId,
  }, { id: "checkout-owned-install" })], { stopReason: "toolUse" });
  assert.equal(results[1].toolCallId, "checkout-owned-install");
  assert.deepEqual(JSON.parse(contentText(results[1].content)), { kind: "checkout_repository", outcome: "installed" });
  if (results.length === 2) return fauxAssistantMessage([fauxToolCall("run_command", {
    command: readbackCommand, purpose: "test",
  }, { id: "checkout-owned-readback" })], { stopReason: "toolUse" });
  assert.equal(results.length, 3); assert.equal(results[2].toolCallId, "checkout-owned-readback");
  const readback = z.object({ exitCode: z.literal(0), stdout: z.object({ text: z.string() }), stderr: z.object({ text: z.literal("") }) })
    .parse(JSON.parse(contentText(results[2].content)));
  assert.equal(readback.stdout.text, expected.hex + "\nOwned SQL fetch é 🪶\n");
  return fauxAssistantMessage("Verified the installed source, history, clean worktree and absent remotes.");
}

export async function checkoutJourney(input: { store: MemberStore; auth: DeviceAuth; bearer: string; ownerId: string; sourceJobId: string;
  effects: JobEffects; reconciler: JobReconciler; requests: () => number; expected: z.infer<typeof gitObjectId> }) {
  const jobs = new JobStore(), operations = new JobOperations(), executions = new JobExecutions();
  const source = await input.store.transaction(db => jobs.get(db, input.ownerId, input.sourceJobId));
  const key = { ownerId: input.ownerId, jobId: randomUUID() }, before = input.requests();
  await input.auth.within(`Bearer ${input.bearer}`, (db, actor) => jobs.create(db, actor, source.memberId, {
    jobId: key.jobId, commandId: randomUUID(), title: "Actual broker and runtime checkout", text: checkoutPrompt,
  }));
  await input.reconciler.flush();
  await until(async () => {
    const execution = await input.store.transaction(db => executions.get(db, key));
    return execution?.generation === 4 && execution.state.kind === "released" && input.requests() === before + 4 || undefined;
  }, "Actual Native fetch, checkout, independent container readback and final reply", 120_000);
  const saved = await input.store.transaction(async db => {
    const { rows } = await db.query(`SELECT operation_id,physical_start_nonce,effect_result_receipt,
      birbcrew_ts.job_physical_start_receipt(operation) AS physical_receipt
      FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND job_id=$2 ORDER BY generation`, [key.ownerId, key.jobId]);
    assert.equal(rows.length, 3);
    const [fetchRow, checkoutRow, readRow] = rows;
    const fetch = await operations.get(db, { ownerId: key.ownerId, operationId: z.uuid().parse(fetchRow.operation_id) });
    const checkout = await operations.get(db, { ownerId: key.ownerId, operationId: z.uuid().parse(checkoutRow.operation_id) });
    const read = await operations.get(db, { ownerId: key.ownerId, operationId: z.uuid().parse(readRow.operation_id) });
    assert.equal(fetch.kind, "fetch_repository"); assert.equal(fetch.generation, 1);
    assert.equal(checkout.kind, "checkout_repository"); assert.equal(checkout.generation, 2);
    assert.equal(read.kind, "command"); assert.equal(read.generation, 3); assert.equal(readRow.physical_start_nonce, null);
    for (const [operation, row] of [[fetch, fetchRow], [checkout, checkoutRow]] as const) {
      assert.equal(operation.delivered, true); assert.equal(operation.state.kind, "completed");
      assert.match(row.physical_start_nonce, /^[a-f0-9]{64}$/);
      const completion = effectCompletion.parse(operation.state), retirement = effectRetirement.parse(codingJson.read(row.effect_result_receipt));
      assert.equal(retirementMatchesCompletion(completion, retirement), true);
      assert.equal(canonicalDigest(completion.evidence.backend === "broker" || "kind" in completion.evidence ? completion.evidence.start : null), canonicalDigest(row.physical_receipt));
    }
    const completion = effectCompletion.parse(checkout.state);
    assert.ok(completion.evidence.backend === "runtime" && "kind" in completion.evidence && completion.evidence.outcome.kind === "installed");
    assert.ok(checkout.prepared?.kind === "checkout_repository");
    assert.equal(checkout.prepared.source.read.completion.target.operationId, fetch.operationId);
    assert.deepEqual(completion.evidence.outcome.installation.plan.imported.bundle.commit, input.expected);
    assert.equal(completion.evidence.exit.noDescendants, true);
    return { checkout, completion, containerId: completion.evidence.exit.containerId };
  });
  const retained = await input.effects.status(operationEffectTarget(saved.checkout));
  assert.equal(retained.backend, "runtime"); assert.equal(retained.attempt.phase.kind, "retired");
  const acknowledged = await input.effects.acknowledge(operationEffectAcknowledgment(saved.checkout));
  await input.store.transaction(db => operations.acknowledgeEffectResult(db, { ownerId: key.ownerId,
    observation: operationEffectRetirement(saved.checkout, acknowledged) }));
  assert.deepEqual(await input.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: saved.checkout.operationId })), saved.checkout);
  await input.auth.within(`Bearer ${input.bearer}`, (db, actor) => jobs.admit(db, actor, key.jobId, { commandId: randomUUID(), action: { kind: "stop" } }));
  await input.reconciler.flush();
  await until(async () => (await input.store.transaction(db => jobs.get(db, key.ownerId, key.jobId))).execution.kind === "stopped" || undefined,
    "Fresh checkout job stops after verified physical results", 30_000);
  return { kind: "passed", realRootFetch: true, realRuntimeCheckout: true, independentGitReadback: true,
    actualSqlPhysicalReceipts: 2, nativeModelCalls: 4, fullInstalledResultDeliveredAndAcknowledged: true,
    retiredReadbackAndRepeatedAckPreservedResult: true, stopped: true, containerId: saved.containerId };
}
