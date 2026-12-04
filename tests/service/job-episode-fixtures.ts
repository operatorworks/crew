import { withControlledJobModelWorker } from "./job-effects-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { JobEpisodes } from "../../src/service/job-episodes.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { captureWorkspaceSnapshot } from "../../src/service/job-workspace-snapshot.ts";
import { workspaceSnapshotRequest } from "../../src/service/job-workspace-snapshot-contract.ts";
import { controllerFixture } from "./job-controller-fixtures.ts";

export async function episodeFixture(t: TestContext, queued: boolean | null = true) {
  const f = await controllerFixture(t), episodes = new JobEpisodes();
  await f.store.transaction(db => episodes.pinProfile(db, f.key, f.profile));
  await f.controller().tick(f.key, f.context); assert.equal(f.requests(), 1);
  const predecessorId = f.input.episodeId, commandId = randomUUID();
  if (queued !== null) await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, f.scope.jobId, { commandId, action: { kind: "message", text: "A queued follow-up 🪶" } }));
  if (queued === false) await f.store.transaction(db => new JobCommands().applyMessage(db, { ...f.key, commandId }));
  const before = await f.readCheckpoint();
  const pending = await f.store.transaction(db => episodes.request(db, { ...f.key, reason: "admission" })); assert.equal(pending.kind, "source_pending");
  const claim = await f.store.transaction(db => f.executions.acquire(db, f.key)); assert.equal(claim.kind, "acquired");
  if (claim.kind !== "acquired") throw new Error("Missing source execution");
  const scope = { ...f.key, generation: claim.execution.generation, workerId: claim.execution.workerId };
  const assigned = await f.store.transaction(db => episodes.assignCapture(db, scope));
  if (assigned.kind !== "source_pending" || assigned.capture.kind !== "scoped") throw new Error("Missing capture identity");
  const captureRuntime = await localEpisodeCapture(t, f.scope.jobId, f.config.installationId);
  const observation = await captureRuntime({ jobId: f.scope.jobId, generation: scope.generation, captureId: assigned.capture.captureId });
  const capture = () => f.store.transaction(db => episodes.capture(db, { ...scope, observation, installationId: f.config.installationId }));
  const workerConfig = { ...f.config, directory: join(f.config.directory, f.scope.jobId), jobId: f.scope.jobId };
  const summarize = async () => {
    const source = await f.store.transaction(db => episodes.state(db, f.key)); if (source.kind !== "source_captured") throw new Error("Missing sealed source");
    return withControlledJobModelWorker(workerConfig, f.store, async worker => {
      const result = await worker.summarize({ ...scope, episodeId: predecessorId, sourceId: source.sourceId }, { profile: f.profile, signal: f.context.signal });
      await worker.release(scope, f.runtime); return result;
    });
  };
  return { ...f, episodes, predecessorId, before, commandId, pending, assigned, scope, observation, capture, captureRuntime, summarize,
    activate: () => f.store.transaction(db => episodes.activate(db, { ...f.key, episodeId: predecessorId })) };
}

export async function localEpisodeCapture(t: TestContext, jobId: string, installationId: string) {
  const root = await mkdtemp(join(tmpdir(), "crew-episode-tree-")); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "workspace"), { mode: 0o700 }); await mkdir(join(root, "private"), { mode: 0o700 });
  await writeFile(join(root, "workspace", "exact.txt"), "\u0000e\u0301 🪶\r\n", { mode: 0o600 });
  const lease = { jobId: jobId, root, projectId: 1000000, phase: "ready", policyDigest: "a".repeat(64), poolUuid: randomUUID(),
    device: String((await stat(root)).dev), bytes: 1048576, inodes: 1000 };
  // Actual local content traversal with controlled runtime metadata. The
  // privileged CI and current-host KVM gates qualify the runtime boundary.
  const captureRuntime = async (input: unknown) => ({ ...await captureWorkspaceSnapshot({ request: workspaceSnapshotRequest.parse(input),
    lease, directory: join(root, "private"), installationId: installationId }), runtimePolicyDigest: "b".repeat(64) });
  return captureRuntime;
}
