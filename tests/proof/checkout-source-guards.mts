import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { DeviceActor } from "../../src/service/device-auth.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { codingJson } from "../../src/service/coding-json.ts";
import { prepareCheckoutSource } from "../../src/service/job-checkout-source.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";

/** Real owner controls and a changed binding invalidate the old fetch without
 * running another effect. Everything is rolled back in the owned fixture DB. */
export async function qualifyCheckoutSourceGuards(db: PoolClient, actor: DeviceActor, input: { jobId: string; generation: number; fetchOperationId: string; request: unknown }) {
  const key = { ownerId: actor.ownerId, jobId: input.jobId }, selection = { ...key, generation: input.generation, fetchOperationId: input.fetchOperationId };
  const original = await prepareCheckoutSource(db, selection), jobs = new JobStore();
  await db.query("SAVEPOINT checkout_source_guards");
  try {
    await assert.rejects(prepareCheckoutSource(db, { ...selection, ownerId: randomUUID() }));
    await assert.rejects(prepareCheckoutSource(db, { ...selection, generation: input.generation + 1 }));
    await db.query("SAVEPOINT checkout_pause");
    await jobs.admit(db, actor, key.jobId, { commandId: randomUUID(), action: { kind: "pause" } });
    await assert.rejects(prepareCheckoutSource(db, selection));
    await db.query("ROLLBACK TO SAVEPOINT checkout_pause");
    await db.query("SAVEPOINT checkout_epoch");
    await db.query("UPDATE birbcrew_ts.recovery_control SET instance_id=$1 WHERE singleton", [randomUUID()]);
    await assert.rejects(prepareCheckoutSource(db, selection));
    await db.query("ROLLBACK TO SAVEPOINT checkout_epoch");
    const request = publicationToolRequests.fetch_repository.parse({ ...publicationToolRequests.fetch_repository.parse(input.request), transport: "https" });
    const job = await jobs.get(db, key.ownerId, key.jobId), nativeCallId = "owned-checkout-binding-change", { kind: _, ...argumentsValue } = request;
    const { rows: [episode] } = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [job.activeEpisode]);
    const checkpoint = parseCodingCheckpoint(codingJson.read(episode.checkpoint));
    const proposal = { ...fauxAssistantMessage([fauxToolCall(request.kind, argumentsValue, { id: nativeCallId })], { stopReason: "toolUse" }),
      api: "fixture", provider: "fixture", model: "fixture", thinkingLevel: "off" };
    const pending = parseCodingCheckpoint({ ...checkpoint, pending: { proposal, slots: [{ kind: "proposed", nativeCallId, toolName: request.kind }] } });
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [job.activeEpisode, codingJson.stringify(pending)]);
    const operation = await new JobOperations().reserve(db, { ...key, generation: input.generation, episodeId: job.activeEpisode,
      nativeCallId, kind: request.kind, input: request, firstStart: "sql_nonce_v1" });
    assert.deepEqual(operation.state, { kind: "cancelled", reason: "owner_approval" });
    const { rows: [card] } = await db.query("SELECT body FROM birbcrew_ts.job_cards WHERE job_id=$1 AND body->>'operationId'=$2", [key.jobId, operation.operationId]);
    const commandId = randomUUID();
    await jobs.admit(db, actor, key.jobId, { commandId, action: { kind: "decide", cardId: card.body.cardId, version: card.body.version, choice: "approve" } });
    await new JobPublication().decide(db, { ...key, commandId });
    const { rows: [binding] } = await db.query("SELECT revision FROM birbcrew_ts.job_repository_bindings WHERE job_id=$1 ORDER BY revision DESC LIMIT 1", [key.jobId]);
    assert.equal(Number(binding.revision), original.bindingRevision + 1);
    await assert.rejects(prepareCheckoutSource(db, selection));
  } finally { await db.query("ROLLBACK TO SAVEPOINT checkout_source_guards"); }
  assert.deepEqual(await prepareCheckoutSource(db, selection), original);
  return { foreignOwnerAndGenerationRefused: true, ownerPauseRefused: true, changedBrokerEpochRefused: true,
    actualOwnerApprovedBindingInvalidatedSource: true, rollbackRetainedExactOriginalSource: true };
}
