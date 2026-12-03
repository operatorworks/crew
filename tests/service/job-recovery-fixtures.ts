import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { operationIdSchema } from "@birbcrew/client/contract";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { modelFixture } from "./job-model-fixtures.ts";

export async function recoveryFixture(t: TestContext, kind: "command" | "model" = "command", command = "printf fixture") {
  const f = await modelFixture(t), recovery = new JobRecovery(), operations = new JobOperations(), key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId };
  let operationId: string;
  // SQL admission/uncertainty only: these tests do not start a repository
  // process or infer physical termination from a database row.
  if (kind === "command") {
    const operation = await f.store.transaction(db => operations.reserve(db, { ...key, generation: 1, episodeId: f.input.episodeId,
      nativeCallId: "recovery-fixture", kind: "command", input: { kind: "command", cwd: ".", command, purpose: "test", timeoutMs: 600000 } }));
    const target = { ...key, generation: 1, operationId: operation.operationId, attemptId: operation.attemptId };
    await f.store.transaction(db => operations.claimStart(db, target));
    await f.store.transaction(db => operations.markUncertain(db, { ...target, reason: "lost_reply" })); operationId = operation.operationId;
  } else {
    const model = await f.store.transaction(db => f.models.reserve(db, f.input));
    await f.store.transaction(db => f.models.claimStart(db, { ...f.scope, segmentId: model.segmentId })); operationId = model.segmentId;
  }
  await f.store.transaction(db => f.jobs.transition(db, key.ownerId, key.jobId, { desired: "running", work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(operationId) } }));
  const card = await f.store.transaction(db => recovery.open(db, key)); assert.ok(card);
  const resolution = (commandId = randomUUID()) => ({ commandId, action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop", cardId: card.cardId,
    version: card.version, operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision, acknowledgePossibleDuplication: false } });
  return { ...f, key, recovery, operations, card, operationId, resolution,
    admit: (input: unknown) => f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, input)),
    resolve: (commandId: string) => f.store.transaction(db => recovery.resolve(db, { ...key, commandId })) };
}
