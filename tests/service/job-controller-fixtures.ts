import { controlledJobController } from "./job-effects-fixture.ts";
import { effectScope } from "../../src/service/job-operation-contract.ts";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { runtimeAdoption, runtimeProgress } from "../../src/service/job-runtime-state.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { modelFixture } from "./job-model-fixtures.ts";

/** Bind a job in a controllerFixture to a GitHub repository via an owner message
 * and JobPublication.prepareRepository, returning the durable binding. */
export async function bindJobToRepository(
  f: Awaited<ReturnType<typeof controllerFixture>>,
  jobId: string,
  repository: { host: "github.com"; owner: string; name: string },
  text?: string,
) {
  const commandId = randomUUID();
  const body = text ?? `Check https://github.com/${repository.owner}/${repository.name}/issues/1`;
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, jobId, { commandId, action: { kind: "message", text: body } }));
  await f.store.transaction(db => new JobCommands().applyMessage(db, { ownerId: f.key.ownerId, jobId, commandId }));
  const bound = await f.store.transaction(db => new JobPublication().prepareRepository(db, { ownerId: f.key.ownerId, jobId, repository, transport: "ssh" }));
  assert.equal(bound.kind, "bound");
  if (bound.kind !== "bound") assert.fail();
  return bound.binding;
}

/** Admit an owner retain_uncertainty_and_stop resolution for an open recovery card. */
export async function admitQuarantineStop(
  f: Pick<Awaited<ReturnType<typeof controllerFixture>>, "auth" | "jobs">,
  header: string,
  jobId: string,
  card: ReturnType<typeof recoveryCardSchema.parse>,
) {
  const commandId = randomUUID();
  await f.auth.within(header, (db, actor) => f.jobs.admit(db, actor, jobId, {
    commandId,
    action: {
      kind: "resolveRecovery",
      disposition: "retain_uncertainty_and_stop",
      acknowledgePossibleDuplication: false,
      cardId: card.cardId,
      version: card.version,
      operationId: card.operationId,
      evidenceDigest: card.evidenceDigest,
      jobRevision: card.jobRevision,
    },
  }));
  return commandId;
}

/** Create a second clean job for the same owner/agent as an existing
 * controllerFixture so restore/quarantine tests share one admission precondition. */
export async function createCleanRunnableJob(
  f: Awaited<ReturnType<typeof controllerFixture>>,
  opts: { title?: string; text?: string; runnable?: boolean } = {},
) {
  const jobId = randomUUID(), commandId = randomUUID();
  const { rows: [member] } = await f.pool.query<{ member_id: string }>(
    "SELECT member_id FROM birbcrew_ts.coding_jobs WHERE job_id=$1", [f.key.jobId]);
  await f.auth.within(f.actor.header, (db, actor) => f.jobs.create(db, actor, member.member_id, {
    jobId, commandId, title: opts.title ?? "Unrelated clean job", text: opts.text ?? "Continue local work",
  }));
  await f.store.transaction(async db => {
    await new JobCommands().initialize(db, { ownerId: f.key.ownerId, jobId }, { api: "fixture", provider: "fixture", id: "fixture" });
    await new JobCommands().applyMessage(db, { ownerId: f.key.ownerId, jobId, commandId });
    if (opts.runnable ?? true) {
      const clean = await f.jobs.get(db, f.key.ownerId, jobId, true);
      await f.jobs.transition(db, f.key.ownerId, jobId, { desired: "running", work: "implementing", execution: clean.execution });
    }
  });
  return jobId;
}

export async function controllerFixture(t: TestContext, tools?: Parameters<typeof modelFixture>[1], publish?: Parameters<typeof modelFixture>[2]) {
  const f = await modelFixture(t, tools, publish), directory = await mkdtemp(join(tmpdir(), "crew-job-controller-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { directory, helper: resolve(".proof/bin/job-worker-lock"), installationId: randomUUID() }, events: string[] = [];
  // These local tests run actual SQL and confined Pi. External runtime replies
  // are controlled here; the privileged rootless fixture qualifies real tools.
  const runtime = {
    async captureWorkspace():Promise<never>{throw new Error("No local workspace snapshot configured");},
    async progress() { return runtimeProgress.parse({ kind: "unavailable" }); },
    async inspectLinkedScope():Promise<never>{throw new Error("No local linked scope exists");},
    async authorizeLinkedOperation():Promise<never>{throw new Error("No local linked operation authorized");},
    async adopt(input: unknown) { const value = runtimeAdoption.parse(input); assert.equal(value.jobId, f.scope.jobId); events.push("adopt"); return value.previousGeneration + 1; },
    async quiesce(input: unknown) {
      effectScope.parse(input); events.push("quiesce");
      assert.equal((await f.pool.query("SELECT state->>'kind' AS kind FROM birbcrew_ts.job_executions ORDER BY generation DESC LIMIT 1")).rows[0].kind, "releasing");
    },
    async terminate(input: unknown) { effectScope.parse(input); events.push("terminate"); return []; },
    async dispatch(): Promise<never> { throw new Error("No local repository dispatch authorized"); },
    async status(): Promise<never> { throw new Error("No local runtime attempt exists"); },
    async acknowledge(): Promise<never> { throw new Error("No local runtime result exists"); },
  };
  const key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId }, context = { signal: new AbortController().signal, heartbeat() {} };
  const controller = (profile = f.profile, root: Parameters<typeof controlledJobController>[1]["runtime"] = runtime) => controlledJobController(config, { store: f.store, runtime: root, profile: async () => profile });
  return { ...f, config, runtime, events, key, context, controller,
    admit: (kind: "pause" | "resume" | "interrupt" | "stop") => f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, { commandId: randomUUID(), action: { kind } })),
    job: () => f.store.transaction(db => f.jobs.get(db, key.ownerId, key.jobId)) };
}

