import { controlledJobController } from "./job-effects-fixture.ts";
import { effectScope } from "../../src/service/job-operation-contract.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { runtimeAdoption, runtimeProgress } from "../../src/service/job-runtime-state.ts";
import { modelFixture } from "./job-model-fixtures.ts";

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

