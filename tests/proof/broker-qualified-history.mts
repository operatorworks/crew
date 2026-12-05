import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { z } from "zod";
import type { Pool } from "pg";
import type { MemberStore } from "../../src/service/store.ts";
import type { JobExecution } from "../../src/service/job-executions.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobOperations, type JobOperation } from "../../src/service/job-operations.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { brokerAttempt, brokerIntent } from "../../src/service/job-broker-contract.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { candidateManifest, candidateReceiptFromManifest } from "../../src/service/job-candidate-contract.ts";
import { candidateAttempt, observeCandidateActor } from "../../src/service/job-candidate-lifecycle.ts";
import { checkoutDirectoryIdentity } from "../../src/service/job-checkout-contract.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { operationEffectDispatch, operationEffectCompletion, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { gitSourceTree, gitSourceTreeReceiptFor, gitSourceTreeRequest } from "../../src/service/job-git-source-tree.ts";
import { collectGitConfiguration, gitConfigurationReceiptFor } from "../../src/service/job-git-configuration.ts";
import { runtimeCheckoutDispatch, runtimeCheckoutImport } from "../../src/service/job-runtime-checkout-contract.ts";
import { runtimeCheckoutAttempt } from "../../src/service/job-runtime-contract.ts";
import { prepareCandidateSource } from "../../src/service/job-candidate-source.ts";
import { freezeOperationPreparation, freezeOperationDispatch, freezePhysicalCapture } from "../../src/service/job-freeze-contract.ts";
import { jobOperationDescriptor } from "../../src/service/job-tool-catalog.ts";
import { runtimeQualificationDispatch } from "../../src/service/job-qualification-contract.ts";
import { runtimeQualificationStorageAttempt } from "../../src/service/job-runtime-qualification-contract.ts";
import { qualificationStorageWitness, qualificationNotRunReport, qualificationNativeResult, observeQualificationStorageSettlement } from "../../src/service/job-qualification-report.ts";
import { prepareCommitSource } from "../../src/service/job-commit-source.ts";

export const brokerHistoryInputs = z.strictObject({ manifest: candidateManifest, recovered: candidateAttempt,
  workspace: z.strictObject({ device: z.string().regex(/^[1-9][0-9]*$/), identity: checkoutDirectoryIdentity }) });

/** Dispatcher fixture prerequisites, not a physical fetch/checkout journey.
 * SQL reservations/claims/delivery/ACK are real. Fetch and checkout process
 * metadata, and the retrospective V2 copy lifecycle, are controlled inputs.
 * The captured receipt/actor/settlement and Root candidate bytes stay exact. */
export async function qualifiedBrokerHistory(input: { store: MemberStore; pool: Pool; execution: JobExecution;
  installationId: string; instanceId: string; history: z.infer<typeof brokerHistoryInputs> }) {
  const { store, execution, history } = input, journal = new JobOperations(), jobs = new JobStore(), starts = new JobPhysicalStarts(input.pool);
  const key = { ownerId: execution.ownerId, jobId: execution.jobId }, scope = { ...key, generation: execution.generation };
  const epoch = { installationId: input.installationId, instanceId: input.instanceId }, physicalTargets: Array<z.infer<typeof physicalStartTarget>> = [];
  const original = history.recovered; assert.ok(original.phase.kind === "completed");
  assert.deepEqual(original.phase.receipt, candidateReceiptFromManifest(history.manifest));
  assert.equal(original.jobId, key.jobId); assert.equal(original.generation, scope.generation);
  const receipt = original.phase.receipt, settlement = original.phase.settlement;
  const tree = prepareCandidateTree({ format: "sha1", entries: [] });
  const sourceManifest = gitSourceTree.parse({ version: 1, commit: { format: "sha1", hex: "a".repeat(40) },
    gitTree: tree.gitTree, treeDigest: tree.treeDigest, entries: [], bytes: 0 });
  assert.deepEqual(history.manifest.request.parentGitTree, sourceManifest.gitTree);
  assert.equal(history.manifest.request.parentTreeDigest, sourceManifest.treeDigest);
  assert.deepEqual(history.manifest.request.tracked, []);

  type Request = z.infer<(typeof publicationToolRequests)["fetch_repository" | "checkout_repository" | "freeze_candidate" | "qualify_candidate" | "commit_candidate"]>;
  async function reserve(request: Request, forced?: z.infer<typeof freezeOperationPreparation>) {
    return store.transaction(async db => {
      const job = await jobs.get(db, key.ownerId, key.jobId), nativeCallId = "owned-history-" + request.kind;
      const { rows: [row] } = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1", [job.activeEpisode]);
      const checkpoint = parseCodingCheckpoint(codingJson.read(row.checkpoint));
      assert.ok(!checkpoint.pending?.slots.some(slot => slot.kind === "proposed"));
      const { kind: _kind, ...arguments_ } = request;
      const proposal = { ...fauxAssistantMessage([fauxToolCall(request.kind, arguments_, { id: nativeCallId })], { stopReason: "toolUse" }),
        api: "fixture", provider: "fixture", model: "fixture", thinkingLevel: "off" };
      const next = parseCodingCheckpoint({ ...checkpoint, pending: { proposal, slots: [{ kind: "proposed", nativeCallId, toolName: request.kind }] } });
      await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$2 WHERE episode_id=$1", [job.activeEpisode, codingJson.stringify(next)]);
      if (!forced) return journal.reserve(db, { ...scope, episodeId: job.activeEpisode, nativeCallId, kind: request.kind, input: request, firstStart: "sql_nonce_v1" });
      assert.equal(request.kind, "freeze_candidate");
      // Immutable manifest IDs predate this controlled SQL prerequisite chain.
      // The normal preparation triggers still validate the complete source.
      await db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
        VALUES($1,$2,$3,$4,'freeze_candidate',$5,$6,$7,$8,$9,'{"kind":"reserved"}','allocator','candidate_capture',$10,'sql_nonce_v1')`,
      [key.ownerId,key.jobId,job.activeEpisode,nativeCallId,forced.capture.operationId,forced.capture.attemptId,scope.generation,codingJson.stringify(request),canonicalDigest(request),canonical(forced)]);
      return journal.get(db, { ownerId: key.ownerId, operationId: forced.capture.operationId });
    });
  }
  async function dispatch(operation: JobOperation) {
    return store.transaction(async db => (await journal.claimStart(db, { ...scope, operationId: operation.operationId,
      attemptId: operation.attemptId, firstStart: "sql_nonce_v1" })).operation);
  }
  async function claim(operation: JobOperation) {
    const target = physicalStartTarget.strip().parse(operation), decision = await starts.claim({ ...target, ...epoch, nonce: randomBytes(32).toString("hex") });
    assert.equal(decision.kind, "claimed"); physicalTargets.push(target); return decision.receipt;
  }
  async function complete(operation: JobOperation, observed: Parameters<typeof operationEffectCompletion>[1], retired: Parameters<typeof operationEffectRetirement>[1]) {
    const completion = operationEffectCompletion(operation, observed); assert.ok(completion && "evidence" in completion);
    await store.transaction(async db => {
      const saved = await journal.completeEvidence(db, completion);
      await deliverCodingResult(db, { ...scope, operationId: operation.operationId, attemptId: operation.attemptId });
      await journal.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: operationEffectRetirement(saved, retired) });
    });
  }

  const fetchRequest = publicationToolRequests.fetch_repository.parse({ kind: "fetch_repository", repository: { host: "github.com", owner: "fixture", name: "repository" }, branch: "main", transport: "ssh" });
  const fetchOperation = await dispatch(await reserve(fetchRequest)), fetchStart = await claim(fetchOperation);
  assert.ok(fetchOperation.prepared?.backend === "broker");
  const bootId = randomUUID(), now = new Date().toISOString(), handle = { version: 1, deadlineNs: "123456789012345",
    workspaceLeaseDigest: fetchOperation.prepared.workspaceLeaseDigest, resourcePolicyDigest: canonicalDigest(brokerResourcePolicy),
    views: { layout: "private_quota_v1", mode: "mutation", device: "1", projectId: 1000000, hardBytes: 8388608, hardInodes: 512,
      rootInode: "2", workInode: "3", homeInode: "4", tmpInode: "5", outputInode: "6" },
    attemptId: fetchOperation.attemptId, nonce: fetchStart.nonce, cgroupInode: "999", credentialUid: 2000,
    supervisor: { bootId, pid: 101, birth: "1" }, worker: { bootId, pid: 102, birth: "2" } };
  const death = { version: 1, attemptId: fetchOperation.attemptId, bootId, cgroupInode: handle.cgroupInode,
    observedBy: { bootId, pid: 103, birth: "3" }, observedAt: now, procsEmpty: true, populated: false,
    observedProcesses: [handle.supervisor, handle.worker], observedProcessesGone: true };
  const configuration = await collectGitConfiguration(sourceManifest, async function* () { throw new Error("Empty source has no configuration"); });
  const sourceId = gitSourceTreeRequest.shape.sourceId.parse(fetchOperation.operationId);
  const facts = brokerWorkerFacts.parse({ kind: "fetch", commit: sourceManifest.commit, ref: `refs/crew/fetch/${fetchOperation.operationId}`,
    bundle: { version: 1, bundleId: fetchOperation.operationId, commit: sourceManifest.commit, bytes: 256, digest: "b".repeat(64) },
    sourceTree: gitSourceTreeReceiptFor({ sourceId, source: sourceManifest }), configuration: gitConfigurationReceiptFor({ sourceId, configuration }),
    jobBranch: { ref: `refs/heads/codex/crew-${key.jobId}`, tip: null } });
  const fetched = brokerAttempt.parse({ ...physicalStartTarget.strip().parse(fetchOperation), prepared: fetchOperation.prepared,
    phase: { kind: "completed", result: brokerWorkerResult(facts), handle, start: fetchStart, exit: { kind: "exit", code: 0 },
      death: { ...death, evidenceDigest: canonicalDigest(death) }, outputDigest: "d".repeat(64),
      worker: { version: 1, recipeDigest: canonicalDigest(fetchOperation.prepared.recipe), factsDigest: canonicalDigest(facts), facts } } });
  assert.ok(fetched.phase.kind === "completed");
  const fetchedPhase = fetched.phase, fetchRetired = brokerAttempt.parse({ ...fetched, phase: { kind: "retired", handle: fetchedPhase.handle,
    start: fetchedPhase.start, death: fetchedPhase.death, resultDigest: canonicalDigest(fetchedPhase.result), evidenceDigest: canonicalDigest(fetchedPhase) } });
  await complete(fetchOperation, { backend: "broker", attempt: fetched }, { backend: "broker", attempt: fetchRetired });

  const checkout = await dispatch(await reserve(publicationToolRequests.checkout_repository.parse({ kind: "checkout_repository", fetchOperationId: fetchOperation.operationId })));
  const checkoutInput = runtimeCheckoutDispatch.parse(operationEffectDispatch(checkout).input), checkoutStart = await claim(checkout);
  const importedRequest = runtimeCheckoutImport(checkoutInput), imported = { ...importedRequest, treeDigest: importedRequest.source.treeDigest,
    entries: importedRequest.source.entries, bytes: importedRequest.source.bytes };
  const stage = { version: 1, jobId: key.jobId, operationId: checkout.operationId, attemptId: checkout.attemptId,
    leaseDigest: "3".repeat(64), device: history.workspace.device, root: { inode: "2", birthtimeNs: "10" },
    workspace: { inode: "3", birthtimeNs: "11" }, staged: history.workspace.identity };
  const installed = runtimeCheckoutAttempt.parse({ ...checkoutInput, version: 3, toolKind: "checkout_repository", nonce: checkoutStart.nonce,
    containerName: `crew-attempt-${checkout.attemptId}`, phase: { kind: "completed", start: checkoutStart,
      outcome: { kind: "installed", installation: { version: 1, installationId: input.installationId, runtimePolicyDigest: "4".repeat(64),
        workspaceIdentity: history.workspace.identity, plan: { version: 1, target: physicalStartTarget.strip().parse(checkoutInput),
          adoptionId: execution.adoptionId, bindingRevision: checkoutInput.prepared.source.bindingRevision, imported, stage } } },
      exit: { containerId: "5".repeat(64), finishedAt: now, exitCode: 0, noDescendants: true, evidenceDigest: "6".repeat(64) },
      result: { text: JSON.stringify({ kind: "checkout_repository", outcome: "installed" }), isError: false } } });
  assert.ok(installed.phase.kind === "completed"); const { result: installedResult, ...installedPhase } = installed.phase;
  await complete(checkout, { backend: "runtime", attempt: installed }, { backend: "runtime", attempt: runtimeCheckoutAttempt.parse({ ...installed,
    phase: { ...installedPhase, kind: "retired", resultDigest: canonicalDigest(installedResult) } }) });

  const selected = await store.transaction(db => prepareCandidateSource(db, scope));
  const freezePrepared = freezeOperationPreparation.parse({ version: 1, backend: "allocator", kind: "freeze_candidate",
    descriptorDigest: jobOperationDescriptor("freeze_candidate").descriptorDigest, source: selected, manifest: sourceManifest, capture: history.manifest.request });
  const frozen = await dispatch(await reserve(publicationToolRequests.freeze_candidate.parse({ kind: "freeze_candidate", newPaths: history.manifest.request.newPaths }), freezePrepared));
  const frozenInput = freezeOperationDispatch.parse({ ...physicalStartTarget.strip().parse(frozen), request: frozen.input, prepared: frozen.prepared }), capture = freezePhysicalCapture(frozenInput);
  const candidateStart = await starts.claimCandidate({ ...capture.authority, ...epoch, nonce: randomBytes(32).toString("hex"), capture: capture.request });
  assert.equal(candidateStart.kind, "claimed"); physicalTargets.push(physicalStartTarget.strip().parse(frozen));
  // This V2 wrapper is explicitly controlled retrospective lifecycle metadata;
  // it is never returned by, or written back to, the real legacy allocator.
  const wrapped = candidateAttempt.parse({ ...original, version: 2, authority: capture.authority, nonce: candidateStart.receipt.nonce,
    phase: { kind: "completed", start: candidateStart.receipt, receipt, settlement } });
  const wrappedRetired = candidateAttempt.parse({ ...wrapped, phase: { kind: "retired", start: candidateStart.receipt,
    receiptDigest: canonicalDigest(receipt), settlement } });
  await complete(frozen, { backend: "allocator", attempt: wrapped }, { backend: "allocator", attempt: wrappedRetired });

  const check = { kind: "not_run", name: "Dispatcher source boundary", reason: "This dispatcher fixture does not run a build or test container." };
  const qualification = await dispatch(await reserve(publicationToolRequests.qualify_candidate.parse({ kind: "qualify_candidate", candidateId: receipt.candidateId, check })));
  const qualificationInput = runtimeQualificationDispatch.parse(operationEffectDispatch(qualification).input), qualificationStart = await claim(qualification);
  assert.ok(qualificationInput.request.check.kind === "not_run"); const notRun = qualificationInput.request.check;
  const actor = await observeCandidateActor(), policyDigest = "8".repeat(64), witnessFacts = { version: 1,
    scope: { jobId: key.jobId, generation: scope.generation }, observer: actor, observedAt: new Date().toISOString(), policyDigest,
    coverageDigest: "7".repeat(64), noRepositoryWriters: true };
  const witness = qualificationStorageWitness.parse({ ...witnessFacts, evidenceDigest: canonicalDigest(witnessFacts) });
  const report = qualificationNotRunReport.parse({ version: 1, kind: "not_run", target: physicalStartTarget.strip().parse(qualification),
    reportId: qualificationInput.prepared.reportId, candidate: receipt, checkDigest: canonicalDigest(notRun), checkName: notRun.name,
    reason: notRun.reason, policyDigest, finishedAt: new Date().toISOString(), witness });
  const directory = await mkdtemp(join(tmpdir(), "crew-dispatch-report-"));
  try {
    const file = await open(join(directory, "report.json"), "wx", 0o600);
    try { await file.writeFile(canonical(report)); await file.chmod(0o400); await file.sync(); } finally { await file.close(); }
    const storageSettlement = await observeQualificationStorageSettlement(actor); assert.ok(storageSettlement);
    const reported = runtimeQualificationStorageAttempt.parse({ ...qualificationInput, version: 5, toolKind: "qualify_candidate",
      nonce: qualificationStart.nonce, containerName: `crew-attempt-${qualification.attemptId}`, actor, witness,
      phase: { kind: "completed", start: qualificationStart, report, settlement: storageSettlement, result: qualificationNativeResult(report) } });
    assert.ok(reported.phase.kind === "completed"); const { result: reportedResult, ...reportedPhase } = reported.phase;
    await complete(qualification, { backend: "runtime", attempt: reported }, { backend: "runtime", attempt: runtimeQualificationStorageAttempt.parse({ ...reported,
      phase: { ...reportedPhase, kind: "retired", resultDigest: canonicalDigest(reportedResult) } }) });
  } finally { await rm(directory, { recursive: true }); }
  const reports = [qualificationInput.prepared.reportId];
  const source = await store.transaction(db => prepareCommitSource(db, { ...scope, candidateId: receipt.candidateId, reportIds: reports }));
  assert.deepEqual(source.source.read.candidate, receipt); assert.equal(source.reports[0]?.status, "not_run");
  const commit = await reserve(publicationToolRequests.commit_candidate.parse({ kind: "commit_candidate", candidateId: receipt.candidateId,
    reportIds: reports, message: "Must remain gated" }));
  assert.equal(commit.state.kind, "reserved");
  const intent = brokerIntent.parse(operationEffectDispatch(commit).input);
  assert.equal(intent.prepared.version, 2); assert.deepEqual(intent.prepared.recipe.kind === "commit" ? intent.prepared.recipe.candidate : null, receipt);
  return { intent, spentIntent: brokerIntent.parse(operationEffectDispatch(fetchOperation).input), physicalTargets, evidence: { upstreamPhysicalHistory: "controlled", originalCaptureSqlAuthorized: false,
    originalCandidateReceiptPreserved: true, actualSqlPrerequisiteClaims: 4, actualNotRunReportStorage: true } };
}
