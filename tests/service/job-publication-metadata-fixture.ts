import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { publicationToolRequests } from "@birbcrew/client/contract";
import type { modelFixture } from "./job-model-fixtures.ts";
import { ownedGitHubFixture } from "./job-github-fixture.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";
import { exercisePublicationRenewalMaterial } from "./job-publication-renewal-fixture.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobOperations, type JobOperation } from "../../src/service/job-operations.ts";
import type { JobExecution } from "../../src/service/job-executions.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { operationEffectCompletion } from "../../src/service/job-operation-effects.ts";
import { brokerRegistryGrowthBytes, brokerHistoryMaintenanceReserve } from "../../src/service/job-broker-history-contract.ts";
import { publicationBounds } from "../../src/service/job-publication-bounds.ts";
import { brokerAttempt, brokerIntent, brokerRecipeViewMode } from "../../src/service/job-broker-contract.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import { deliverCodingResult } from "../../src/service/job-coding-results.ts";
import { preparePublicationObservationSource } from "../../src/service/job-publication-observation-source.ts";
import { preparePublicationObservationContext, preparePublicationWriteObservation } from "../../src/service/job-publication-observation.ts";
import { githubPull, githubConversationComment } from "../../src/service/job-github-contract.ts";
import { metadataReconciledCompletion, metadataReconciledRetirement, pushReadTarget } from "../../src/service/job-publication-readback-contract.ts";
import { exerciseMetadataReadbackJournal, recoverCommittedMetadata } from "./job-metadata-readback-sql-fixture.ts";
import type { WatchResolutionPublication } from "../../src/service/job-watch-resolution-contract.ts";
import type { gitSourceTree } from "../../src/service/job-git-source-tree.ts";
import type { parseCodingProposal } from "../../src/service/job-tool-catalog.ts";

type Fixture = Awaited<ReturnType<typeof modelFixture>>;
export type NativeRepairCall={id:string;request:ReturnType<typeof parseCodingProposal>};
export type NativeRepairProposal=readonly[NativeRepairCall,...NativeRepairCall[]];
export type NativeRepairSeed={root:string;workspaceLeaseDigest:string;manifest:z.infer<typeof gitSourceTree>;propose(calls:NativeRepairProposal):void};
export type WatchInteractionResponse={kind:"question";question:string}|{kind:"approval";request:z.infer<typeof publicationToolRequests.read_github_issue>}|
  {kind:"resolution";publication:WatchResolutionPublication};
export type MetadataWatchProbe = (input: { f: Fixture; watch: Awaited<ReturnType<JobWatch["get"]>>; scope:Fixture["scope"];
  repair:NativeRepairSeed;
  selectPlainResponse(text?:string):void;
  selectInteractionResponse(response:WatchInteractionResponse):void;
  runWatched(request:MetadataRequest,execution:JobExecution):Promise<JobOperation>;
  continueWatched(operation:JobOperation):Promise<JobOperation> }) => Promise<void>;
export type MetadataRequest = z.infer<typeof publicationToolRequests.read_publication_state> | z.infer<typeof publicationToolRequests.create_draft_pr> | z.infer<typeof publicationToolRequests.reply_to_pr>;

/** Actual Native proposals, SQL start/completion/delivery/full ACK, and real gh
 * against owned TLS. Physical handles/death remain controlled SQL fixtures;
 * this is not qualification of an actual Native broker process scope. */
export async function qualifyNativeMetadata(input: { f: Fixture; scope: Fixture["scope"]; epoch: { installationId: string; instanceId: string };
  test: TestContext; repair:NativeRepairSeed; recoverLostWrites?: boolean;physical?:import("./job-publication-push-fixture.ts").PhysicalPublicationFixture; watchProbe?: MetadataWatchProbe;pullNumber?:number;body?:string;minimalWatch?:boolean;proposePlainResponse(text?:string):void;proposeInteractionResponse(response:WatchInteractionResponse):void; propose(request: MetadataRequest, nativeCallId: string): void }) {
  const { f, epoch } = input, key = { ownerId: input.scope.ownerId, jobId: input.scope.jobId }, starts = new JobPhysicalStarts(f.pool);
  const pullNumber=z.int().positive().max(10000).parse(input.pullNumber??17);
  let scope = input.scope, ordinal = 0, dispatches = 0, failRead = false;
  const workspace=await f.store.transaction(db=>f.executions.brokerWorkspace(db,scope));assert.ok(workspace);
  const workspaceLeaseDigest=workspace.workspaceLeaseDigest;
  const source = await f.store.transaction(db => preparePublicationObservationSource(db,{ ...key, generation: scope.generation }));
  assert.ok(source.kind === "qualified");
  const principal = { id: 123, login: "fixture-principal" }, repository = { id: 99, full_name: "Acme/Widget" }, timestamp = "2026-12-03T00:00:00Z",
    head = `codex/crew-${key.jobId}`, target = source.selection.commit.facts.commit, base = source.selection.baseRef,
    baseCommit = source.selection.remoteBase.sourceTree.commit;
  let pull: z.infer<typeof githubPull> | null = null;
  const comments: z.infer<typeof githubConversationComment>[] = [];
  const remote = await ownedGitHubFixture(input.test,request => {
    if (failRead) return { status: 503, body: { message: "Owned unavailable read" } };
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === "/repos/acme/widget") return { status: 200, body: { ...repository, html_url: "https://github.com/Acme/Widget", default_branch: "other-default" } };
    if (request.path.includes("/git/ref/heads/")) {
      const selectedHead = request.path.endsWith(head);
      return { status: 200, body: { ref: `refs/heads/${selectedHead ? head : base}`, object: { type: "commit", sha: selectedHead ? target.hex : baseCommit.hex } } };
    }
    if (request.path === "/repos/acme/widget/pulls" && request.method === "POST") {
      assert.equal(pull,null); const body = z.object({ title: z.string(), body: z.string(), draft: z.literal(true) }).parse(request.body);
      pull = githubPull.parse({ ...body, id: 4304+pullNumber, number: pullNumber, node_id: pullNumber===17?"PR_native_sql":`PR_native_sql_${pullNumber}`, state: "open", user: principal,
        head: { ref: head, sha: target.hex, repo: repository }, base: { ref: base, sha: baseCommit.hex, repo: repository },
        html_url: `https://github.com/Acme/Widget/pull/${pullNumber}`, created_at: timestamp, updated_at: timestamp, merged_at: null });
      return { status: 201, body: pull };
    }
    if (request.path === `/repos/acme/widget/pulls/${pullNumber}`) { assert.ok(pull); return { status: 200, body: pull }; }
    if (request.path === `/repos/acme/widget/issues/${pullNumber}/comments` && request.method === "POST") {
      const body = z.object({ body: z.string() }).parse(request.body), id = 701 + comments.length;
      const comment = githubConversationComment.parse({ id, node_id: "IC_native_sql", ...body, user: principal,
        issue_url: `https://api.github.com/repos/acme/widget/issues/${pullNumber}`, html_url: `https://github.com/Acme/Widget/pull/${pullNumber}#issuecomment-${id}`,
        created_at: timestamp, updated_at: timestamp }); comments.push(comment); return { status: 201, body: comment };
    }
    if (request.path.startsWith(`/repos/acme/widget/issues/${pullNumber}/comments?`) && request.method === "GET") return {status:200,body:comments};
    assert.ok(request.path.startsWith("/repos/acme/widget/pulls?")); assert.equal(request.method,"GET");
    return { status: 200, body: pull === null ? [] : [pull] };
  });
  let retained: z.infer<typeof brokerAttempt> | undefined, previewFailure: unknown;
  let failReadRetirement = input.recoverLostWrites ?? false, readRetirements = 0;
  const unexpected = async () => { throw new Error("Metadata preparation must not read a source through a physical backend"); };
  const relay = new JobToolRelay({ history: currentHistoryFixture, store: f.store, runtime: { async progress() { return { kind: "unavailable" }; } }, effects: {
    readCandidateSource: unexpected, readPublicationSource: unexpected,
    async readRetire(value) {
      assert.ok(input.recoverLostWrites);
      assert.equal((await starts.inspectPushReadRetirement(value)).kind, "acknowledged");
      readRetirements++;
      if (failReadRetirement) { failReadRetirement = false; throw new Error("Reader removal reply lost after primary SQL acknowledgment"); }
      return { kind: "removed", target: pushReadTarget.parse(value), certificateDigest: "f".repeat(64) };
    },
    async dispatch(value) {
      dispatches++; const { input: intent } = z.strictObject({ backend: z.literal("broker"), input: brokerIntent }).parse(value);
      assert.equal(intent.prepared.version,4);
      const prepared = intent.prepared;
      if (prepared.version === 4 && prepared.kind !== "read_publication_state") {
        try { await f.store.transaction(db => exercisePublicationRenewalMaterial(db,prepared)); }
        catch (error) { previewFailure=error; throw error; }
      }
      const recipe = intent.prepared.recipe, target = physicalStartTarget.strip().parse(intent);
      if(input.physical?.operation===intent.prepared.kind) {
        retained=await input.physical.dispatch({f,scope,intent});
        throw new Error("Owned physical metadata producer reply lost after scope death");
      }
      const start=await starts.claim({...target,...epoch,nonce:randomBytes(32).toString("hex")});assert.ok(start.kind==="claimed");
      let facts: z.infer<typeof brokerWorkerFacts>;
      switch (recipe.kind) {
        case "read_publication": {
          try { facts = brokerWorkerFacts.parse({ kind: recipe.kind, observationId: recipe.observationId, publication: recipe.publication, observation: await remote.api.readPublication(recipe.plan) }); }
          catch { facts = brokerWorkerFacts.parse({ kind: "read_failed", recipe: recipe.kind, code: "broker_read_failed" }); }
          break;
        }
        case "publication_draft": {
          const result = await remote.api.publishDraft(recipe.plan); facts = brokerWorkerFacts.parse(result.kind === "sent" ?
            { kind: recipe.kind, pull: result.pull } : { kind: "publication_refused", recipe: recipe.kind, observation: result.observation }); break;
        }
        case "publication_reply": {
          const result = await remote.api.publishReply(recipe.plan); facts = brokerWorkerFacts.parse(result.kind === "sent" ?
            { kind: recipe.kind, comment: result.comment } : { kind: "publication_refused", recipe: recipe.kind, observation: result.observation }); break;
        }
        default: throw new Error("Unexpected non-metadata recipe");
      }
      const bootId = randomUUID(), actor = { bootId, pid: 301, birth: "1" }, handle = { version: 1, deadlineNs: "123456789012345",
        workspaceLeaseDigest: intent.prepared.workspaceLeaseDigest, views: { layout: "private_quota_v1", mode: brokerRecipeViewMode(recipe), device: "1", projectId: 1000000,
          hardBytes: 8388608, hardInodes: 512, rootInode: "2", workInode: "3", homeInode: "4", tmpInode: "5", outputInode: "6" },
        resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), attemptId: target.attemptId, nonce: start.receipt.nonce, cgroupInode: "999", credentialUid: 2000,
        supervisor: actor, worker: { ...actor, pid: 302, birth: "2" } };
      const death = { version: 1, attemptId: target.attemptId, bootId, cgroupInode: handle.cgroupInode, observedBy: { ...actor, pid: 303, birth: "3" },
        observedAt: new Date().toISOString(), procsEmpty: true, populated: false, observedProcesses: [handle.supervisor,handle.worker], observedProcessesGone: true };
      retained = brokerAttempt.parse({ ...intent, phase: { kind: "completed", handle, start: start.receipt, result: brokerWorkerResult(facts), exit: { kind: "exit", code: 0 },
        death: { ...death, evidenceDigest: canonicalDigest(death) }, outputDigest: "f".repeat(64),
        worker: { version: 1, recipeDigest: canonicalDigest(recipe), factsDigest: canonicalDigest(facts), facts } } });
      if (dispatches === 1) {
        assert.ok(retained.phase.kind === "completed"); const phase = retained.phase;
        const actors = [handle.supervisor,handle.worker,...Array.from({ length: 126 },(_,index) => ({ bootId, pid: 4194304-index, birth: "9".repeat(20) }))];
        const maximumDeath = { ...death, observedProcesses: actors }, maximum = brokerAttempt.parse({ ...retained,
          phase: { ...phase, death: { ...maximumDeath, evidenceDigest: canonicalDigest(maximumDeath) } } });
        const oversizedDeath = { ...maximumDeath, observedProcesses: [...actors,{ bootId, pid: 4194000, birth: "9".repeat(20) }] };
        assert.equal(brokerAttempt.safeParse({ ...maximum, phase: { ...phase, death: { ...oversizedDeath, evidenceDigest: canonicalDigest(oversizedDeath) } } }).success,false);
        const saved = await f.store.transaction(db => new JobOperations().get(db,{ ownerId: key.ownerId, operationId: intent.operationId })),
          completion = operationEffectCompletion(saved,{ backend: "broker", attempt: maximum });
        assert.ok(completion && "version" in completion);
        assert.equal((await f.pool.query("SELECT birbcrew_ts.job_metadata_result_matches(operation,$2) AS matches FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",
          [intent.operationId,completion])).rows[0].matches,true);
        const uncertain = brokerAttempt.parse({ ...maximum, phase: { kind: "uncertain", launch: { kind: "spent", handle, start: start.receipt },
          reason: "result_unproven", death: { ...maximumDeath, evidenceDigest: canonicalDigest(maximumDeath) } } });
        const registry = { attempts: [uncertain], jobs: [], revision: 0, retiring: [] };
        assert.equal(brokerRegistryGrowthBytes(registry)-brokerHistoryMaintenanceReserve(registry),publicationBounds.futureReconciliationBytes);
      }
      if (input.recoverLostWrites && (recipe.kind === "publication_draft" || recipe.kind === "publication_reply")) {
        assert.ok(retained.phase.kind === "completed");
        retained = brokerAttempt.parse({ ...retained, phase: { kind: "uncertain", launch: { kind: "spent", handle, start: start.receipt },
          reason: "result_unproven", death: retained.phase.death, closeObservation: { kind: "signal", signal: 9 } } });
      } else if((recipe.kind==="publication_draft" || recipe.kind==="publication_reply") &&
        (await f.store.transaction(db=>f.executions.get(db,key)))?.origin.kind!=="watch_repair")try {
        await f.store.transaction(db=>exerciseMetadataReadbackJournal(db,{f,scope,retained:brokerAttempt.parse(retained),github:remote.api}));
      } catch(error) {previewFailure=error;throw error;}
      return { backend: "broker", attempt: retained };
    },
    async status() { assert.ok(retained); return { backend: "broker", attempt: retained }; },
    async acknowledge(value) {
      assert.ok(retained);
      const semantic = z.object({ input: z.object({ completion: metadataReconciledCompletion }) }).safeParse(value);
      if (semantic.success) {
        const completion = semantic.data.input.completion;
        if (retained.phase.kind === "uncertain") {
          assert.ok(retained.phase.launch.kind === "spent" && retained.phase.death);
          const reconciliation = metadataReconciledRetirement.parse({ version: 4, target: completion.target,
            resultDigest: canonicalDigest(completion.result), completionDigest: canonicalDigest(completion),
            retired: { backend: "broker", receipt: { kind: "publication_readback", completion } } });
          retained = brokerAttempt.parse({ ...retained, phase: { kind: "retired", handle: retained.phase.launch.handle,
            start: retained.phase.launch.start, death: retained.phase.death, resultDigest: reconciliation.resultDigest,
            evidenceDigest: reconciliation.completionDigest, reconciliation } });
        }
        assert.ok(retained.phase.kind === "retired" && retained.phase.reconciliation);
        assert.deepEqual(retained.phase.reconciliation.retired.receipt.completion, completion);
        return { backend: "broker", attempt: retained };
      }
      const { resultDigest } = z.object({ input: z.object({ resultDigest: z.string() }) }).parse(value).input;
      if (retained.phase.kind === "completed") retained = brokerAttempt.parse({ ...retained, phase: { kind: "retired", handle: retained.phase.handle, start: retained.phase.start,
        resultDigest, evidenceDigest: canonicalDigest(retained.phase), death: retained.phase.death } });
      assert.ok(retained.phase.kind === "retired"); assert.equal(retained.phase.resultDigest,resultDigest);
      return { backend: "broker", attempt: retained };
    },
  } });
  async function run(request: MetadataRequest,watched?:JobExecution) {
    const old = await f.store.transaction(db => f.executions.get(db,key)); assert.ok(old);
    const termination = { ...f.proof, workerId: scope.workerId };
    if (!watched && old.state.kind !== "released") {
    await f.store.transaction(db => f.executions.prepareRelease(db,{ ...scope, termination }));
    await f.store.transaction(db => f.executions.release(db,{ ...scope, termination, installationId: epoch.installationId,
      effects: controlledCleanup({ installationId: epoch.installationId, jobId: key.jobId, generation: scope.generation, adoptionId: old.adoptionId }) }));
    }
    const acquired = watched ? {kind:"acquired",execution:old} : await f.store.transaction(db => f.executions.acquire(db,key)); assert.ok(acquired.kind === "acquired");
    if(watched){assert.equal(old.workerId,watched.workerId);assert.equal(old.generation,watched.generation);assert.equal(old.origin.kind,"watch_repair");assert.equal(old.state.kind,"active");}
    scope = { ...key, generation: acquired.execution.generation, workerId: acquired.execution.workerId };
    await f.store.transaction(db => f.executions.recordBrokerWorkspace(db,{ ...scope, installationId: epoch.installationId, preparation: {
      version: 1, jobId: key.jobId, generation: scope.generation, adoptionId: acquired.execution.adoptionId, identity: { ...epoch, policyDigest: "e".repeat(64) },
      workspaceLeaseDigest, preparedAt: new Date().toISOString() } }));
    const episodeId=watched?(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode:f.input.episodeId;
    const nativeCallId = "publication-metadata-"+(++ordinal); input.propose(request,nativeCallId);
    const segment = await f.store.transaction(db => f.models.reserve(db,{ ...scope, episodeId })), segmentTarget = { ...scope, segmentId: segment.segmentId };
    assert.equal((await f.store.transaction(db => f.models.claimStart(db,segmentTarget))).kind,"start");
    const {rows:[episode]}=await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE episode_id=$1",[episodeId]);
    const next = await runCodingPiSegment({ checkpoint: parseCodingCheckpoint(codingJson.read(episode.checkpoint)), segmentId: segment.segmentId, signal: AbortSignal.timeout(10000),
      ...(watched?{onCodingInput:async budget=>{
        const {rows:[cycle]}=await f.pool.query(`SELECT c.reserved_tokens AS used,c.max_tokens AS maximum FROM birbcrew_ts.job_executions e
          JOIN birbcrew_ts.job_watch_cycles c ON c.cycle_id=e.watch_cycle_id WHERE e.job_id=$1 AND e.generation=$2`,[scope.jobId,scope.generation]);
        console.error(JSON.stringify({event:"controlled_watch_model_budget",stage:budget.stage,inputBytes:budget.inputBytes,framingTokens:budget.framingTokens,responseTokens:budget.responseTokens,...cycle}));
        await f.store.transaction(db=>new JobWatch().requireModelInput(db,{...scope,segmentId:segment.segmentId,budget}));
      }}:{}) },f.profile);
    await f.store.transaction(db => f.models.complete(db,{ ...segmentTarget, checkpoint: next.checkpoint, text: next.text, usage: next.usage, termination: { ...f.proof, workerId: scope.workerId } }));
    assert.ok(next.kind === "proposed"); assert.equal(next.proposals.length,1); assert.deepEqual(next.proposals[0].request,request);
    const call = { ...key, generation: scope.generation, episodeId, nativeCallId, request };
    let operation = await relay.advance(call);
    if (operation.prepared?.version === 4 && (operation.kind === "create_draft_pr" || operation.kind === "reply_to_pr"))
      assert.equal((await f.pool.query(`SELECT birbcrew_ts.job_source_adoption_supported(o,'{"kind":"completed","version":2}'::jsonb) AS supported
        FROM birbcrew_ts.job_operations o WHERE operation_id=$1`, [operation.operationId])).rows[0].supported, false,
        "Generic version2 normalization cannot bypass the original publication reader and retirement requirements");
    if(previewFailure)throw previewFailure;
    const sends=dispatches,replayed=await relay.advance(call);assert.equal(dispatches,sends);
    if(input.physical?.operation===operation.kind && operation.state.kind==="uncertain") {
      assert.equal(replayed.operationId,operation.operationId);assert.equal(replayed.attemptId,operation.attemptId);
      assert.equal(replayed.inputDigest,operation.inputDigest);assert.deepEqual(replayed.prepared,operation.prepared);
      assert.equal(replayed.state.kind,"uncertain");operation=replayed;
    } else assert.deepEqual(replayed,operation);
    if(watched && operation.state.kind==="reserved")return operation;
    if(input.physical?.operation===operation.kind && operation.state.kind==="uncertain") {
      assert.ok(retained);await input.physical.recover({f,scope,original:retained});return operation;
    }
    if (input.recoverLostWrites && operation.state.kind === "uncertain") {
      assert.ok(retained);
      const recovered = await recoverCommittedMetadata({ f, scope, retained, github: remote.api });
      retained = brokerAttempt.parse({ ...retained, reads: [recovered.probe] }); operation = recovered.adopted;
    }
    if (operation.state.kind === "completed" && !operation.delivered) {
      if (operation.kind === "read_publication_state" && !operation.state.result.isError) await assert.rejects(f.store.transaction(db => preparePublicationWriteObservation(db,
        { ...key, generation: scope.generation, observationId: operation.operationId, operationId: randomUUID() })));
      if (operation.kind === "create_draft_pr") {
        await assert.rejects(f.store.transaction(db => preparePublicationObservationContext(db,{ ...key, generation: scope.generation, operationId: randomUUID() })));
        await assert.rejects(f.store.transaction(db => new JobWatch().register(db,key)));
      }
    }
    if (!operation.delivered) await f.store.transaction(db => deliverCodingResult(db,{ ...key, generation: scope.generation, operationId: operation.operationId, attemptId: operation.attemptId }));
    if (operation.state.kind === "completed") {
      if (operation.kind === "read_publication_state" && !operation.state.result.isError) await assert.rejects(f.store.transaction(db => preparePublicationWriteObservation(db,
        { ...key, generation: scope.generation, observationId: operation.operationId, operationId: randomUUID() })));
      const semantic = "version" in operation.state && operation.state.version !== 2;
      if (semantic && failReadRetirement) {
        await assert.rejects(relay.releaseResult({ ...key, generation: scope.generation, operationId: operation.operationId }), /Reader removal reply lost/);
        assert.equal((await f.pool.query("SELECT effect_result_receipt IS NOT NULL AS acknowledged FROM birbcrew_ts.job_operations WHERE operation_id=$1", [operation.operationId])).rows[0].acknowledged, true);
      }
      const beforeRetirement = readRetirements;
      await relay.releaseResult({ ...key, generation: scope.generation, operationId: operation.operationId });
      await relay.releaseResult({ ...key, generation: scope.generation, operationId: operation.operationId });
      if (semantic) assert.equal(readRetirements - beforeRetirement, 2, "Primary SQL acknowledgment cannot bypass auxiliary reader cleanup");
      assert.equal((await f.pool.query("SELECT birbcrew_ts.job_metadata_acknowledged(operation) AS acknowledged FROM birbcrew_ts.job_operations operation WHERE operation_id=$1",[operation.operationId])).rows[0].acknowledged,true);
    }
    return operation;
  }
  async function probe(watch:Awaited<ReturnType<JobWatch["get"]>>){
    await input.watchProbe?.({f,watch,scope,repair:input.repair,selectPlainResponse:input.proposePlainResponse,selectInteractionResponse:input.proposeInteractionResponse,runWatched:run,async continueWatched(operation){
    assert.equal(operation.origin.kind,"native");if(operation.origin.kind!=="native" || operation.generation===null)assert.fail();
    const request=publicationToolRequests.reply_to_pr.parse(operation.input);
    const saved=await relay.advance({...key,generation:operation.generation,episodeId:operation.episodeId,nativeCallId:operation.origin.nativeCallId,request});
    if(previewFailure)throw previewFailure;
    if(saved.state.kind==="completed"){
      await f.store.transaction(db=>deliverCodingResult(db,{...key,generation:operation.generation,operationId:saved.operationId,attemptId:saved.attemptId}));
      await relay.releaseResult({...key,generation:operation.generation,operationId:saved.operationId});
    }
    return saved;
  }});
  }
  const readRequest = publicationToolRequests.read_publication_state.parse({ kind: "read_publication_state" });
  const first = await run(readRequest), current = input.minimalWatch ? first : await run(readRequest); assert.ok(first.state.kind === "completed" && current.state.kind === "completed");
  if(!input.minimalWatch){
  const stale = await run(publicationToolRequests.create_draft_pr.parse({ kind: "create_draft_pr", observationId: first.operationId, title: "Stale", body: "Must not send" }));
  assert.deepEqual(stale.state,{ kind: "cancelled", reason: "publication_state_changed" });
  }
  const text = input.body??"\u0001".repeat(60000), created = await run(publicationToolRequests.create_draft_pr.parse({ kind: "create_draft_pr", observationId: current.operationId, title: "Bound exact publication", body: text }));
  if(input.physical?.operation==="create_draft_pr") {await remote.assertClean();return {kind:"physical_recovered" as const,scope,proposals:ordinal};}
  assert.ok(created.state.kind === "completed"); assert.equal(created.state.result.isError,false);
  const watch=await f.store.transaction(db=>new JobWatch().register(db,key));assert.ok(watch);
  assert.equal(watch.registration.binding.registration.number,pullNumber);
  assert.deepEqual(await f.store.transaction(db=>new JobWatch().register(db,key)),watch);
  assert.equal((await f.store.transaction(db => f.jobs.get(db,key.ownerId,key.jobId))).pullRequest,`https://github.com/Acme/Widget/pull/${pullNumber}`);
  if(input.minimalWatch){
    await remote.assertClean();await probe(watch);
    return {kind:"qualified" as const,scope,proposals:ordinal};
  }
  pull = githubPull.parse({ ...githubPull.parse(pull), draft: false });
  const changedRegistration = await run(publicationToolRequests.reply_to_pr.parse({ kind: "reply_to_pr", observationId: current.operationId, body: "Old registration cannot qualify" }));
  assert.deepEqual(changedRegistration.state,{ kind: "cancelled", reason: "publication_state_changed" });
  const registered = await run(readRequest), replied = await run(publicationToolRequests.reply_to_pr.parse({ kind: "reply_to_pr", observationId: registered.operationId, body: text }));
  if(input.physical?.operation==="reply_to_pr") {await remote.assertClean();return {kind:"physical_recovered" as const,scope,proposals:ordinal};}
  assert.ok(replied.state.kind === "completed"); assert.equal(replied.state.result.isError,false);
  const repeat = await run(publicationToolRequests.reply_to_pr.parse({ kind: "reply_to_pr", observationId: registered.operationId, body: "Old read after mutation cannot qualify" }));
  assert.deepEqual(repeat.state,{ kind: "cancelled", reason: "publication_state_changed" });
  const favorable = await run(readRequest); failRead = true; const failed = await run(readRequest); failRead = false;
  assert.ok(failed.state.kind === "completed"); assert.equal(failed.state.result.isError,true);
  const fallback = await run(publicationToolRequests.reply_to_pr.parse({ kind: "reply_to_pr", observationId: favorable.operationId, body: "No older favorable fallback" }));
  assert.deepEqual(fallback.state,{ kind: "cancelled", reason: "publication_state_changed" });
  assert.equal(remote.received.filter(request => request.method === "POST").length,2); assert.equal(comments.length,1); assert.equal(dispatches,7);
  assert.ok(remote.received.every(request => request.method === "GET" || request.method === "POST")); await remote.assertClean();
  await probe(watch);
  return {kind:"qualified" as const, scope, proposals: ordinal };
}
