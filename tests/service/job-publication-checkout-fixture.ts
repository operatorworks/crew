import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import { collectGitConfiguration, gitConfigurationReceiptFor } from "../../src/service/job-git-configuration.ts";
import { preparePublicationSource } from "../../src/service/job-publication-source.ts";
import { preparePublicationObservationSource } from "../../src/service/job-publication-observation-source.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { publicationToolRequests, operationIdSchema } from "@birbcrew/client/contract";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { modelFixture } from "./job-model-fixtures.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { JobRecovery } from "../../src/service/job-recovery.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { physicalStartCatalogDigest, jobOperationDescriptor,jobToolCatalog } from "../../src/service/job-tool-catalog.ts";
import { prepareCheckoutSource } from "../../src/service/job-checkout-source.ts";
import { candidateCaptureFromSource, prepareCandidateSource } from "../../src/service/job-candidate-source.ts";
import { gitSourceTree, gitSourceTreeReceiptFor, gitSourceTreeRequest } from "../../src/service/job-git-source-tree.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob } from "../../src/service/job-git-objects.ts";
import { physicalStartTarget, physicalStartReceipt } from "../../src/service/job-physical-start-contract.ts";
import { brokerAttempt } from "../../src/service/job-broker-contract.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { runtimeCheckoutAttempt } from "../../src/service/job-runtime-contract.ts";
import { runtimeCheckoutDispatch, runtimeCheckoutImport } from "../../src/service/job-runtime-checkout-contract.ts";
import { effectsDispatch } from "../../src/service/job-effects-contract.ts";
import { operationEffectCompletion, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { qualifyNativeFreeze } from "./job-publication-freeze-fixture.ts";
import { qualifyNativeCommit } from "./job-publication-commit-fixture.ts";
import { qualifyNativePush, type PhysicalPublicationFixture } from "./job-publication-push-fixture.ts";
import { qualifyNativeMetadata, type MetadataRequest, type MetadataWatchProbe, type WatchInteractionResponse,type NativeRepairProposal } from "./job-publication-metadata-fixture.ts";
import { qualifyNativeNotRun, nativeNotRunCheck } from "./job-qualification-native-fixture.ts";

// Native proposals, SQL admission/first-start/completion/ACK and delivery are
// real. Physical producer/runtime receipts are controlled fault injection.
export const checkoutScenarios = [
  ["installed", false, false, false, "none", false, false],
  ["installed", false, false, false, "none", false, false, true],
  ["workspace_not_empty", false, false, false, "none", false, false],
  ["import_refused", false, false, false, "none", false, false],
  ["installed", true, false, false, "none", false, false],
  ["installed", false, true, false, "none", false, false],
  ["installed", false, false, true, "none", false, false],
  ["installed", false, false, false, "none", true, false],
  ["installed", false, false, false, "none", false, true],
  ["installed", false, false, false, "none", false, "adopt"],
  ["installed", false, false, false, "none", false, "pause"],
  ["installed", false, false, false, "none", false, "stop"],
  ...(["approve", "reject", "expire", "paused", "stop"] as const).map(choice => ["installed", false, false, false, choice, false, false] as const),
] as const;
export type CheckoutScenario = typeof checkoutScenarios[number];

export function checkoutScenarioName([outcomeKind, recovery, unclaimedProducer, preparationOverflow, workflow, prewriteRefusal, independentRead, metadataRecovery]:CheckoutScenario) {
  return `checkout ${unclaimedProducer ? "refuses an unclaimed producer" : `journals ${outcomeKind}${recovery ? " through owner recovery" : ""}${preparationOverflow ? " with an oversized freeze preparation" : ""}`} against the exact retired fetch (${workflow} workflow approval${prewriteRefusal ? ", prewrite refusal" : ""}${metadataRecovery ? ", lost metadata responses" : ""}${independentRead === "adopt" ? ", independent semantic adoption" : typeof independentRead === "string" ? ", reader " + independentRead : independentRead ? ", independent reader claim" : ""})`;
}

export async function qualifyNativeCheckout(t:TestContext, [outcomeKind, recovery, unclaimedProducer, preparationOverflow, workflow, prewriteRefusal, independentRead, metadataRecovery]:CheckoutScenario, physical?:PhysicalPublicationFixture, watchProbe?:MetadataWatchProbe,
  options:{database?:Parameters<typeof modelFixture>[4];pullNumber?:number;metadataBody?:string;minimalWatch?:boolean}={}) {
  let plainResponseRequested=false,plainResponses=0,interactionResponse:WatchInteractionResponse|null=null;
  let plainResponseText:string|null=null;
  let repairProposal:NativeRepairProposal|null=null,repairResponses=0;
  let fetchOperationId: string | null = null;
  let freezeRequested = false;
  let qualificationCandidateId: string | null = null;
  let refreeze = false;
  let commitArguments: Omit<ReturnType<typeof publicationToolRequests.commit_candidate.parse>,"kind"> | null = null, commitCalls = 0;
  let pushCommitId:string|null = null, pushCalls = 0;
  let metadataCall: { request: MetadataRequest; nativeCallId: string } | null = null, metadataProposals = 0;
  const captureRoot = await mkdtemp(join(tmpdir(),"crew-native-freeze-")); t.after(() => rm(captureRoot,{ recursive: true, force: true }));
  await mkdir(join(captureRoot,"workspace")); await writeFile(join(captureRoot,"workspace/tracked.txt"),"old\n");
  const selectedNewPaths = workflow === "none" ? ["new.txt"] : [".github/workflows/ci.yml","new.txt"];
  const readConfiguration:Parameters<typeof collectGitConfiguration>[1] = async function* (entry) {yield await readFile(join(captureRoot,"workspace",entry.path));};
  if (workflow !== "none") {await mkdir(join(captureRoot,"workspace/.github/workflows"),{recursive:true});await writeFile(join(captureRoot,"workspace/.github/workflows/ci.yml"),"on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo owned fixture\n");}
  const workspaceMetadata = await lstat(join(captureRoot,"workspace"),{ bigint: true });
  const fetch = publicationToolRequests.fetch_repository.parse({ kind: "fetch_repository", repository: { host: "github.com", owner: "acme", name: "widget" }, branch: "main", transport: "ssh" });
  const f = await modelFixture(t, () => {
    if(repairProposal){repairResponses++;return fauxAssistantMessage(repairProposal.map(({id,request})=>{
      const {kind,...args}=request;return fauxToolCall(jobToolCatalog[kind].name,args,{id});
    }),{stopReason:"toolUse"});}
    return interactionResponse!==null ? fauxAssistantMessage([interactionResponse.kind==="question" ? fauxToolCall("ask_owner",{question:interactionResponse.question},{id:"watch-owner-interaction"}) : interactionResponse.kind==="resolution" ? fauxToolCall("record_feedback_resolution",{publication:interactionResponse.publication},{id:"watch-owner-interaction"}) : fauxToolCall("read_github_issue",{repository:interactionResponse.request.repository,number:interactionResponse.request.number},{id:"watch-owner-interaction"})],{stopReason:"toolUse"}) : plainResponseRequested ? fauxAssistantMessage(plainResponseText??"The owned acme/widget source was qualified, committed and published to its recorded branch, with a registered draft pull request. Retain every operation receipt and the exact original owner goal. Investigate the registered PR feedback within the assigned repair limits.") : metadataCall ? (() => { const { kind, ...args } = metadataCall.request; return fauxAssistantMessage([fauxToolCall(kind,args,{ id: metadataCall.nativeCallId })],{ stopReason: "toolUse" }); })() : pushCommitId ? fauxAssistantMessage([fauxToolCall("push_commit",{commitId:pushCommitId},{id:"push-saved-commit-"+(++pushCalls)})],{stopReason:"toolUse"}) : refreeze ? fauxAssistantMessage([fauxToolCall("freeze_candidate",{newPaths:[]},{id:"freeze-committed-source"})],{stopReason:"toolUse"}) : commitArguments ? fauxAssistantMessage([fauxToolCall("commit_candidate",commitArguments,{ id: "commit-exact-source-"+(++commitCalls) })],{ stopReason: "toolUse" }) : qualificationCandidateId ? fauxAssistantMessage([fauxToolCall("qualify_candidate", { candidateId: qualificationCandidateId, check: nativeNotRunCheck }, { id: "qualify-exact-candidate" })], { stopReason: "toolUse" }) : freezeRequested ? fauxAssistantMessage([fauxToolCall("freeze_candidate", { newPaths: selectedNewPaths }, { id: "freeze-exact-source" })], { stopReason: "toolUse" }) : fetchOperationId ? fauxAssistantMessage([fauxToolCall("checkout_repository", { fetchOperationId }, { id: "checkout-exact-fetch" })], { stopReason: "toolUse" }) :
    fauxAssistantMessage([fauxToolCall("fetch_repository", { repository: fetch.repository, branch: fetch.branch, transport: fetch.transport }, { id: "fetch-exact-source" })], { stopReason: "toolUse" });
  }, undefined, `Fix acme/widget#${options.pullNumber??17}`,options.database);
  const key = { ownerId: f.scope.ownerId, jobId: f.scope.jobId }, operations = new JobOperations(), starts = new JobPhysicalStarts(f.pool);
  let generation = f.scope.generation;
  const execution = await f.store.transaction(db => f.executions.get(db, key)); assert.ok(execution);
  const epoch = (await f.pool.query('SELECT installation_id AS "installationId",instance_id AS "instanceId" FROM birbcrew_ts.recovery_control')).rows[0];
  const workspace=physical ? await physical.workspace({f,scope:f.scope,epoch,adoptionId:execution.adoptionId}) :
    { version:1 as const,jobId:key.jobId,generation,adoptionId:execution.adoptionId,identity:{...epoch,policyDigest:"e".repeat(64)},workspaceLeaseDigest:"a".repeat(64),preparedAt:new Date().toISOString() };
  const workspaceLeaseDigest=workspace.workspaceLeaseDigest;
  await f.store.transaction(db => f.executions.recordBrokerWorkspace(db, { ...f.scope, installationId: epoch.installationId,
    preparation:workspace }));
  const cycle = await f.start(); await f.store.transaction(db => f.models.complete(db, cycle.completion));
  const reserved = await f.store.transaction(db => operations.reserve(db, { ...key, generation, episodeId: f.input.episodeId, nativeCallId: "fetch-exact-source", kind: fetch.kind, input: fetch }));
  fetchOperationId = reserved.operationId;
  await assert.rejects(f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation })));
  assert.ok(reserved.prepared?.backend === "broker");
  const attemptTarget = { ...key, generation, operationId: reserved.operationId, attemptId: reserved.attemptId };
  await f.store.transaction(db => operations.claimStart(db, { ...attemptTarget, firstStart: "sql_nonce_v1" }));
  const producerStart = { ...physicalStartTarget.strip().parse(reserved), ...epoch, nonce: "c".repeat(64) };
  // Deliberately forged private metadata in the negative case: it must never
  // authorize source selection merely because its shape and ACK are valid.
  const claim = unclaimedProducer ? { kind: "claimed", receipt: physicalStartReceipt.parse({ ...producerStart, version: 1, catalogDigest: physicalStartCatalogDigest, claimedAt: new Date().toISOString() }) } : await starts.claim(producerStart);
  assert.equal(claim.kind, "claimed");
  const bootId = randomUUID(), now = new Date().toISOString(), handle = { version: 1, deadlineNs: "123456789012345", workspaceLeaseDigest: reserved.prepared.workspaceLeaseDigest,
    views: { layout: "private_quota_v1", mode: "mutation", device: "1", projectId: 1000000, hardBytes: 8388608, hardInodes: 512, rootInode: "2", workInode: "3", homeInode: "4", tmpInode: "5", outputInode: "6" },
    resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), attemptId: reserved.attemptId, nonce: claim.receipt.nonce, cgroupInode: "999", credentialUid: 2000,
    supervisor: { bootId, pid: 101, birth: "1" }, worker: { bootId, pid: 102, birth: "2" } };
  const death = { version: 1, attemptId: reserved.attemptId, bootId, cgroupInode: handle.cgroupInode, observedBy: { bootId, pid: 103, birth: "3" }, observedAt: now,
    procsEmpty: true, populated: false, observedProcesses: [handle.supervisor, handle.worker], observedProcessesGone: true };
  const commit = { format: "sha1", hex: "a".repeat(40) }, bytes = Buffer.from("old\n");
  const names = preparationOverflow ? Array.from({ length: 20000 },(_, index) => `${"a".repeat(180)}/${"b".repeat(180)}/group${Math.floor(index/5000)}/file${index.toString().padStart(5,"0")}`) : ["tracked.txt"];
  const tree = prepareCandidateTree({ format: "sha1", entries: names.map(path => ({ kind: "file", path, mode: "100644", bytes: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"), gitBlob: encodeGitBlob({ format: "sha1", bytes }).id })) });
  const sourceManifest = gitSourceTree.parse({ version: 1, commit, gitTree: tree.gitTree, treeDigest: tree.treeDigest, entries: tree.entries, bytes: bytes.length * names.length });
  const configuration = await collectGitConfiguration(sourceManifest,async function* () { throw new Error("No configuration file selected in this source fixture"); });
  const facts = brokerWorkerFacts.parse({ kind: "fetch", commit, ref: `refs/crew/fetch/${reserved.operationId}`,
    bundle: { version: 1, bundleId: reserved.operationId, commit, bytes: 256, digest: "b".repeat(64) },
    sourceTree: gitSourceTreeReceiptFor({ sourceId: gitSourceTreeRequest.shape.sourceId.parse(reserved.operationId), source: sourceManifest }),
    configuration:gitConfigurationReceiptFor({sourceId:gitSourceTreeRequest.shape.sourceId.parse(reserved.operationId),configuration}),
    jobBranch: { ref: `refs/heads/codex/crew-${key.jobId}`, tip: null } });
  const producer = brokerAttempt.parse({ ...physicalStartTarget.strip().parse(reserved), prepared: reserved.prepared,
    phase: { kind: "completed", result: brokerWorkerResult(facts), handle, start: claim.receipt, exit: { kind: "exit", code: 0 }, death: { ...death, evidenceDigest: canonicalDigest(death) },
      outputDigest: "d".repeat(64), worker: { version: 1, recipeDigest: canonicalDigest(reserved.prepared.recipe), factsDigest: canonicalDigest(facts), facts } } });
  const producerCompletion = operationEffectCompletion(reserved, { backend: "broker", attempt: producer }); assert.ok(producerCompletion && "version" in producerCompletion);
  const completedProducer = await f.store.transaction(db => operations.completeEvidence(db, producerCompletion));
  await assert.rejects(f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation })));
  await f.store.transaction(db => deliverCodingResult(db, attemptTarget));
  assert.ok(producer.phase.kind === "completed"); const producerPhase = producer.phase;
  const retiredProducer = brokerAttempt.parse({ ...producer, phase: { kind: "retired", handle: producerPhase.handle, start: producerPhase.start, death: producerPhase.death,
    resultDigest: canonicalDigest(producerPhase.result), evidenceDigest: canonicalDigest(producerPhase) } });
  const retirement = operationEffectRetirement(completedProducer, { backend: "broker", attempt: retiredProducer });
  await f.store.transaction(db => operations.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: retirement }));
  if (unclaimedProducer) {
    await assert.rejects(f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation })));
    await assert.rejects(f.store.transaction(db => prepareCheckoutSource(db, { ...key, generation, fetchOperationId })), /operation_conflict/);
    const request = publicationToolRequests.checkout_repository.parse({ kind: "checkout_repository", fetchOperationId });
    const prepared = { version: 1, backend: "runtime", kind: "checkout_repository", descriptorDigest: jobOperationDescriptor("checkout_repository").descriptorDigest,
      source: { version: 1, bindingRevision: reserved.prepared.bindingRevision, authorizationDigest: reserved.prepared.authorizationDigest, retirementDigest: canonicalDigest(retirement),
        read: { version: 1, artifact: "bundle", expectedIdentity: { ...epoch, policyDigest: "e".repeat(64) }, scope: { jobId: key.jobId, generation, adoptionId: execution.adoptionId }, completion: producerCompletion } } };
    await assert.rejects(f.pool.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
      VALUES($1,$2,$3,'unclaimed-producer-checkout','checkout_repository',$4,$5,$6,$7,$8,'{"kind":"reserved"}','runtime','workspace_write',$9,'sql_nonce_v1')`,
      [key.ownerId,key.jobId,f.input.episodeId,randomUUID(),randomUUID(),generation,codingJson.stringify(request),canonicalDigest(request),canonical(prepared)]), /checkout requires exact retired source/);
    assert.equal((await f.pool.query("SELECT physical_start_nonce FROM birbcrew_ts.job_operations WHERE operation_id=$1", [fetchOperationId])).rows[0].physical_start_nonce, null);
    assert.equal(f.requests(), 1); return;
  }
  const fetchedObservation = await f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation }));
  assert.ok(facts.kind === "fetch");
  assert.deepEqual(fetchedObservation,{ version: 1, kind: "fetched", repository: fetch.repository, transport: fetch.transport, baseRef: fetch.branch,
    bindingRevision: reserved.prepared.bindingRevision, authorizationDigest: reserved.prepared.authorizationDigest,
    remoteBase: { producer: producerCompletion.target, completionDigest: canonicalDigest(producerCompletion), retirementDigest: canonicalDigest(retirement),
      sourceTree: facts.sourceTree, configuration: facts.configuration } });
  assert.deepEqual((await f.store.transaction(db => db.query("SELECT birbcrew_ts.job_publication_observation_source($1,$2,$3) AS source",
    [key.ownerId,key.jobId,generation]))).rows[0].source,fetchedObservation);
  await assert.rejects(f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation: generation + 1 })));
  // A new Native cycle uses its own released/acquired execution generation.
  await f.store.transaction(db => f.executions.prepareRelease(db, { ...f.scope, termination: f.proof }));
  await f.store.transaction(db => f.executions.release(db, { ...f.scope, termination: f.proof, installationId: epoch.installationId,
    effects: controlledCleanup({ installationId: epoch.installationId, jobId: key.jobId, generation, adoptionId: execution.adoptionId }) }));
  const acquired = await f.store.transaction(db => f.executions.acquire(db, key)); assert.equal(acquired.kind, "acquired");
  if (acquired.kind !== "acquired") throw new Error("Missing next Native execution");
  const checkoutExecution = acquired.execution, checkoutScope = { ...key, generation: checkoutExecution.generation, workerId: checkoutExecution.workerId };
  generation = checkoutScope.generation;
  await f.store.transaction(db => f.executions.recordBrokerWorkspace(db, { ...checkoutScope, installationId: epoch.installationId,
    preparation: { version: 1, jobId: key.jobId, generation, adoptionId: checkoutExecution.adoptionId,
      identity: { ...epoch, policyDigest: "e".repeat(64) }, workspaceLeaseDigest, preparedAt: new Date().toISOString() } }));
  // Run the next actual offline Native segment from the delivered checkpoint.
  const segment = await f.store.transaction(db => f.models.reserve(db, { ...checkoutScope, episodeId: f.input.episodeId })), segmentTarget = { ...checkoutScope, segmentId: segment.segmentId };
  assert.equal((await f.store.transaction(db => f.models.claimStart(db, segmentTarget))).kind, "start");
  const next = await runCodingPiSegment({ checkpoint: parseCodingCheckpoint(codingJson.read(await f.readCheckpoint())), segmentId: segment.segmentId, signal: new AbortController().signal }, f.profile);
  await f.store.transaction(db => f.models.complete(db, { ...segmentTarget, checkpoint: next.checkpoint, text: next.text, usage: next.usage, termination: { ...f.proof, workerId: checkoutScope.workerId } }));
  assert.equal(f.requests(), 2);
  const request = publicationToolRequests.checkout_repository.parse({ kind: "checkout_repository", fetchOperationId });
  const proposal = { ...key, generation, episodeId: f.input.episodeId, nativeCallId: "checkout-exact-fetch", request };
  if (outcomeKind === "installed") await f.store.transaction(async db => {
    const source = await prepareCheckoutSource(db, { ...key, generation, fetchOperationId });
    const prepared = { version: 1, backend: "runtime", kind: "checkout_repository", descriptorDigest: jobOperationDescriptor("checkout_repository").descriptorDigest, source };
    const copy = () => structuredClone(prepared);
    const corruptions: Array<{ name: string; prepared: unknown; request?: unknown; protocol?: string; digest?: string }> = [
      { name: "missing source", prepared: { version: 1, backend: "runtime", kind: "checkout_repository", descriptorDigest: prepared.descriptorDigest } },
      { name: "unknown preparation field", prepared: { ...prepared, executable: "/untrusted" } },
      { name: "retirement", prepared: { ...prepared, source: { ...source, retirementDigest: "0".repeat(64) } } },
      { name: "binding", prepared: { ...prepared, source: { ...source, bindingRevision: source.bindingRevision + 1 } } },
      { name: "authorization", prepared: { ...prepared, source: { ...source, authorizationDigest: "0".repeat(64) } } },
      { name: "input source", prepared, request: { ...request, fetchOperationId: randomUUID() } },
      { name: "legacy protocol", prepared, protocol: "legacy_runtime" },
      { name: "public input digest", prepared, digest: "0".repeat(64) },
    ];
    const adopted = copy(); adopted.source.read.scope.adoptionId = randomUUID(); corruptions.push({ name: "adoption", prepared: adopted });
    const epochChanged = copy(); epochChanged.source.read.expectedIdentity.instanceId = randomUUID(); corruptions.push({ name: "broker epoch", prepared: epochChanged });
    const producerChanged = copy(); producerChanged.source.read.completion.target.operationId = randomUUID(); corruptions.push({ name: "producer", prepared: producerChanged });
    for (const corruption of corruptions) {
      await db.query("SAVEPOINT checkout_sql_boundary");
      const input = corruption.request ?? request;
      await assert.rejects(db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
        VALUES($1,$2,$3,$4,'checkout_repository',$5,$6,$7,$8,$9,'{"kind":"reserved"}','runtime','workspace_write',$10,$11)`,
        [key.ownerId,key.jobId,f.input.episodeId,proposal.nativeCallId,randomUUID(),randomUUID(),generation,codingJson.stringify(input),corruption.digest ?? canonicalDigest(input),canonical(corruption.prepared),corruption.protocol ?? "sql_nonce_v1"]),
        /checkout requires exact retired source/, corruption.name);
      await db.query("ROLLBACK TO SAVEPOINT checkout_sql_boundary"); await db.query("RELEASE SAVEPOINT checkout_sql_boundary");
    }
  });
  let dispatchFailure: unknown, replyLost = false;
  let dispatches = 0, retained: ReturnType<typeof runtimeCheckoutAttempt.parse> | undefined;
  const relay = new JobToolRelay({ history: currentHistoryFixture, store: f.store, runtime: { async progress() { return { kind: "unavailable" }; } }, effects: {
    async readRetire() { throw new Error("Unexpected physical read retirement in this controlled fixture"); },
    async readCandidateSource() { throw new Error("Unexpected candidate source read in checkout-only test"); },
    async readPublicationSource() { throw new Error("Unexpected publication read in this fixture"); },
    async dispatch(input) {
      try {
      const dispatch = runtimeCheckoutDispatch.parse(effectsDispatch.parse(input).input);
      dispatches++; assert.deepEqual(dispatch.prepared.source.read.completion, producerCompletion);
      if (outcomeKind === "installed") await f.auth.within(f.actor.header, async (db, actor) => {
        for (const invalidation of ["owner Pause", "broker epoch"] as const) {
          await db.query("SAVEPOINT checkout_claim_boundary");
          if (invalidation === "owner Pause") await f.jobs.admit(db, actor, key.jobId, { commandId: randomUUID(), action: { kind: "pause" } });
          else await db.query("UPDATE birbcrew_ts.recovery_control SET instance_id=$1 WHERE singleton", [randomUUID()]);
          await assert.rejects(db.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2::text)",
            [JSON.stringify({ ...physicalStartTarget.strip().parse(dispatch), ...epoch, nonce: "1".repeat(64) }), physicalStartCatalogDigest]), /checkout requires exact|physical first start/, invalidation);
          await db.query("ROLLBACK TO SAVEPOINT checkout_claim_boundary"); await db.query("RELEASE SAVEPOINT checkout_claim_boundary");
        }
      });
      const start = await starts.claim({ ...physicalStartTarget.strip().parse(dispatch), ...epoch, nonce: "1".repeat(64) }); assert.equal(start.kind, "claimed");
      assert.equal((await starts.claim({ ...physicalStartTarget.strip().parse(dispatch), ...epoch, nonce: "2".repeat(64) })).kind, "spent");
      const importedRequest = runtimeCheckoutImport(dispatch), imported = { ...importedRequest, treeDigest: importedRequest.source.treeDigest, entries: importedRequest.source.entries, bytes: importedRequest.source.bytes };
      const stage = { version: 1, jobId: key.jobId, operationId: dispatch.operationId, attemptId: dispatch.attemptId, leaseDigest: "3".repeat(64), device: String(workspaceMetadata.dev),
        root: { inode: "2", birthtimeNs: "10" }, workspace: { inode: "3", birthtimeNs: "11" }, staged: { inode: String(workspaceMetadata.ino), birthtimeNs: String(workspaceMetadata.birthtimeNs) } };
      const outcome = outcomeKind === "installed" ? { kind: "installed", installation: { version: 1, installationId: epoch.installationId, runtimePolicyDigest: "4".repeat(64),
        workspaceIdentity: stage.staged, plan: { version: 1, target: physicalStartTarget.strip().parse(dispatch), adoptionId: checkoutExecution.adoptionId,
          bindingRevision: dispatch.prepared.source.bindingRevision, imported, stage } } } : outcomeKind === "workspace_not_empty" ? { kind: "workspace_not_empty", imported, stage } : { kind: "import_refused", stage };
      retained = runtimeCheckoutAttempt.parse({ ...dispatch, version: 3, toolKind: "checkout_repository", nonce: start.receipt.nonce, containerName: `crew-attempt-${dispatch.attemptId}`,
        phase: { kind: "completed", start: start.receipt, outcome, exit: { containerId: "5".repeat(64), finishedAt: now, exitCode: outcomeKind === "import_refused" ? 1 : 0, noDescendants: true, evidenceDigest: "6".repeat(64) },
          result: { text: JSON.stringify({ kind: "checkout_repository", outcome: outcomeKind }), isError: outcomeKind !== "installed" } } });
      const current = await f.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: dispatch.operationId }));
      const completed = operationEffectCompletion(current, { backend: "runtime", attempt: retained }); assert.ok(completed && "evidence" in completed);
      const partial = { ...completed, evidence: { backend: "runtime", exit: retained.phase.kind === "completed" ? retained.phase.exit : null } };
      await assert.rejects(f.store.transaction(db => operations.completeEvidence(db, partial)), /operation_conflict/);
      await f.store.transaction(async db => {
        const wrongStart = structuredClone(completed);
        assert.ok(wrongStart.evidence.backend === "runtime" && "kind" in wrongStart.evidence);
        wrongStart.evidence.start.nonce = "f".repeat(64);
        for (const bad of [partial, wrongStart]) {
          await db.query("SAVEPOINT checkout_completion_boundary");
          await assert.rejects(db.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1", [dispatch.operationId, codingJson.stringify(bad)]), /checkout result requires exact/);
          await db.query("ROLLBACK TO SAVEPOINT checkout_completion_boundary"); await db.query("RELEASE SAVEPOINT checkout_completion_boundary");
        }
      });
      if (recovery) { replyLost = true; throw new Error("Controlled lost checkout reply"); }
      return { backend: "runtime", attempt: retained };
      } catch (error) { if (!replyLost) dispatchFailure = error; throw error; }
    },
    async status() { assert.ok(retained); return { backend: "runtime", attempt: retained }; },
    async acknowledge() {
      assert.ok(retained?.phase.kind === "completed"); const { result, ...phase } = retained.phase;
      return { backend: "runtime", attempt: runtimeCheckoutAttempt.parse({ ...retained, phase: { ...phase, kind: "retired", resultDigest: canonicalDigest(result) } }) };
    } } });
  let checkout = await relay.advance(proposal); if (dispatchFailure) throw dispatchFailure;
  if (recovery) {
    assert.equal(checkout.state.kind, "uncertain"); assert.ok(retained);
    await f.store.transaction(db => f.jobs.transition(db, key.ownerId, key.jobId, { desired: "running", work: "blocked", execution: { kind: "recovery_required", operationId: operationIdSchema.parse(checkout.operationId) } }));
    const completion = operationEffectCompletion(checkout, { backend: "runtime", attempt: retained }); assert.ok(completion && "evidence" in completion);
    await f.store.transaction(db => new JobRecoveryResults().record(db, { ...key, observation: completion }));
    const resolutions = new JobRecovery(), card = await f.store.transaction(db => resolutions.open(db, key)); assert.ok(card);
    assert.ok(card.dispositions.includes("adopt_verified_result")); assert.ok(!card.dispositions.includes("authorize_linked_operation"));
    const commandId = randomUUID();
    await f.auth.within(f.actor.header, (db, actor) => f.jobs.admit(db, actor, key.jobId, { commandId, action: { kind: "resolveRecovery", cardId: card.cardId, version: card.version,
      operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision, acknowledgePossibleDuplication: false, disposition: "adopt_verified_result" } }));
    assert.equal((await f.store.transaction(db => resolutions.resolve(db, { ...key, commandId }))).outcome.kind, "applied");
    checkout = await f.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: checkout.operationId }));
  }
  assert.equal(checkout.state.kind, "completed");
  assert.equal(dispatches, 1); assert.ok(checkout.prepared?.kind === "checkout_repository");
  assert.deepEqual(await relay.advance(proposal), checkout); assert.equal(dispatches, 1);
  assert.ok("evidence" in checkout.state && checkout.state.evidence.backend === "runtime" && "kind" in checkout.state.evidence && checkout.state.evidence.kind === "checkout_repository");
  assert.equal(checkout.state.evidence.outcome.kind, outcomeKind);
  if (!recovery) await f.store.transaction(db => deliverCodingResult(db, { ...key, generation, operationId: checkout.operationId, attemptId: checkout.attemptId }));
  assert.ok(retained?.phase.kind === "completed"); const { result: retainedResult, ...retainedPhase } = retained.phase;
  const retired = runtimeCheckoutAttempt.parse({ ...retained, phase: { ...retainedPhase, kind: "retired", resultDigest: canonicalDigest(retainedResult) } });
  const acknowledgment = operationEffectRetirement(checkout, { backend: "runtime", attempt: retired });
  await assert.rejects(f.store.transaction(db => prepareCandidateSource(db, { ...key, generation })), /operation_conflict/,
    "Even a delivered checkout cannot authorize capture before physical retirement is recorded");
  await f.store.transaction(async db => {
    const wrong = structuredClone(acknowledgment); assert.ok(wrong.retired.backend === "runtime" && wrong.retired.receipt.toolKind === "checkout_repository");
    wrong.retired.receipt.nonce = "f".repeat(64);
    for (const [column, value, expected] of [["effect_result_receipt", wrong, /checkout retirement requires/], ["runtime_result_receipt", retired, /checkout requires full effect retirement/]] as const) {
      await db.query("SAVEPOINT checkout_retirement_boundary");
      await assert.rejects(db.query(`UPDATE birbcrew_ts.job_operations SET ${column}=$2 WHERE operation_id=$1`, [checkout.operationId, codingJson.stringify(value)]), expected);
      await db.query("ROLLBACK TO SAVEPOINT checkout_retirement_boundary"); await db.query("RELEASE SAVEPOINT checkout_retirement_boundary");
    }
  });
  await relay.releaseResult({ ...key, generation, operationId: checkout.operationId });
  await relay.releaseResult({ ...key, generation, operationId: checkout.operationId });
  const row = (await f.pool.query("SELECT effect_result_receipt,physical_start_protocol,runtime_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [checkout.operationId])).rows[0];
  assert.equal(row.physical_start_protocol, "sql_nonce_v1"); assert.equal(row.runtime_result_receipt, null);
  assert.equal(row.effect_result_receipt.retired.receipt.phase.outcome.kind, outcomeKind);
  if (outcomeKind === "installed") {
    const selection = await f.store.transaction(db => prepareCandidateSource(db, { ...key, generation }));
    const target = { ...key, generation, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(), newPaths: ["new.txt"] };
    const { ownerId: _, ...captureTarget } = target;
    const capture = candidateCaptureFromSource({ selection, source: sourceManifest, target: captureTarget });
    assert.deepEqual(capture.tracked, sourceManifest.entries.map(entry => entry.path)); assert.deepEqual(capture.newPaths, ["new.txt"]);
    assert.equal(capture.parentTreeDigest, sourceManifest.treeDigest); assert.deepEqual(capture.parentGitTree, sourceManifest.gitTree);
    const empty = prepareCandidateTree({ format: "sha1", entries: [] });
    const substituted = gitSourceTree.parse({ ...sourceManifest, entries: empty.entries, gitTree: empty.gitTree, treeDigest: empty.treeDigest, bytes: 0 });
    assert.throws(() => candidateCaptureFromSource({ selection, source: substituted, target: captureTarget }));
    assert.throws(() => candidateCaptureFromSource({ selection, source: sourceManifest, target: { ...captureTarget, generation: generation + 1 } }));
    await f.auth.within(f.actor.header, async (db, actor) => {
      for (const invalidation of ["owner Pause", "broker epoch"] as const) {
        await db.query("SAVEPOINT capture_source_authority");
        if (invalidation === "owner Pause") await f.jobs.admit(db, actor, key.jobId, { commandId: randomUUID(), action: { kind: "pause" } });
        else await db.query("UPDATE birbcrew_ts.recovery_control SET instance_id=$1 WHERE singleton", [randomUUID()]);
        await assert.rejects(prepareCandidateSource(db, { ...key, generation }), /operation_conflict/, invalidation);
        await db.query("ROLLBACK TO SAVEPOINT capture_source_authority"); await db.query("RELEASE SAVEPOINT capture_source_authority");
      }
    });
    const beforeAdoption = await f.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: checkout.operationId }));
    const termination = { ...f.proof, workerId: checkoutScope.workerId };
    await f.store.transaction(db => f.executions.prepareRelease(db, { ...checkoutScope, termination }));
    await f.store.transaction(db => f.executions.release(db, { ...checkoutScope, termination, installationId: epoch.installationId,
      effects: controlledCleanup({ installationId: epoch.installationId, jobId: key.jobId, generation, adoptionId: checkoutExecution.adoptionId }) }));
    const next = await f.store.transaction(db => f.executions.acquire(db, key)); assert.equal(next.kind, "acquired");
    if (next.kind !== "acquired") throw new Error("Missing capture generation");
    const nextScope = { ...key, generation: next.execution.generation, workerId: next.execution.workerId };
    await f.store.transaction(db => f.executions.recordBrokerWorkspace(db, { ...nextScope, installationId: epoch.installationId,
      preparation: { version: 1, jobId: key.jobId, generation: nextScope.generation, adoptionId: next.execution.adoptionId,
        identity: { ...epoch, policyDigest: "e".repeat(64) }, workspaceLeaseDigest, preparedAt: now } }));
    const historical = await f.store.transaction(db => prepareCandidateSource(db, { ...key, generation: nextScope.generation }));
    assert.deepEqual(historical.installation, selection.installation);
    assert.equal(historical.source.read.scope.generation, nextScope.generation);
    assert.equal(historical.source.read.scope.adoptionId, next.execution.adoptionId);
    await assert.rejects(f.store.transaction(db => operations.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: acknowledgment })), /stale_generation/);
    assert.deepEqual(await f.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: checkout.operationId })), beforeAdoption);
    if (!recovery) {
      freezeRequested = true;
      const candidate = await qualifyNativeFreeze({ f, scope: nextScope, source: historical, manifest: sourceManifest, root: captureRoot, epoch, preparationOverflow });
      if (candidate) {
        qualificationCandidateId = candidate.candidateId;
        const termination = { ...f.proof, workerId: nextScope.workerId };
        await f.store.transaction(db => f.executions.prepareRelease(db, { ...nextScope, termination }));
        await f.store.transaction(db => f.executions.release(db, { ...nextScope, termination, installationId: epoch.installationId,
          effects: controlledCleanup({ installationId: epoch.installationId, jobId: key.jobId, generation: nextScope.generation, adoptionId: next.execution.adoptionId }) }));
        const acquired = await f.store.transaction(db => f.executions.acquire(db, key)); assert.equal(acquired.kind, "acquired");
        if (acquired.kind !== "acquired") throw new Error("Missing qualification generation");
        const scope = { ...key, generation: acquired.execution.generation, workerId: acquired.execution.workerId };
        await f.store.transaction(db => f.executions.recordBrokerWorkspace(db, { ...scope, installationId: epoch.installationId,
          preparation: { version: 1, jobId: key.jobId, generation: scope.generation, adoptionId: acquired.execution.adoptionId,
            identity: { ...epoch, policyDigest: "e".repeat(64) }, workspaceLeaseDigest, preparedAt: now } }));
        const checked = await qualifyNativeNotRun({ f, scope, reportPath: join(captureRoot, "native-not-run-report.json") });
        const retainedManifest = candidateManifest.parse(JSON.parse(await readFile(join(captureRoot,"candidates",candidate.candidateId+".json"),"utf8")));
        let commitScope = scope, committedManifest = sourceManifest, publishedManifest = sourceManifest;
        for (const message of ["First qualified candidate e\u0301 🪶", "Second exact candidate with a proven broker parent"]) {
          commitArguments = { candidateId: checked.source.read.candidate.candidateId, reportIds: checked.reports.map(report => report.reportId), message };
          const committed = await qualifyNativeCommit({ f, scope: commitScope, epoch, candidateId: commitArguments.candidateId, reportIds: commitArguments.reportIds, manifest: retainedManifest,readConfiguration });
          commitScope = committed.scope; committedManifest = committed.source;
          const selected = await f.store.transaction(db => prepareCandidateSource(db,{...key,generation:commitScope.generation}));
          assert.ok(selected.version === 2);
          const publication = await f.store.transaction(db => preparePublicationSource(db,{...key,generation:commitScope.generation,commitId:selected.basis.parent.producer.operationId}));
          assert.equal(publication.selection.baseline.kind,publishedManifest === sourceManifest ? "fetch" : "push"); assert.equal(publication.selection.commit.producer.operationId,selected.basis.parent.producer.operationId);
          assert.equal(publication.selection.commit.facts.configuration.kind,"complete");
          await assert.rejects(f.store.transaction(db => preparePublicationSource(db,{...key,generation:commitScope.generation,commitId:randomUUID()})),/operation_conflict/);
          pushCommitId = selected.basis.parent.producer.operationId;
          const pushed = await qualifyNativePush({f,scope:commitScope,epoch,baseManifest:publishedManifest,targetManifest:committedManifest,readConfiguration,approval:publishedManifest === sourceManifest ? workflow : "none",test:t,prewriteRefusal:prewriteRefusal && publishedManifest === sourceManifest,independentRead,physical});
          if (!pushed.published) return;
          commitScope = pushed.scope; publishedManifest = committedManifest; pushCommitId = null;
        }
        const last = await f.store.transaction(db => f.executions.get(db,key)); assert.ok(last);
        const ended = { ...f.proof, workerId: commitScope.workerId };
        await f.store.transaction(db => f.executions.prepareRelease(db,{ ...commitScope, termination: ended }));
        await f.store.transaction(db => f.executions.release(db,{ ...commitScope, termination: ended, installationId: epoch.installationId,
          effects: controlledCleanup({ installationId: epoch.installationId, jobId: key.jobId, generation: commitScope.generation, adoptionId: last.adoptionId }) }));
        const again = await f.store.transaction(db => f.executions.acquire(db,key)); assert.ok(again.kind === "acquired");
        const refreezeScope = { ...key, generation: again.execution.generation, workerId: again.execution.workerId };
        await f.store.transaction(db => f.executions.recordBrokerWorkspace(db,{ ...refreezeScope, installationId: epoch.installationId,
          preparation: { version: 1, jobId: key.jobId, generation: refreezeScope.generation, adoptionId: again.execution.adoptionId,
            identity: { ...epoch, policyDigest: "e".repeat(64) }, workspaceLeaseDigest, preparedAt: now } }));
        const tracked = await f.store.transaction(db => prepareCandidateSource(db,{ ...key, generation: refreezeScope.generation }));
        assert.ok(tracked.version === 2); assert.deepEqual(tracked.basis.parent.commit,committedManifest.commit);
        const captureTarget = { jobId: key.jobId, generation: refreezeScope.generation, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID(), newPaths: [] };
        const capture = candidateCaptureFromSource({ selection: tracked, source: committedManifest, target: captureTarget });
        assert.deepEqual(capture.tracked,[...selectedNewPaths,"tracked.txt"]);
        assert.throws(() => candidateCaptureFromSource({ selection: tracked, source: sourceManifest, target: captureTarget }));
        refreeze = true;
        const frozenAgain = await qualifyNativeFreeze({ f, scope: refreezeScope, source: tracked, manifest: committedManifest, root: captureRoot, epoch, preparationOverflow: false });
        assert.ok(frozenAgain); assert.equal(frozenAgain.treeDigest,candidate.treeDigest); assert.equal(frozenAgain.entries,selectedNewPaths.length+1);
        if (workflow === "none" && !prewriteRefusal && !independentRead) {
          const metadata = await qualifyNativeMetadata({ f, scope: refreezeScope, epoch, test: t, recoverLostWrites: metadataRecovery,physical,watchProbe,pullNumber:options.pullNumber,body:options.metadataBody,minimalWatch:options.minimalWatch,
            repair:{root:captureRoot,workspaceLeaseDigest,manifest:committedManifest,propose(calls){repairProposal=calls;plainResponseRequested=false;interactionResponse=null;}},
            proposePlainResponse(text){repairProposal=null;plainResponseText=text??null;plainResponseRequested=true;interactionResponse=null;plainResponses++;},
            proposeInteractionResponse(response){repairProposal=null;interactionResponse=response;plainResponses++;},
            propose(request,nativeCallId) { plainResponseRequested=false;interactionResponse=null;metadataCall = { request, nativeCallId }; } });
          metadataProposals = metadata.proposals;
          if(metadata.kind==="physical_recovered")return;
        }
      }
    }
  } else await assert.rejects(f.store.transaction(db => prepareCandidateSource(db, { ...key, generation })), /operation_conflict/);
  assert.equal(f.requests(), (qualificationCandidateId ? workflow === "approve" || prewriteRefusal ? 10 : 9 : freezeRequested ? 3 : 2) + metadataProposals + plainResponses+repairResponses); assert.equal(dispatches, 1);
}
