import { withControlledJobModelWorker } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { recoveryFixture } from "./job-recovery-fixtures.ts";
import { runtimeAttempt } from "../../src/service/job-runtime-state.ts";

export async function cleanupFixture(t: TestContext, command = "printf fixture") {
  const f = await recoveryFixture(t, "command", command), directory = await mkdtemp(join(tmpdir(), "crew-cleanup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID(), jobId: f.key.jobId };
  const operation = await f.store.transaction(db => f.operations.get(db, { ownerId: f.key.ownerId, operationId: f.operationId }));
  const attempt = runtimeAttempt.parse({ jobId: operation.jobId, generation: operation.generation,
    operationId: operation.operationId, attemptId: operation.attemptId, inputDigest: operation.inputDigest,
    toolKind: operation.kind, containerName: `crew-attempt-${operation.attemptId}`,
    phase: { kind: "uncertain", containerId: "b".repeat(64), reason: "result_unproven", termination: {
      containerId: "b".repeat(64), terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "a".repeat(64) } } });
  // Controlled private-runtime observations: these are storage/kernel-lock
  // lifecycle checks, not proof that a repository process physically ran here.
  const runtime = { async adopt() { return f.scope.generation; }, async quiesce() {} };
  return { ...f, config, operation, attempt, runtime,
    release: (attempts: unknown[]) => withControlledJobModelWorker(config, f.store,
      worker => worker.releaseRecovery({ ...f.scope, attempts }, runtime)) };
}
