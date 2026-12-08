import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { modelFixture } from "./job-model-fixtures.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { codingJson } from "../../src/service/coding-json.ts";

test("ineligible publication requests settle their Native calls as not dispatched without a process or credentialed read", async t => {
  const requests = [publicationToolRequests.read_publication_state.parse({ kind: "read_publication_state" }),
    publicationToolRequests.create_draft_pr.parse({ kind: "create_draft_pr", observationId: randomUUID(), title: "Exact title", body: "Literal body" }),
    publicationToolRequests.reply_to_pr.parse({ kind: "reply_to_pr", observationId: randomUUID(), body: "Literal reply" })];
  for (const request of requests) await t.test(request.kind,async t => {
    const { kind, ...args } = request, nativeCallId = "ineligible-publication";
    const f = await modelFixture(t,() => fauxAssistantMessage([fauxToolCall(kind,args,{ id: nativeCallId })],{ stopReason: "toolUse" }));
    const key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId }, epoch = (await f.pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control')).rows[0],
      execution = await f.store.transaction(db => f.executions.get(db,key)); assert.ok(execution);
    // Controlled workspace metadata only. This test asserts that no physical
    // admission is reached and makes no claim about an actual process scope.
    await f.store.transaction(db => f.executions.recordBrokerWorkspace(db,{ ...f.scope, installationId: epoch.installationId,
      preparation: { version: 1, jobId: key.jobId, generation: f.scope.generation, adoptionId: execution.adoptionId,
        identity: { ...epoch, policyDigest: "e".repeat(64) }, workspaceLeaseDigest: "a".repeat(64), preparedAt: new Date().toISOString() } }));
    const cycle = await f.start(); await f.store.transaction(db => f.models.complete(db,cycle.completion));
    let dispatches = 0;
    const unexpected = async () => { throw new Error("Ineligible publication must not reach a physical backend"); };
    const relay = new JobToolRelay({ history: currentHistoryFixture, store: f.store, runtime: { async progress() { return { kind: "unavailable" }; } }, effects: {
      dispatch: async () => { dispatches++; return unexpected(); }, status: unexpected, acknowledge: unexpected,
      readCandidateSource: unexpected, readPublicationSource: unexpected, readRetire: unexpected,
    } });
    const input = { ...key, generation: f.scope.generation, episodeId: f.input.episodeId, nativeCallId, request }, operation = await relay.advance(input);
    assert.deepEqual(operation.state,{ kind: "cancelled", reason: "publication_state_changed" }); assert.equal(operation.prepared,null);
    assert.equal(operation.inputDigest,canonicalDigest(request)); assert.deepEqual(await relay.advance(input),operation); assert.equal(dispatches,0);
    assert.equal((await f.pool.query("SELECT physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1",[operation.operationId])).rows[0].physical_start_nonce,null);
    await f.store.transaction(db => deliverCodingResult(db,{ ...key, generation: f.scope.generation, operationId: operation.operationId, attemptId: operation.attemptId }));
    const checkpoint = parseCodingCheckpoint(codingJson.read(await f.readCheckpoint())), slot = checkpoint.pending?.slots.find(slot => slot.nativeCallId === nativeCallId),
      result = slot?.kind === "settled" ? slot.result : checkpoint.messages.find(message => message.role === "toolResult" && message.toolCallId === nativeCallId);
    assert.ok(result && result.role === "toolResult"); assert.equal(result.isError,true); assert.match(JSON.stringify(result.content),/Not dispatched: publication state is unavailable or changed/);
    assert.equal((await f.store.transaction(db => new JobOperations().get(db,{ ownerId: key.ownerId, operationId: operation.operationId }))).delivered,true);
  });
});
