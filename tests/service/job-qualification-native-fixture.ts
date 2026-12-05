import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { z } from "zod";
import { qualificationCheckSchema } from "@birbcrew/client/contract";
import { modelFixture } from "./job-model-fixtures.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { runtimeQualificationDispatch } from "../../src/service/job-qualification-contract.ts";
import { runtimeQualificationStorageAttempt } from "../../src/service/job-runtime-qualification-contract.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { observeCandidateActor } from "../../src/service/job-candidate-lifecycle.ts";
import { qualificationNotRunReport, qualificationStorageWitness, observeQualificationStorageSettlement, qualificationNativeResult } from "../../src/service/job-qualification-report.ts";

export const nativeNotRunCheck = qualificationCheckSchema.options[1].parse({ kind: "not_run", name: "Unavailable native toolchain", reason: "This owned fixture cannot run Xcode." });

/** Actual offline Native proposal, SQL source/nonce/result/delivery/ACK and
 * immutable report file. Backend inventory is controlled; no container claim. */
export async function qualifyNativeNotRun(input: { f: Awaited<ReturnType<typeof modelFixture>>; scope: Awaited<ReturnType<typeof modelFixture>>["scope"]; reportPath: string }) {
  const { f, scope } = input, key = { ownerId: scope.ownerId, jobId: scope.jobId }, before = f.requests();
  const segment = await f.store.transaction(db => f.models.reserve(db, { ...scope, episodeId: f.input.episodeId })), target = { ...scope, segmentId: segment.segmentId };
  assert.equal((await f.store.transaction(db => f.models.claimStart(db, target))).kind, "start");
  const next = await runCodingPiSegment({ checkpoint: parseCodingCheckpoint(codingJson.read(await f.readCheckpoint())), segmentId: segment.segmentId,
    signal: AbortSignal.timeout(10000) }, f.profile);
  assert.equal(next.kind, "proposed");
  if (next.kind !== "proposed") throw new Error("Missing public qualification proposal");
  await f.store.transaction(db => f.models.complete(db, { ...target, checkpoint: next.checkpoint, text: next.text, usage: next.usage,
    termination: { ...f.proof, workerId: scope.workerId } }));
  assert.equal(f.requests(), before + 1);
  const proposal = next.proposals[0]; assert.equal(next.proposals.length, 1); assert.equal(proposal.request.kind, "qualify_candidate");
  const starts = new JobPhysicalStarts(f.pool), operations = new JobOperations(), actor = await observeCandidateActor();
  let retained: z.infer<typeof runtimeQualificationStorageAttempt> | undefined, dispatches = 0, failure: unknown;
  const relay = new JobToolRelay({ store: f.store, runtime: { async progress() { return { kind: "unavailable" }; } }, effects: {
    async readCandidateSource() { throw new Error("Qualification must not read the mutable checkout source"); },
    async dispatch(value) {
      try {
        dispatches++;
        const dispatch = z.strictObject({ backend: z.literal("runtime"), input: runtimeQualificationDispatch }).parse(value).input;
        assert.deepEqual(dispatch.request, proposal.request);
        const target = physicalStartTarget.extend({ backend: z.literal("runtime") }).strip().parse(dispatch), identity = dispatch.prepared.source.read.expectedIdentity;
        const start = await starts.claim({ ...target, installationId: identity.installationId, instanceId: identity.instanceId, nonce: randomBytes(32).toString("hex") });
        assert.equal(start.kind, "claimed");
        const policyDigest = "6".repeat(64), facts = { version: 1, scope: { jobId: scope.jobId, generation: scope.generation }, observer: actor,
          observedAt: new Date().toISOString(), policyDigest, coverageDigest: "7".repeat(64), noRepositoryWriters: true };
        const witness = qualificationStorageWitness.parse({ ...facts, evidenceDigest: canonicalDigest(facts) });
        const report = qualificationNotRunReport.parse({ version: 1, kind: "not_run", target, reportId: dispatch.prepared.reportId, candidate: dispatch.prepared.source.read.candidate,
          checkDigest: canonicalDigest(nativeNotRunCheck), checkName: nativeNotRunCheck.name, reason: nativeNotRunCheck.reason, policyDigest, finishedAt: new Date().toISOString(), witness });
        const file = await open(input.reportPath, "wx", 0o600);
        try { await file.writeFile(canonical(report)); await file.chmod(0o400); await file.sync(); } finally { await file.close(); }
        const settlement = await observeQualificationStorageSettlement(actor); assert.ok(settlement);
        retained = runtimeQualificationStorageAttempt.parse({ ...dispatch, version: 5, toolKind: "qualify_candidate", nonce: start.receipt.nonce,
          containerName: `crew-attempt-${dispatch.attemptId}`, actor, witness, phase: { kind: "completed", start: start.receipt, report, settlement, result: qualificationNativeResult(report) } });
        return { backend: "runtime", attempt: retained };
      } catch (error) { failure = error; throw error; }
    },
    async status() { assert.ok(retained); return { backend: "runtime", attempt: retained }; },
    async acknowledge(value) {
      assert.ok(retained?.phase.kind === "completed" || retained?.phase.kind === "retired");
      const resultDigest = z.object({ input: z.object({ resultDigest: z.string() }) }).parse(value).input.resultDigest;
      if (retained.phase.kind === "completed") {
        assert.equal(resultDigest, canonicalDigest(retained.phase.result)); const { result: _result, ...phase } = retained.phase;
        retained = runtimeQualificationStorageAttempt.parse({ ...retained, phase: { ...phase, kind: "retired", resultDigest } });
      } else assert.equal(resultDigest, retained.phase.resultDigest);
      return { backend: "runtime", attempt: retained };
    },
  } });
  const request = { ...key, generation: scope.generation, episodeId: f.input.episodeId, nativeCallId: proposal.nativeCallId, request: proposal.request };
  const saved = await relay.advance(request); if (failure) throw failure;
  assert.ok(saved.state.kind === "completed" && "evidence" in saved.state && saved.state.evidence.backend === "runtime" &&
    "kind" in saved.state.evidence && saved.state.evidence.kind === "qualification_not_run");
  assert.equal("exit" in saved.state.evidence, false); assert.equal(saved.state.result.isError, false);
  assert.equal(JSON.parse(saved.state.result.text).status, "not_run");
  assert.deepEqual(await relay.advance(request), saved); assert.equal(dispatches, 1);
  const delivery = await f.store.transaction(db => deliverCodingResult(db, { ...key, generation: scope.generation, operationId: saved.operationId, attemptId: saved.attemptId }));
  const slot = delivery.pending?.slots.find(slot => slot.nativeCallId === proposal.nativeCallId); assert.ok(slot?.kind === "settled");
  assert.equal(slot.result.toolCallId, proposal.nativeCallId); assert.equal(slot.result.isError, false);
  assert.equal(JSON.parse(slot.result.content[0].text).status, "not_run");
  assert.deepEqual(await f.store.transaction(db => deliverCodingResult(db, { ...key, generation: scope.generation, operationId: saved.operationId, attemptId: saved.attemptId })), delivery);
  await relay.releaseResult({ ...key, generation: scope.generation, operationId: saved.operationId });
  await relay.releaseResult({ ...key, generation: scope.generation, operationId: saved.operationId });
  const row = (await f.pool.query("SELECT effect_result_receipt,physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1", [saved.operationId])).rows[0];
  assert.equal(row.effect_result_receipt.retired.receipt.phase.start.nonce, row.physical_start_nonce);
  assert.equal(JSON.stringify(row.effect_result_receipt).includes('"exit"'), false);
  assert.ok((await f.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: saved.operationId }))).delivered);
}
