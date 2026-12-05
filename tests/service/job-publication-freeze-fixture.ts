import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { modelFixture } from "./job-model-fixtures.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { candidateSourceSelection } from "../../src/service/job-candidate-source-contract.ts";
import { gitSourceTree } from "../../src/service/job-git-source-tree.ts";
import { candidateRegistry, reserveAuthorizedCandidateCapture, replaceCandidateAttempt, acknowledgeCandidate,
  observeCandidateActor, observeCandidateSettlement } from "../../src/service/job-candidate-lifecycle.ts";
import { CandidateStorage } from "../../src/service/job-candidate-storage.ts";
import { captureInstalledCandidate } from "../../src/service/job-candidates.ts";
import { effectsDispatch } from "../../src/service/job-effects-contract.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { candidateTarget } from "../../src/service/job-candidate-contract.ts";
import { operationEffectCompletion } from "../../src/service/job-operation-effects.ts";
import { validateCandidateCleanup } from "../../src/service/job-recovery-cleanups.ts";
import { prepareQualificationSource } from "../../src/service/job-qualification-source.ts";
import { qualificationOperationPreparation } from "../../src/service/job-qualification-contract.ts";
import { jobOperationDescriptor } from "../../src/service/job-tool-catalog.ts";
import { exerciseNotRunReport, exerciseRunReports } from "./job-qualification-sql-fixture.ts";

/** Actual offline Native proposals, SQL authority/nonce/completion/delivery and
 * retained filesystem bytes. Checkout and quota identity remain controlled;
 * the privileged allocator journey must qualify those physical boundaries. */
export async function qualifyNativeFreeze(input: { f: Awaited<ReturnType<typeof modelFixture>>; scope: Awaited<ReturnType<typeof modelFixture>>["scope"];
  source: z.infer<typeof candidateSourceSelection>; manifest: z.infer<typeof gitSourceTree>; root: string; epoch: unknown; preparationOverflow: boolean }) {
  const { f, scope, source, manifest, root } = input, key = { ownerId: scope.ownerId, jobId: scope.jobId };
  const epoch = z.strictObject({ installationId: z.uuid(), instanceId: z.uuid() }).parse(input.epoch), before = f.requests();
  const segment = await f.store.transaction(db => f.models.reserve(db,{ ...scope, episodeId: f.input.episodeId })), target = { ...scope, segmentId: segment.segmentId };
  assert.equal((await f.store.transaction(db => f.models.claimStart(db,target))).kind,"start");
  const next = await runCodingPiSegment({ checkpoint: parseCodingCheckpoint(codingJson.read(await f.readCheckpoint())), segmentId: segment.segmentId,
    signal: AbortSignal.timeout(10000) },f.profile);
  assert.ok(next.kind === "proposed"); assert.equal(next.proposals.length,1);
  const proposed = next.proposals[0]; assert.ok(proposed.request.kind === "freeze_candidate");
  await f.store.transaction(db => f.models.complete(db,{ ...target, checkpoint: next.checkpoint, text: next.text, usage: next.usage,
    termination: { ...f.proof, workerId: scope.workerId } }));
  assert.equal(f.requests(),before+1);
  await writeFile(join(root,"workspace/tracked.txt"),"Edited selected source\n"); await writeFile(join(root,"workspace/new.txt"),"Explicit new source\n");
  await writeFile(join(root,"workspace/unselected.txt"),"Must stay out of the candidate\n");
  const actor = await observeCandidateActor(), operations = new JobOperations(), starts = new JobPhysicalStarts(f.pool);
  let registry = candidateRegistry.parse({ version: 1, authority: { jobId: key.jobId, generation: scope.generation,
    adoptionId: source.source.read.scope.adoptionId, phase: "active" }, attempts: [] });
  let reads = 0, dispatches = 0, dispatchFailure: unknown;
  const relay = new JobToolRelay({ store: f.store, runtime: { async progress() { return { kind: "unavailable" }; } }, effects: {
    async readRetire() { throw new Error("Unexpected physical read retirement in this controlled fixture"); },
    async readCandidateSource(value) { reads++; assert.deepEqual(value,source); return manifest; },
    async readPublicationSource() { throw new Error("Unexpected publication read in this fixture"); },
    async dispatch(value) {
      try {
        const dispatch = effectsDispatch.parse(value); assert.ok(dispatch.backend === "allocator" && "version" in dispatch.input);
        const call = dispatch.input; dispatches++;
        const operation = await f.store.transaction(db => operations.get(db,{ ownerId: key.ownerId, operationId: call.authority.operationId }));
        assert.ok(operation.prepared?.kind === "freeze_candidate");
        const originalPreparation = operation.prepared;
        await f.store.transaction(async db => {
          for (const corruption of ["tracked", "manifest", "retirement", "instance"] as const) {
            const prepared = structuredClone(originalPreparation), operationId = randomUUID(), attemptId = randomUUID();
            prepared.capture.operationId=operationId;prepared.capture.attemptId=attemptId;prepared.capture.candidateId=randomUUID();
            if(corruption==="tracked")prepared.capture.tracked=["injected.txt"];
            if(corruption==="manifest")prepared.manifest.entries=[];
            if(corruption==="retirement")prepared.source.retirementDigest="0".repeat(64);
            if(corruption==="instance")prepared.source.source.read.expectedIdentity.instanceId=randomUUID();
            await db.query("SAVEPOINT freeze_source_boundary");
            await assert.rejects(db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
              VALUES($1,$2,$3,'freeze-exact-source','freeze_candidate',$4,$5,$6,$7,$8,'{"kind":"reserved"}','allocator','candidate_capture',$9,'sql_nonce_v1')`,
              [key.ownerId,key.jobId,f.input.episodeId,operationId,attemptId,scope.generation,codingJson.stringify(operation.input),operation.inputDigest,canonical(prepared)]),
              /candidate requires exact|checkout requires exact/,corruption);
            await db.query("ROLLBACK TO SAVEPOINT freeze_source_boundary");await db.query("RELEASE SAVEPOINT freeze_source_boundary");
          }
        });
        const reserved = reserveAuthorizedCandidateCapture(registry,call,actor); assert.ok("version" in reserved.attempt);
        registry = reserved.state; await writeFile(join(root,"copy-intent.json"),canonical(registry),{ mode: 0o600 });
        const claimed = { ...call.authority, ...epoch, nonce: reserved.attempt.nonce, capture: call.request };
        await assert.rejects(starts.claimCandidate({ ...claimed, capture: { ...call.request, tracked: [] } }),/physical_start_unproven/);
        await assert.rejects(starts.claimCandidate({ ...claimed, instanceId: randomUUID() }),/physical_start_unproven/);
        const decision = await starts.claimCandidate(claimed); assert.equal(decision.kind,"claimed");
        assert.equal((await starts.claimCandidate({ ...claimed, nonce: "0".repeat(64) })).kind,"spent");
        registry = replaceCandidateAttempt(registry,{ ...reserved.attempt, phase: { kind: "intent", start: decision.receipt } });
        const storage = await CandidateStorage.open({ lease: { jobId: key.jobId, projectId: 1000000, phase: "ready", policyDigest: "a".repeat(64),
          bytes: 8*1024**2, inodes: 1024, poolUuid: randomUUID(), device: String((await lstat(root)).dev), root }, installationId: epoch.installationId,
          policy: { version: 1, maxBytes: 1048576, maxCandidates: 8, reserveBytes: 64*1024**2 } });
        let receipt;
        try { receipt = await captureInstalledCandidate(storage,call.request,call.authority.workspace); } finally { await storage.close(); }
        const settlement = await observeCandidateSettlement(actor); assert.ok(settlement);
        registry = replaceCandidateAttempt(registry,{ ...reserved.attempt, phase: { kind: "completed", start: decision.receipt, receipt, settlement } });
        const completion = operationEffectCompletion(operation,{ backend: "allocator", attempt: registry.attempts[0] });
        assert.ok(completion && "evidence" in completion);
        await assert.rejects(f.store.transaction(db => operations.completeEvidence(db,{ ...completion, evidence: { backend: "allocator", receipt, settlement } })),/operation_conflict/);
        return { backend: "allocator", attempt: registry.attempts[0] };
      } catch (error) { dispatchFailure = error; throw error; }
    },
    async status() { return { backend: "allocator", attempt: registry.attempts[0] }; },
    async acknowledge(value) {
      const request = z.object({ input: candidateTarget.extend({ receiptDigest: z.string() }) }).parse(value);
      registry = acknowledgeCandidate(registry,request.input); return { backend: "allocator", attempt: registry.attempts[0] };
    },
  } });
  const request = publicationToolRequests.freeze_candidate.parse(proposed.request);
  const proposal = { ...key, generation: scope.generation, episodeId: f.input.episodeId, nativeCallId: proposed.nativeCallId, request };
  const saved = await relay.advance(proposal); if (dispatchFailure) throw dispatchFailure;
  if (input.preparationOverflow) {
    assert.deepEqual(saved.state,{ kind: "cancelled", reason: "capacity_limit" }); assert.equal(saved.prepared,null);
    assert.equal(reads,1); assert.equal(dispatches,0); assert.deepEqual(await relay.advance(proposal),saved); assert.equal(reads,1);
    const row = (await f.pool.query("SELECT physical_start_nonce,effect_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1",[saved.operationId])).rows[0];
    assert.equal(row.physical_start_nonce,null); assert.equal(row.effect_result_receipt,null);
    await assert.rejects(access(join(root,"candidates")),error => error instanceof Error && "code" in error && error.code === "ENOENT");
    await f.store.transaction(db => deliverCodingResult(db,{ ...key, generation: scope.generation, operationId: saved.operationId, attemptId: saved.attemptId }));
    return;
  }
  assert.equal(saved.state.kind,"completed"); assert.ok(saved.prepared?.kind === "freeze_candidate");
  assert.deepEqual(saved.prepared.capture.tracked,manifest.entries.map(entry=>entry.path)); assert.equal(reads,1); assert.equal(dispatches,1);
  assert.deepEqual(await relay.advance(proposal),saved); assert.equal(reads,1); assert.equal(dispatches,1);
  await f.store.transaction(db => deliverCodingResult(db,{ ...key, generation: scope.generation, operationId: saved.operationId, attemptId: saved.attemptId }));
  const selectionRequest = { ...key, generation: scope.generation, candidateId: saved.prepared.capture.candidateId };
  await assert.rejects(f.store.transaction(db => prepareQualificationSource(db,selectionRequest)),/operation_conflict/,
    "A delivered freeze cannot authorize a check before full physical retirement");
  await relay.releaseResult({ ...key, generation: scope.generation, operationId: saved.operationId });
  await relay.releaseResult({ ...key, generation: scope.generation, operationId: saved.operationId });
  const row = (await f.pool.query(`SELECT state,effect_result_receipt,physical_start_nonce,birbcrew_ts.job_physical_start_receipt(operation) AS start
    FROM birbcrew_ts.job_operations operation WHERE operation_id=$1`,[saved.operationId])).rows[0];
  assert.deepEqual(row.state.evidence.start,row.start); assert.equal(row.effect_result_receipt.retired.receipt.nonce,row.physical_start_nonce);
  assert.equal(row.effect_result_receipt.retired.receipt.phase.start.nonce,row.physical_start_nonce);
  validateCandidateCleanup(saved, registry.attempts[0]);
  assert.throws(() => validateCandidateCleanup(saved, { ...registry.attempts[0], candidateId: randomUUID() }));
  assert.throws(() => validateCandidateCleanup(saved, { ...registry.attempts[0], requestDigest: "0".repeat(64) }));
  const retired = registry.attempts[0]; assert.ok("version" in retired);
  assert.throws(() => validateCandidateCleanup(saved, { ...retired, authority: { ...retired.authority, preparedDigest: "0".repeat(64) } }));
  const retained = JSON.parse(await readFile(join(root,"candidates",saved.prepared.capture.candidateId+".json"),"utf8"));
  assert.deepEqual(retained.entries.map((entry: { path: string }) => entry.path),[...new Set([...manifest.entries.map(entry=>entry.path),...proposed.request.newPaths])].sort());
  assert.equal(retained.requestDigest,canonicalDigest(saved.prepared.capture));
  assert.deepEqual(physicalStartTarget.strip().parse(row.start),physicalStartTarget.strip().parse(saved));
  const selected = await f.store.transaction(db => prepareQualificationSource(db,selectionRequest));
  assert.deepEqual(selected.producer,physicalStartTarget.strip().parse(saved));
  assert.equal(selected.read.candidate.candidateId,saved.prepared.capture.candidateId);
  await writeFile(join(root,"workspace/tracked.txt"),"Workspace changed again after this candidate froze\n");
  assert.deepEqual(await f.store.transaction(db => prepareQualificationSource(db,selectionRequest)),selected);
  await assert.rejects(f.store.transaction(db => prepareQualificationSource(db,{ ...selectionRequest, candidateId: randomUUID() })),/operation_conflict/);
  await assert.rejects(f.store.transaction(db => prepareQualificationSource(db,{ ...selectionRequest, generation: scope.generation+1 })),/operation_conflict/);
  const check = publicationToolRequests.qualify_candidate.parse({ kind: "qualify_candidate", candidateId: selected.read.candidate.candidateId,
    check: { kind: "not_run", name: "Source boundary only", reason: "This fixture does not execute a qualification check." } });
  const prepared = qualificationOperationPreparation.parse({ version: 1, backend: "runtime", kind: "qualify_candidate", reportId: randomUUID(),
    descriptorDigest: jobOperationDescriptor("qualify_candidate").descriptorDigest, source: selected });
  await f.store.transaction(async db => {
    for (const corruption of ["none","candidate","producer","completion","retirement","adoption","binding"] as const) {
      await db.query("SAVEPOINT qualification_source_boundary");
      const value = structuredClone(prepared);
      if(corruption==="candidate")value.source.read.candidate.treeDigest="0".repeat(64);
      if(corruption==="producer")value.source.producer.operationId=randomUUID();
      if(corruption==="completion")value.source.completionDigest="0".repeat(64);
      if(corruption==="retirement")value.source.retirementDigest="0".repeat(64);
      if(corruption==="adoption")value.source.read.scope.adoptionId=randomUUID();
      if(corruption==="binding")value.source.authorizationDigest="0".repeat(64);
      const insert = () => db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
        VALUES($1,$2,$3,'qualification-source-boundary','qualify_candidate',$4,$5,$6,$7,$8,'{"kind":"reserved"}','runtime','candidate_qualification',$9,'sql_nonce_v1') RETURNING operation_id`,
        [key.ownerId,key.jobId,f.input.episodeId,randomUUID(),randomUUID(),scope.generation,codingJson.stringify(check),canonicalDigest(check),canonical(value)]);
      if(corruption==="none") {
        const inserted = await insert(); await exerciseNotRunReport(db,{ ownerId: key.ownerId, operationId: inserted.rows[0].operation_id, prepared: value });
        await exerciseRunReports(db,{ ownerId: key.ownerId, episodeId: f.input.episodeId, root, prepared: value });
      }
      else await assert.rejects(insert(),/qualification requires exact|checkout requires exact/,corruption);
      await db.query("ROLLBACK TO SAVEPOINT qualification_source_boundary");await db.query("RELEASE SAVEPOINT qualification_source_boundary");
    }
  });
  return selected.read.candidate;
}
