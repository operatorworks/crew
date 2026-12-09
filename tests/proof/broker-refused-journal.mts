import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { z } from "zod";
import type { Pool } from "pg";
import type { MemberStore } from "../../src/service/store.ts";
import type { DeviceAuth } from "../../src/service/device-auth.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { brokerIntent, brokerTarget, brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { operationEffectDispatch } from "../../src/service/job-operation-effects.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { effectsCleanup } from "../../src/service/job-effects-contract.ts";
import { brokerHistoryInputs, qualifiedBrokerHistory } from "./broker-qualified-history.mts";

const rpc = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("reserve"), ordinal: z.int().min(1).max(2), preparation: brokerWorkspacePreparation }),
  z.strictObject({ action: z.literal("cancel"), target: brokerTarget }),
  z.strictObject({ action: z.literal("release"), effects: effectsCleanup }),
  z.strictObject({ action: z.literal("prepare_commit"), history: brokerHistoryInputs }),
  z.strictObject({ action: z.literal("spent_intent") }),
]);

/** Real prepared SQL rows deliberately remain reserved: inspection can report
 * unclaimed, but the later native first-start claim must refuse. No start
 * decision or process evidence is synthesized by this fixture coordinator. */
export async function refusedBrokerJournal(input: {
  store: MemberStore; pool: Pool; auth: DeviceAuth; authorization: string; ownerId: string; memberId: string;
  installationId: string; instanceId: string; role: "dispatch" | "facade"; reads: 1 | 2;
}) {
  const jobs = new JobStore(), commands = new JobCommands(), executions = new JobExecutions(), journal = new JobOperations();
  const key = { ownerId: input.ownerId, jobId: randomUUID() }, commandId = randomUUID();
  await input.auth.within(input.authorization, (db, actor) => jobs.create(db, actor, input.memberId, {
    jobId: key.jobId, commandId, title: "Prepared broker first-start refusal", text: "Read fixture/repository#1 using the owned broker fixture",
  }));
  const acquired = await input.store.transaction(db => executions.acquire(db, key));
  assert.equal(acquired.kind, "acquired"); if (acquired.kind !== "acquired") throw new Error("Missing owned execution");
  const execution = acquired.execution, model = { api: "fixture", provider: "fixture", id: "fixture" };
  // No model process is launched for these controlled proposals. Only this
  // model-worker lifecycle is controlled; Root/allocator cleanup is supplied
  // by the guest after its actual Stop checks have completed.
  const termination = { workerId: execution.workerId, terminatedAt: new Date().toISOString(),
    evidenceDigest: canonicalDigest({ kind: "controlled_native_proposals_without_model_worker", workerId: execution.workerId }) };
  await input.store.transaction(async db => {
    await commands.initialize(db, key, model); await commands.applyMessage(db, { ...key, commandId });
  });
  const request = publicationToolRequests.read_github_issue.parse({ kind: "read_github_issue", repository: { host: "github.com", owner: "fixture", name: "repository" }, number: 1 });
  const intents = new Map<number, Extract<ReturnType<typeof operationEffectDispatch>, { backend: "broker" }>["input"]>();
  const failures: unknown[] = [], token = randomUUID();
  let preparationDigest: string | undefined, tail = Promise.resolve();
  let commitHistory: { digest: string; result: Promise<Awaited<ReturnType<typeof qualifiedBrokerHistory>>> } | undefined;
  const server = createServer((incoming, reply) => { void (async () => {
    assert.equal(incoming.method, "POST"); assert.equal(incoming.url, "/journal");
    assert.equal(incoming.headers.authorization, `Bearer ${token}`);
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of incoming) { assert.ok(Buffer.isBuffer(chunk)); bytes += chunk.length; assert.ok(bytes <= 65536); chunks.push(chunk); }
    const value = rpc.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const result = tail.then(async () => {
      if (value.action === "spent_intent") { assert.ok(commitHistory); return (await commitHistory.result).spentIntent; }
      if (value.action === "prepare_commit") {
        assert.equal(input.role, "dispatch"); assert.equal(intents.size, input.reads);
        const digest = canonicalDigest(value.history);
        commitHistory ??= { digest, result: qualifiedBrokerHistory({ store: input.store, pool: input.pool, execution,
          installationId: input.installationId, instanceId: input.instanceId, history: value.history }) };
        assert.equal(commitHistory.digest, digest); return (await commitHistory.result).intent;
      }
      const response = await input.store.transaction(async db => {
        if (value.action === "release") {
          assert.equal(intents.size, input.reads);
          const scope = { ...key, generation: execution.generation, workerId: execution.workerId, termination };
          await executions.prepareRelease(db, scope);
          await executions.release(db, { ...scope, installationId: input.installationId, effects: value.effects });
          return { released: true };
        }
        if (value.action === "cancel") {
          const preparedCommit = commitHistory ? (await commitHistory.result).intent : null;
          const intent = [...intents.values(), ...(preparedCommit ? [preparedCommit] : [])].find(intent => intent.operationId === value.target.operationId);
          assert.ok(intent); assert.deepEqual(brokerTarget.strip().parse(intent), value.target);
          const target = { ...key, generation: execution.generation, operationId: intent.operationId, attemptId: intent.attemptId };
          const { rows: [row] } = await db.query("SELECT physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1", [intent.operationId]);
          assert.equal(row.physical_start_nonce, null, "A refused native start cannot spend SQL permission");
          await journal.cancelBeforeDispatch(db, { ...target, reason: "execution_cancelled" });
          await deliverCodingResult(db, target); return { cancelled: true };
        }
        assert.ok(value.ordinal <= input.reads);
        const digest = canonicalDigest(value.preparation);
        if (preparationDigest !== undefined) assert.equal(digest, preparationDigest);
        const prior = intents.get(value.ordinal); if (prior) return prior;
        assert.equal(value.ordinal, intents.size + 1);
        await executions.recordBrokerWorkspace(db, { ...key, generation: execution.generation, workerId: execution.workerId,
          installationId: input.installationId, preparation: value.preparation });
        const job = await jobs.get(db, key.ownerId, key.jobId), nativeCallId = `owned-refused-${input.role}-${value.ordinal}`;
        const { rows: [row] } = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [job.activeEpisode]);
        const checkpoint = parseCodingCheckpoint(codingJson.read(row.checkpoint)), { kind: _kind, ...arguments_ } = request;
        const proposal = { ...fauxAssistantMessage([fauxToolCall(request.kind, arguments_, { id: nativeCallId })], { stopReason: "toolUse" }),
          api: model.api, provider: model.provider, model: model.id, thinkingLevel: "off" };
        const next = parseCodingCheckpoint({ ...checkpoint, pending: { proposal, slots: [{ kind: "proposed", nativeCallId, toolName: request.kind }] } });
        await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [job.activeEpisode, codingJson.stringify(next)]);
        const saved = await journal.reserve(db, { ...key, generation: execution.generation, episodeId: job.activeEpisode,
          nativeCallId, kind: request.kind, input: request, firstStart: "sql_nonce_v1" });
        assert.equal(saved.state.kind, "reserved");
        const dispatch = operationEffectDispatch(saved); assert.equal(dispatch.backend, "broker");
        if (dispatch.backend !== "broker") throw new Error("Wrong owned backend");
        return dispatch.input;
      });
      // Publish idempotence facts only after COMMIT and before releasing the queue.
      if (value.action === "reserve") {
        intents.set(value.ordinal, brokerIntent.parse(response)); preparationDigest ??= canonicalDigest(value.preparation);
      }
      return response;
    });
    tail = result.then(() => {}, () => {});
    const response = await result;
    reply.writeHead(200, { "Content-Type": "application/json" }); reply.end(JSON.stringify(response));
  })().catch(error => {
    failures.push(error); process.stderr.write(JSON.stringify({ event: "owned_refused_journal_failed", message: error instanceof Error ? error.message : "unknown" }) + "\n");
    if (!reply.headersSent) reply.writeHead(500); reply.end();
  }); });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); assert.ok(address && typeof address !== "string");
  const hostname = `proof-${input.role}-refused.internal`;
  return { configuration: { jobId: key.jobId, generation: execution.generation, adoptionId: execution.adoptionId, endpoint: `http://${hostname}:8743/journal`, token },
    mapping: { [hostname + ":8743"]: `127.0.0.1:${address.port}` },
    async verify() {
      assert.deepEqual(failures, []); assert.equal(intents.size, input.reads);
      const history = commitHistory ? await commitHistory.result : null;
      assert.equal(!!history, input.role === "dispatch");
      const { rows: [row] } = await input.pool.query(`SELECT count(*)::int AS operations,count(physical_start_nonce)::int AS starts,
        count(*) FILTER(WHERE state->>'kind'='cancelled' AND state->>'reason'='execution_cancelled' AND delivered_at IS NOT NULL)::int AS delivered_cancellations
        FROM birbcrew_ts.job_operations WHERE job_id=$1`, [key.jobId]);
      assert.deepEqual(row, { operations: input.reads + (history ? 5 : 0), starts: history ? 4 : 0, delivered_cancellations: input.reads + (history ? 1 : 0) });
      if (history) {
        const { rows } = await input.pool.query(`SELECT operation_id::text AS id FROM birbcrew_ts.job_operations
          WHERE job_id=$1 AND physical_start_nonce IS NOT NULL AND state->>'kind'='completed' AND delivered_at IS NOT NULL AND effect_result_receipt IS NOT NULL`, [key.jobId]);
        assert.deepEqual(rows.map(row => row.id).sort(), history.physicalTargets.map(target => target.operationId).sort());
      }
      const released = await input.store.transaction(db => executions.get(db, key)); assert.equal(released?.state.kind, input.role === "facade" ? "released" : "active");
      return { actualPreparedSqlTargets: input.reads + (history ? 1 : 0), committedPhysicalClaims: history ? 4 : 0, cancellationsDelivered: input.reads + (history ? 1 : 0),
        qualifiedCommit: history?.evidence ?? null,
        controlledNativeProposals: true, controlledModelWorkerLifecycle: true, actualExecutionSlotReleased: input.role === "facade" };
    },
    async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await tail; },
  };
}
