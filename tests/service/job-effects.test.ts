import { syntheticPublicationGrant } from "./job-publication-grant-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { codingToolRequest } from "../../src/service/job-tools.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { prepareWorkspaceOperation } from "../../src/service/job-operation-preparation.ts";
import { JobEffects } from "../../src/service/job-effects.ts";
import { effectsCleanup, effectsCoverageActive, effectsCoverageHasNoWriters, effectsDispatch, effectsTarget, effectsObservation, effectsObservationMatches } from "../../src/service/job-effects-contract.ts";
import { physicalStartTarget } from "../../src/service/job-physical-start-contract.ts";
import { runtimeCoverage } from "../../src/service/job-runtime-api-contract.ts";
import { runtimeAdoption, runtimeAttempt, runtimeTarget, runtimeAcknowledgment } from "../../src/service/job-runtime-state.ts";
import { brokerCoverage, brokerApiReplies } from "../../src/service/job-broker-api-contract.ts";
import { brokerWorkspaceScope, brokerWorkspacePreparation, brokerAdoption, brokerPublicationOwnerMarker } from "../../src/service/job-broker-contract.ts";
import { candidateRegistry, candidateServiceCoverage, candidateControlRequest, candidateControlReplyMatches, adoptCandidateAuthority, sealCandidateAuthority, acknowledgeCandidate } from "../../src/service/job-candidate-lifecycle.ts";
import { syntheticPushReadback } from "./job-push-readback-fixture.ts";
import { pushReadPermission, pushReadPermissionTarget } from "../../src/service/job-publication-readback-contract.ts";

function runtimeRequest(scope: { jobId: string; generation: number }) {
  const request = codingToolRequest.parse({ kind: "read", path: "README.md" }), prepared = prepareWorkspaceOperation("read");
  return { backend: "runtime", input: { ...scope, ownerId: "fixture", operationId: randomUUID(), attemptId: randomUUID(), backend: "runtime",
    inputDigest: canonicalDigest(request), ...prepared, request } };
}
function fixture() {
  const installationId = randomUUID(), jobId = randomUUID(), scope = { jobId, generation: 1 }, adoption = { jobId, previousGeneration: 0, adoptionId: randomUUID() };
  const identity = { installationId, runtimePolicyDigest: "a".repeat(64), broker: { installationId, instanceId: randomUUID(), policyDigest: "b".repeat(64) },
    allocator: { installationId, registryId: randomUUID(), poolUuid: randomUUID(), device: "7", policyDigest: "c".repeat(64), candidatePolicyDigest: "d".repeat(64) } };
  const runtime = runtimeCoverage.parse({ registry: { version: 2, installationId, policyDigest: identity.runtimePolicyDigest, jobs: [], attempts: [], network: null },
    containers: [], orphanedContainerIds: [], changedContainerIds: [], network: { proxies: [], networks: [], unverifiedResources: [] } });
  const broker = brokerCoverage.parse({ registry: { version: 1, ...identity.broker, jobs: [], attempts: [] }, scopes: [], orphanedScopes: [], changedScopes: [], preparations: [], artifactReads: [], inflight: [] });
  let allocator = candidateRegistry.parse({ version: 1, authority: null, attempts: [] });
  const adoptions:{backend:string;input:unknown}[]=[];
  const calls: string[] = []; let brokerUnavailable = false, runtimeAdoptionBarrier: Promise<unknown> | null = null;
  const unused = async () => { throw new Error("Unexpected physical dispatch in a controlled lifecycle test"); };
  const runtimeReplies: Pick<ConstructorParameters<typeof JobEffects>[1]["runtime"], "status" | "acknowledge"> = { status: unused, acknowledge: unused };
  const brokerReplies: Pick<ConstructorParameters<typeof JobEffects>[1]["broker"], "prepareWorkspace" | "readDispatch" | "readStatus" | "readRetire" | "inspectPublicationScope" | "authorizePublication"> = { prepareWorkspace: unused, readDispatch: unused, readStatus: unused, readRetire: unused, inspectPublicationScope: unused, authorizePublication: unused };
  const effects = new JobEffects(identity, {
    runtime: {
      async inventory() { return structuredClone(runtime); },
      async adopt(input) {
        adoptions.push({backend:"runtime",input});calls.push("runtime.adopt"); const request = runtimeAdoption.parse(input); if (runtimeAdoptionBarrier) await runtimeAdoptionBarrier;
        runtime.registry.jobs = [{ jobId, generation: request.previousGeneration + 1, adoptionId: request.adoptionId, phase: "active" }]; return request.previousGeneration + 1;
      },
      async terminate() { calls.push("runtime.terminate"); const job = runtime.registry.jobs[0]; if (!job) throw new Error("Not adopted"); job.phase = "quiescing"; return []; },
      async quiesce() { calls.push("runtime.quiesce"); runtime.registry.jobs[0].phase = "quiesced"; },
      dispatchQualification: unused, dispatchCheckout: unused, dispatch: unused, status: input => runtimeReplies.status(input), acknowledge: input => runtimeReplies.acknowledge(input), captureWorkspace: unused,
    },
    broker: {
      async inventory() { if (brokerUnavailable) throw new Error("Controlled broker outage"); return structuredClone(broker); },
      async adopt(input) {
        adoptions.push({backend:"broker",input});calls.push("broker.adopt"); if (brokerUnavailable) throw new Error("Controlled broker outage"); const request = brokerAdoption.parse(input);
        broker.registry.jobs = [{ jobId, generation: request.previousGeneration + 1, adoptionId: request.adoptionId, phase: "active",
          ...("version" in request ? {publicationOwner:brokerPublicationOwnerMarker.strip().parse(request)} : {}) }];
        return brokerApiReplies.adopt.parse({ version: 1, action: "adopt", identity: identity.broker, generation: request.previousGeneration + 1, coverage: broker });
      },
      async terminate() { calls.push("broker.terminate"); if (brokerUnavailable) throw new Error("Controlled broker outage"); broker.registry.jobs[0].phase = "quiescing"; return structuredClone(broker); },
      async quiesce() { calls.push("broker.quiesce"); broker.registry.jobs[0].phase = "quiesced"; return structuredClone(broker); },
      prepareWorkspace: input => brokerReplies.prepareWorkspace(input), readSourceTree: unused, readConfiguration: unused, dispatch: unused, status: unused,
      inspectPublicationScope: input => brokerReplies.inspectPublicationScope(input),
      authorizePublication: input => brokerReplies.authorizePublication(input),
      readDispatch: input => brokerReplies.readDispatch(input), readStatus: input => brokerReplies.readStatus(input), readRetire: input => brokerReplies.readRetire(input), acknowledge: unused,
    },
    allocator: { config: identity.allocator,
      async controlCandidates(input) {
        const request = candidateControlRequest.parse(input); calls.push("allocator." + request.action);
        if (request.action === "adopt") {adoptions.push({backend:"allocator",input:request.adoption});allocator = adoptCandidateAuthority(allocator, request.adoption);}
        else if (request.action === "seal") allocator = sealCandidateAuthority(allocator, request.scope);
        else if (request.action === "acknowledge") allocator = acknowledgeCandidate(allocator, request.acknowledgment);
        else if (request.action !== "status" && request.action !== "inspect") throw new Error("Unexpected allocator operation");
        const reply = candidateServiceCoverage.parse({ version: 1, identity: identity.allocator, registry: structuredClone(allocator) });
        if (!candidateControlReplyMatches(request, reply)) throw new Error("Controlled Root reply does not match its request");
        return reply;
      }, captureSelected: unused },
  });
  return { adoptions,effects, scope, adoption, runtime, runtimeReplies, brokerReplies, broker, identity, calls,
    retainedAllocator(input: unknown) { allocator = candidateRegistry.parse(input); },
    brokerOutage(value: boolean) { brokerUnavailable = value; }, blockRuntimeAdoption(value: Promise<unknown>) { runtimeAdoptionBarrier = value; } };
}
test("one adoption spans every backend, and one sealed backend prevents dispatch admission", async () => {
  const f = fixture(), receipt = await f.effects.adopt(f.adoption);
  assert.equal(receipt.generation, 1); assert.equal(effectsCoverageActive(receipt.coverage), true);
  f.broker.registry.jobs[0].phase = "quiescing";
  assert.equal(effectsCoverageActive(await f.effects.inventory(f.scope)), false);
  await assert.rejects(f.effects.dispatch(runtimeRequest(f.scope)), /effects_recovery_required/);
});
test("a registered remote read blocks source guards before a physical probe has been reserved", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption);
  assert.equal(effectsCoverageHasNoWriters(await f.effects.inventory(f.scope)), true);
  f.broker.remoteReads = [{ target: { original: { ...f.scope, ownerId: "fixture", operationId: randomUUID(), attemptId: randomUUID(), backend: "broker",
    inputDigest: "a".repeat(64), preparedDigest: "b".repeat(64) }, probeId: randomUUID(), permissionDigest: "c".repeat(64) }, cleanupFailed: false }];
  assert.equal(effectsCoverageHasNoWriters(await f.effects.inventory(f.scope)), false);
  f.broker.remoteReads = [];
  assert.equal(effectsCoverageHasNoWriters(await f.effects.inventory(f.scope)), true);
});
test("the separate read lane keeps the coding seal and lets termination start while its reply is pending", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption); await f.effects.quiesce(f.scope);
  const template = syntheticPushReadback().permission;
  const permission = pushReadPermission.parse({ ...template, installationId: f.identity.broker.installationId, instanceId: f.identity.broker.instanceId,
    original: { ...template.original, ...f.scope }, plan: { ...template.plan, jobId: f.scope.jobId } });
  const pending = Promise.withResolvers<void>(); let calls = 0;
  f.brokerReplies.readDispatch = async input => {
    calls++; assert.deepEqual(input, permission); await pending.promise;
    return { permission, phase: { kind: "intent" } };
  };
  await assert.rejects(f.effects.readDispatch({ ...permission, instanceId: randomUUID() }), /effects_recovery_required/);
  assert.equal(calls, 0);
  const reading = f.effects.readDispatch(permission), stopping = f.effects.terminate(f.scope);
  assert.ok(f.calls.includes("broker.terminate"), "Termination must begin before waiting for the pending read reply");
  pending.resolve(); await reading; await stopping;
  await assert.rejects(f.effects.dispatch(runtimeRequest(f.scope)), /effects_recovery_required/);
});
test("reader retirement joins termination and checks the configured Root identity", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption); await f.effects.quiesce(f.scope);
  const original = syntheticPushReadback().permission, target = pushReadPermissionTarget({ ...original, original: { ...original.original, ...f.scope } });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.brokerReplies.readRetire = async input => {
    assert.deepEqual(input, target); entered.resolve(); await release.promise;
    return brokerApiReplies.read_retire.parse({ version: 1, action: "read_retire", identity: { ...f.identity.broker, instanceId: randomUUID() },
      result: { kind: "removed", target, certificateDigest: "a".repeat(64) } });
  };
  const cleaning = f.effects.readRetire(target), result = Promise.allSettled([cleaning]); await entered.promise;
  let finished = false; const stopping = f.effects.terminate(f.scope).then(value => { finished = true; return value; });
  assert.ok(f.calls.includes("broker.terminate")); assert.equal(finished, false);
  release.resolve(); assert.equal((await result)[0].status, "rejected"); await stopping;
  assert.equal(finished, true);
});
test("a broker outage cannot become empty cleanup and does not skip other backend cleanup", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption); f.brokerOutage(true);
  await assert.rejects(f.effects.terminate(f.scope), /effects_recovery_required/);
  assert.ok(f.calls.includes("runtime.terminate")); assert.ok(f.calls.includes("broker.terminate")); assert.ok(f.calls.includes("allocator.seal"));
  assert.equal(f.runtime.registry.jobs[0].phase, "quiescing");
  f.brokerOutage(false); const receipt = await f.effects.quiesce(f.scope);
  assert.equal(effectsCleanup.parse(receipt).kind, "quiesced");
});
test("partial adoption stays visible and cannot authorize an effect", async () => {
  const f = fixture(); f.brokerOutage(true); await assert.rejects(f.effects.adopt(f.adoption), /effects_recovery_required/);
  assert.equal(f.runtime.registry.jobs[0].generation, 1);
  await assert.rejects(f.effects.dispatch(runtimeRequest(f.scope)));
  f.brokerOutage(false); assert.equal(effectsCoverageActive((await f.effects.adopt(f.adoption)).coverage), true);
});

test("broker workspace preparation cannot escape a concurrent Stop or accept another service epoch", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption);
  const input = { ...f.scope, adoptionId: f.adoption.adoptionId }, entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  let calls = 0;
  f.brokerReplies.prepareWorkspace = async value => {
    calls++; const scope = brokerWorkspaceScope.parse(value); f.broker.preparations = [scope]; entered.resolve(); await ready.promise;
    f.broker.preparations = [];
    return brokerWorkspacePreparation.parse({ version: 1, ...scope, identity: f.identity.broker, workspaceLeaseDigest: "a".repeat(64), preparedAt: new Date().toISOString() });
  };
  const preparing = f.effects.prepareBrokerWorkspace(input), outcome = Promise.allSettled([preparing]); await entered.promise;
  const stopping = f.effects.terminate(f.scope);
  for (let i = 0; !f.calls.includes("runtime.terminate"); i++) { assert.ok(i < 100); await Promise.resolve(); }
  ready.resolve(); assert.equal((await outcome)[0].status, "rejected"); assert.equal((await stopping).kind, "terminated");
  await assert.rejects(f.effects.prepareBrokerWorkspace(input)); assert.equal(calls, 1);
  const other = fixture(); await other.effects.adopt(other.adoption);
  other.brokerReplies.prepareWorkspace = async () => brokerWorkspacePreparation.parse({ version: 1, ...other.scope, adoptionId: other.adoption.adoptionId,
    identity: { ...other.identity.broker, instanceId: randomUUID() }, workspaceLeaseDigest: "a".repeat(64), preparedAt: new Date().toISOString() });
  await assert.rejects(other.effects.prepareBrokerWorkspace({ ...other.scope, adoptionId: other.adoption.adoptionId }));
});
test("Stop begins all cleanups while adoption is pending, then covers authority created by the late reply", async () => {
  const f = fixture(), barrier = Promise.withResolvers<void>(); f.blockRuntimeAdoption(barrier.promise);
  const adopting = f.effects.adopt(f.adoption);
  for (let i = 0; !f.calls.includes("runtime.adopt"); i++) { assert.ok(i < 100); await Promise.resolve(); }
  const stopping = f.effects.terminate(f.scope);
  for (let i = 0; !f.calls.includes("allocator.seal"); i++) { assert.ok(i < 100); await Promise.resolve(); }
  assert.ok(f.calls.includes("runtime.terminate")); assert.ok(f.calls.includes("broker.terminate"));
  barrier.resolve(); await Promise.allSettled([adopting]);
  const receipt = await stopping; assert.equal(receipt.kind, "terminated"); assert.equal(effectsCoverageActive(receipt.coverage), false);
  assert.ok(f.calls.filter(call => call === "runtime.terminate").length >= 2);
});
test("runtime dispatch binds both immutable digests, and historical targets preserve the missing preparation explicitly", () => {
  const f = fixture(), request = effectsDispatch.parse(runtimeRequest(f.scope));
  assert.equal(request.backend, "runtime"); if (request.backend !== "runtime") assert.fail();
  const reply = effectsObservation.parse({ backend: "runtime", attempt: { ...f.scope, operationId: request.input.operationId, attemptId: request.input.attemptId,
    inputDigest: request.input.inputDigest, toolKind: "read", containerName: "crew-attempt-" + request.input.attemptId, phase: { kind: "intent" } } });
  assert.equal(effectsObservationMatches(request, reply), true);
  const target = physicalStartTarget.strip().parse(request.input);
  assert.equal(effectsObservationMatches(effectsTarget.parse({ backend: "runtime", input: { ...target, inputDigest: "0".repeat(64) } }), reply), false);
  assert.equal(effectsObservationMatches(effectsTarget.parse({ backend: "runtime", input: { ...target, preparedDigest: "0".repeat(64) } }), reply), false);
  const legacy = effectsTarget.parse({ backend: "runtime", input: { version: "legacy_runtime", ...f.scope, ownerId: "fixture",
    operationId: target.operationId, attemptId: target.attemptId, inputDigest: target.inputDigest } });
  assert.equal("preparedDigest" in legacy.input, false); assert.equal(effectsObservationMatches(legacy, reply), true);
  assert.equal(effectsDispatch.safeParse({ backend: "runtime", input: { ...request.input, preparedDigest: "0".repeat(64) } }).success, false);
});
test("mixed adoption receipts cannot become a successful cleanup even when all backends report empty scopes", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption); f.broker.registry.jobs[0].adoptionId = randomUUID();
  assert.equal(effectsCoverageActive(await f.effects.inventory(f.scope)), false);
  await assert.rejects(f.effects.quiesce(f.scope));
  assert.ok(f.calls.includes("runtime.terminate")); assert.ok(f.calls.includes("broker.terminate")); assert.ok(f.calls.includes("allocator.seal"));
});
test("allocator readback and result ACK retain the original attempt generation after a newer adoption", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption);
  const target = { ...f.scope, operationId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID() };
  const actor = { bootId: randomUUID(), pid: 1234, birth: "42" }, evidence = { actor, observedBy: actor, settledAt: new Date().toISOString(), noActiveCopy: true };
  const attempt = { ...target, requestDigest: "a".repeat(64), actor, phase: { kind: "retired", receiptDigest: "b".repeat(64),
    settlement: { ...evidence, evidenceDigest: canonicalDigest(evidence) } } };
  f.retainedAllocator({ version: 1, authority: { jobId: f.scope.jobId, generation: 2, adoptionId: randomUUID(), phase: "active" }, attempts: [attempt] });
  const read = await f.effects.status({ backend: "allocator", input: { ...target, requestDigest: attempt.requestDigest } });
  assert.equal(read.attempt.generation, 1);
  const retired = await f.effects.acknowledge({ backend: "allocator", input: { ...target, receiptDigest: attempt.phase.receiptDigest } });
  assert.equal(retired.attempt.generation, 1); assert.equal(retired.attempt.phase.kind, "retired");
  assert.equal(f.calls.includes("allocator.inspect"), true); assert.equal(f.calls.includes("allocator.status"), true);
});

test("runtime historical readback and ACK use current query authority while validating the original target before retirement", async () => {
  const f = fixture(); await f.effects.adopt(f.adoption);
  const request = effectsDispatch.parse(runtimeRequest(f.scope)); if (request.backend !== "runtime") assert.fail();
  const target = physicalStartTarget.strip().parse(request.input), result = { text: "controlled result", isError: false };
  const exit = { containerId: "e".repeat(64), exitCode: 0, finishedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "f".repeat(64) };
  const completed = runtimeAttempt.parse({ ...f.scope, operationId: target.operationId, attemptId: target.attemptId, inputDigest: target.inputDigest,
    toolKind: "read", containerName: "crew-attempt-" + target.attemptId, phase: { kind: "completed", result, exit } });
  f.runtime.registry.attempts = [completed]; f.runtime.registry.jobs[0].generation = 2;
  let acknowledgments = 0;
  f.runtimeReplies.status = async input => { assert.equal(runtimeTarget.parse(input).generation, 2); return structuredClone(completed); };
  f.runtimeReplies.acknowledge = async input => {
    const query = runtimeAcknowledgment.parse(input); assert.equal(query.generation, 2); assert.equal(query.resultDigest, canonicalDigest(result)); acknowledgments++;
    return runtimeAttempt.parse({ ...completed, phase: { kind: "retired", exit, resultDigest: query.resultDigest } });
  };
  const observed = await f.effects.status({ backend: "runtime", input: target }); assert.equal(observed.attempt.generation, 1);
  for (const wrong of [{ inputDigest: "0".repeat(64) }, { preparedDigest: "0".repeat(64) }, { generation: 2 }, { operationId: randomUUID() }, { attemptId: randomUUID() }]) {
    await assert.rejects(f.effects.acknowledge({ backend: "runtime", input: { ...target, ...wrong, resultDigest: canonicalDigest(result) } }), /effects_recovery_required/);
  }
  assert.equal(acknowledgments, 0);
  const retired = await f.effects.acknowledge({ backend: "runtime", input: { ...target, resultDigest: canonicalDigest(result) } });
  assert.equal(retired.attempt.generation, 1); assert.equal(retired.attempt.phase.kind, "retired"); assert.equal(acknowledgments, 1);
});

test("a failed cleanup names the refusing backend while all backends receive termination", async t => {
  const f = fixture(); await f.effects.adopt(f.adoption); f.brokerOutage(true);
  const diagnostics: unknown[] = []; t.mock.method(console,"error",(value: unknown) => diagnostics.push(value));
  await assert.rejects(f.effects.quiesce(f.scope),/effects_recovery_required/);
  assert.ok(f.calls.includes("runtime.terminate")); assert.ok(f.calls.includes("broker.terminate")); assert.ok(f.calls.includes("allocator.seal"));
  assert.deepEqual(diagnostics,[JSON.stringify({ event: "coding_job_effects_control_failed", ...f.scope, action: "terminate",
    failures: [{ backend: "broker", code: "unclassified" }] })]);
});

test("closed publication inspection works under the coding seal and rejects a foreign Root or original", async () => {
  const f=fixture(); await f.effects.adopt(f.adoption); await f.effects.quiesce(f.scope);
  const {permission}=syntheticPushReadback(),target=permission.original;
  const expected=brokerApiReplies.inspect_publication_scope.parse({version:1,action:"inspect_publication_scope",identity:f.identity.broker,
    scope:{version:1,identity:f.identity.broker,original:target,originalEvidenceDigest:permission.originalEvidenceDigest,
      closureDigest:"a".repeat(64),readerClosureDigest:"b".repeat(64),workspaceLeaseDigest:permission.workspaceLeaseDigest,noWritersDigest:"c".repeat(64)}}).scope;
  f.brokerReplies.inspectPublicationScope=async input=>{assert.deepEqual(input,target);return expected;};
  assert.deepEqual(await f.effects.inspectPublicationScope(target),expected);
  await assert.rejects(f.effects.dispatch(runtimeRequest(f.scope)),/effects_recovery_required/);
  f.brokerReplies.inspectPublicationScope=async()=>({...expected,identity:{...expected.identity,instanceId:randomUUID()}});
  await assert.rejects(f.effects.inspectPublicationScope(target),/effects_recovery_required/);
  f.brokerReplies.inspectPublicationScope=async()=>({...expected,original:{...target,inputDigest:"f".repeat(64)}});
  await assert.rejects(f.effects.inspectPublicationScope(target),/effects_recovery_required/);
});

test("private publication grants require the configured Root and exact preallocated child",async()=>{
  const f=fixture(),{request,inspection}=syntheticPublicationGrant();
  const {grantDigest:_,...body}=inspection.grant;
  const expectedBody={...body,identity:f.identity.broker},expected={...expectedBody,grantDigest:canonicalDigest(expectedBody)};
  f.brokerReplies.authorizePublication=async input=>{assert.deepEqual(input,request);return expected;};
  assert.deepEqual(await f.effects.authorizePublication(request),expected);
  for(const changed of [{...expectedBody,child:{...expectedBody.child,attemptId:randomUUID()}},
    {...expectedBody,identity:{...expectedBody.identity,instanceId:randomUUID()}}]) {
    f.brokerReplies.authorizePublication=async()=>({...changed,grantDigest:canonicalDigest(changed)});
    await assert.rejects(f.effects.authorizePublication(request),/effects_recovery_required/);
  }
});

test("named Broker adoption preserves ordinary runtime and allocator payloads",async()=>{
  const f=fixture();await f.effects.adopt(f.adoption);await f.effects.quiesce(f.scope);f.adoptions.length=0;
  const request={version:2,kind:"publication_owner",ownerId:"fixture",...f.adoption,previousGeneration:1,adoptionId:randomUUID(),
    child:{operationId:randomUUID(),attemptId:randomUUID()},workerId:randomUUID(),grantDigest:"f".repeat(64)};
  const legacy=runtimeAdoption.strip().parse(request);
  const result=await f.effects.adopt(request);
  assert.equal(effectsCoverageActive(result.coverage),true);
  assert.deepEqual(f.adoptions.find(value=>value.backend==="runtime")?.input,legacy);
  assert.deepEqual(f.adoptions.find(value=>value.backend==="allocator")?.input,legacy);
  assert.deepEqual(f.adoptions.find(value=>value.backend==="broker")?.input,request);
  await assert.rejects(f.effects.adopt({...request,workerId:randomUUID()}),/effects_recovery_required/);
  assert.equal(f.adoptions.filter(value=>value.backend==="broker").length,1,"A conflicting named replay cannot be accepted from the ordinary saved receipt");
});
