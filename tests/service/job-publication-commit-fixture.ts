import { collectGitConfiguration, gitConfigurationReceiptFor } from "../../src/service/job-git-configuration.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { modelFixture } from "./job-model-fixtures.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { operationEffectCompletion } from "../../src/service/job-operation-effects.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { prepareCommitSource } from "../../src/service/job-commit-source.ts";
import { preparePublicationObservationSource } from "../../src/service/job-publication-observation-source.ts";
import { brokerAttempt, brokerIntent } from "../../src/service/job-broker-contract.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { gitSourceTree, gitSourceTreeReceiptFor, gitSourceTreeRequest } from "../../src/service/job-git-source-tree.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";

type Fixture = Awaited<ReturnType<typeof modelFixture>>;
/** Native proposals and SQL reservation, source selection, nonce, completion,
 * delivery and retirement are real. Broker process metadata is controlled;
 * actual Git import and process isolation have separate runtime proofs. */
export async function qualifyNativeCommit(input: { f: Fixture; scope: Fixture["scope"]; epoch: { installationId: string; instanceId: string };
  candidateId: string; reportIds: string[]; manifest: z.infer<typeof candidateManifest>;
  readConfiguration?:Parameters<typeof collectGitConfiguration>[1] }) {
  const { f, epoch } = input, key = { ownerId: input.scope.ownerId, jobId: input.scope.jobId }, before = f.requests();
  const old = await f.store.transaction(db => f.executions.get(db,key)); assert.ok(old);
  const workspace=await f.store.transaction(db=>f.executions.brokerWorkspace(db,input.scope));assert.ok(workspace);
  const termination = { ...f.proof, workerId: input.scope.workerId };
  await f.store.transaction(db => f.executions.prepareRelease(db,{ ...input.scope, termination }));
  await f.store.transaction(db => f.executions.release(db,{ ...input.scope, termination, installationId: epoch.installationId,
    effects: controlledCleanup({ installationId: epoch.installationId, jobId: key.jobId, generation: input.scope.generation, adoptionId: old.adoptionId }) }));
  const acquired = await f.store.transaction(db => f.executions.acquire(db,key)); assert.ok(acquired.kind === "acquired");
  const execution = acquired.execution, scope = { ...key, generation: execution.generation, workerId: execution.workerId };
  await f.store.transaction(db => f.executions.recordBrokerWorkspace(db,{ ...scope, installationId: epoch.installationId,
    preparation: { version: 1, jobId: key.jobId, generation: scope.generation, adoptionId: execution.adoptionId,
      identity: { ...epoch, policyDigest: "e".repeat(64) }, workspaceLeaseDigest: workspace.workspaceLeaseDigest, preparedAt: new Date().toISOString() } }));
  const segment = await f.store.transaction(db => f.models.reserve(db,{ ...scope, episodeId: f.input.episodeId })), modelTarget = { ...scope, segmentId: segment.segmentId };
  assert.equal((await f.store.transaction(db => f.models.claimStart(db,modelTarget))).kind,"start");
  const next = await runCodingPiSegment({ checkpoint: parseCodingCheckpoint(codingJson.read(await f.readCheckpoint())), segmentId: segment.segmentId,
    signal: AbortSignal.timeout(10000) },f.profile); assert.ok(next.kind === "proposed");
  await f.store.transaction(db => f.models.complete(db,{ ...modelTarget, checkpoint: next.checkpoint, text: next.text, usage: next.usage,
    termination: { ...f.proof, workerId: scope.workerId } }));
  assert.equal(f.requests(),before+1); assert.equal(next.proposals.length,1);
  const proposal = next.proposals[0]; assert.ok(proposal.request.kind === "commit_candidate");
  const selection = { ...key, generation: scope.generation, candidateId: input.candidateId, reportIds: input.reportIds };
  const source = await f.store.transaction(db => prepareCommitSource(db,selection));
  const operations = new JobOperations(), starts = new JobPhysicalStarts(f.pool);
  // Check the database boundary before inserting the real proposal, so another
  // holding operation cannot conceal a malformed preparation's refusal.
  await f.store.transaction(async db => {
    const operationId = randomUUID(), prepared = await new JobPublication().prepare(db,{ ...scope, operationId, request: proposal.request });
    assert.ok(prepared.kind === "prepared" && prepared.prepared.version === 2);
    for (const mutation of ["legacy", "candidate", "report", "parent", "author", "message", "binding", "retirement"] as const) {
      const body = structuredClone(prepared.prepared);
      let corrupt: unknown = body;
      if (mutation === "legacy") corrupt = { ...body, version: 1 };
      if (mutation === "candidate") body.qualification.candidate.treeDigest = "0".repeat(64);
      if (mutation === "report") body.qualification.reports = [];
      if (mutation === "parent") body.parent.commit.hex = "0".repeat(body.parent.commit.hex.length);
      if (mutation === "author") body.recipe.plan.author.name = "Injected identity";
      if (mutation === "message") body.recipe.plan.message = "Different message";
      if (mutation === "binding") body.bindingRevision++;
      if (mutation === "retirement") body.qualification.reports[0].retirementDigest = "0".repeat(64);
      await db.query("SAVEPOINT commit_preparation_boundary");
      await assert.rejects(db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,
        input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
        VALUES($1,$2,$3,'commit-boundary','commit_candidate',$4,$5,$6,$7,$8,'{"kind":"reserved"}','broker','local_commit',$9,'sql_nonce_v1')`,
      [key.ownerId,key.jobId,f.input.episodeId,operationId,randomUUID(),scope.generation,codingJson.stringify(proposal.request),canonicalDigest(proposal.request),canonical(corrupt)]),/commit/,mutation);
      await db.query("ROLLBACK TO SAVEPOINT commit_preparation_boundary"); await db.query("RELEASE SAVEPOINT commit_preparation_boundary");
    }
  });
  let retained: z.infer<typeof brokerAttempt> | undefined, committedSource: z.infer<typeof gitSourceTree> | undefined, dispatches = 0, failure: unknown;
  const relay = new JobToolRelay({ store: f.store, runtime: { async progress() { return { kind: "unavailable" }; } }, effects: {
    async readRetire() { throw new Error("Unexpected physical read retirement in this controlled fixture"); },
    async readCandidateSource() { throw new Error("Commit must not read a mutable checkout"); },
    async readPublicationSource() { throw new Error("Unexpected publication read in this fixture"); },
    async dispatch(value) {
      try {
        dispatches++;
        const { input: intent } = z.strictObject({ backend: z.literal("broker"), input: brokerIntent }).parse(value), prepared = intent.prepared;
        assert.ok(prepared.version === 2); assert.deepEqual(prepared.parent,source.parent); assert.deepEqual(prepared.qualification,source.qualification);
        const target = physicalStartTarget.extend({ backend: z.literal("broker") }).strip().parse(intent);
        const start = await starts.claim({ ...target, ...epoch, nonce: randomBytes(32).toString("hex") }); assert.ok(start.kind === "claimed");
        const bootId = randomUUID(), actor = { bootId, pid: 301, birth: "1" };
        const handle = { version: 1, deadlineNs: "123456789012345", workspaceLeaseDigest: prepared.workspaceLeaseDigest,
          views: { layout: "private_quota_v1", mode: "mutation", device: "1", projectId: 1000000, hardBytes: 8388608, hardInodes: 512,
            rootInode: "2", workInode: "3", homeInode: "4", tmpInode: "5", outputInode: "6" },
          resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), attemptId: target.attemptId, nonce: start.receipt.nonce, cgroupInode: "999", credentialUid: 2000,
          supervisor: actor, worker: { ...actor, pid: 302, birth: "2" } };
        const deathFacts = { version: 1, attemptId: target.attemptId, bootId, cgroupInode: handle.cgroupInode,
          observedBy: { ...actor, pid: 303, birth: "3" }, observedAt: new Date().toISOString(), procsEmpty: true, populated: false,
          observedProcesses: [handle.supervisor,handle.worker], observedProcessesGone: true };
        committedSource = gitSourceTree.parse({ version: 1, commit: prepared.expectedCommit, gitTree: input.manifest.gitTree,
          treeDigest: input.manifest.treeDigest, entries: input.manifest.entries, bytes: input.manifest.bytes });
        const sourceTree = gitSourceTreeReceiptFor({ sourceId: gitSourceTreeRequest.shape.sourceId.parse(intent.operationId), source: committedSource });
        const configuration = await collectGitConfiguration(committedSource,input.readConfiguration ?? async function* () { throw new Error("No configuration file selected in this source fixture"); });
        const facts = brokerWorkerFacts.parse({ kind: "commit", commitId: prepared.commitId, commit: prepared.expectedCommit,
          tree: prepared.recipe.plan.tree, parent: prepared.recipe.plan.parent, metadataDigest: canonicalDigest(prepared.recipe.plan),
          manifestDigest: prepared.qualification.candidate.manifestDigest, sourceTree,
          configuration:gitConfigurationReceiptFor({sourceId:sourceTree.sourceId,configuration}) });
        retained = brokerAttempt.parse({ ...intent, phase: { kind: "completed", handle, start: start.receipt, result: brokerWorkerResult(facts),
          exit: { kind: "exit", code: 0 }, death: { ...deathFacts, evidenceDigest: canonicalDigest(deathFacts) }, outputDigest: "f".repeat(64),
          worker: { version: 1, recipeDigest: canonicalDigest(prepared.recipe), factsDigest: canonicalDigest(facts), facts } } });
        // Lose the reply after completion. The next relay call must adopt this
        // same receipt, without creating a second broker start or commit plan.
        throw new Error("Owned fixture lost the completed commit reply");
      } catch (error) { failure = error; throw error; }
    },
    async status() { assert.ok(retained); return { backend: "broker", attempt: retained }; },
    async acknowledge(value) {
      assert.ok(retained?.phase.kind === "completed" || retained?.phase.kind === "retired");
      const digest = z.object({ input: z.object({ resultDigest: z.string() }) }).parse(value).input.resultDigest;
      if (retained.phase.kind === "completed") retained = brokerAttempt.parse({ ...retained, phase: { kind: "retired", handle: retained.phase.handle,
        start: retained.phase.start, resultDigest: digest, evidenceDigest: canonicalDigest(retained.phase), death: retained.phase.death } });
      else assert.equal(digest,retained.phase.resultDigest);
      return { backend: "broker", attempt: retained };
    },
  } });
  const request = { ...key, generation: scope.generation, episodeId: f.input.episodeId, nativeCallId: proposal.nativeCallId, request: proposal.request };
  const first = await relay.advance(request); assert.equal(first.state.kind,"uncertain");
  if (!retained) throw failure;
  const observed = operationEffectCompletion(first,{backend:"broker",attempt:retained});
  assert.ok(observed && "version" in observed && observed.version === 2 && observed.evidence.backend === "broker" && observed.evidence.worker?.facts.kind === "commit");
  const worker = observed.evidence.worker; assert.ok(worker.facts.kind === "commit");
  const configuration = worker.facts.configuration; assert.ok(configuration);
  for (const changed of [null,{...configuration,sourceId:randomUUID()},{...configuration,sourceDigest:"0".repeat(64)},
    {...configuration,commit:{...configuration.commit,hex:"0".repeat(configuration.commit.hex.length)}},
    {...configuration,gitTree:{...configuration.gitTree,hex:"0".repeat(configuration.gitTree.hex.length)}},
    {...configuration,metadataBytes:0},{...configuration,metadataBytes:16777217},{...configuration,digest:"invalid"},
    {...configuration,kind:"invented"},{...configuration,unexpected:"field"}]) {
    const facts = {...worker.facts,configuration:changed}, altered = {...observed,result:{text:JSON.stringify(facts),isError:false},
      evidence:{...observed.evidence,worker:{...worker,facts,factsDigest:canonicalDigest(facts)}}};
    await assert.rejects(f.store.transaction(db => db.query("UPDATE birbcrew_ts.job_operations SET state=$3 WHERE owner_id=$1 AND operation_id=$2",
      [key.ownerId,first.operationId,codingJson.stringify(altered)])),/commit completion must match/);
  }
  const completed = await relay.advance(request); assert.ok(completed.state.kind === "completed"); assert.equal(dispatches,1);
  assert.equal(JSON.parse(completed.state.result.text).commitId,completed.operationId);
  assert.deepEqual(await relay.advance(request),completed);
  await assert.rejects(f.store.transaction(db => prepareCommitSource(db,selection)),/operation_conflict/);
  await assert.rejects(f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation: scope.generation })));
  const delivery = await f.store.transaction(db => deliverCodingResult(db,{ ...key, generation: scope.generation, operationId: completed.operationId, attemptId: completed.attemptId }));
  assert.equal(delivery.pending?.slots.find(slot => slot.nativeCallId === proposal.nativeCallId)?.kind,"settled");
  await assert.rejects(f.store.transaction(db => prepareCommitSource(db,selection)),/operation_conflict/);
  await assert.rejects(f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation: scope.generation })));
  await relay.releaseResult({ ...key, generation: scope.generation, operationId: completed.operationId }); await relay.releaseResult({ ...key, generation: scope.generation, operationId: completed.operationId });
  const selected = await f.store.transaction(db => prepareCommitSource(db,selection));
  assert.equal(selected.parent.kind,"commit"); assert.equal(selected.parent.producer.operationId,completed.operationId);
  assert.equal(dispatches,1); assert.ok(committedSource); return { scope, source: committedSource };
}
