import { brokerPublicationOwnerMarker } from "./job-broker-contract.ts";
import { brokerPublicationGrantRequest, brokerPublicationGrant, brokerPublicationOwnerAdoption } from "./job-publication-grant-contract.ts";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { runtimeAdoption, runtimeDispatch, runtimeTarget } from "./job-runtime-state.ts";
import { brokerRegistryIdentity, brokerWorkspaceScope, brokerWorkspacePreparation, brokerTarget } from "./job-broker-contract.ts";
import { workspaceSnapshotRequest } from "./job-workspace-snapshot-contract.ts";
import { candidateTarget } from "./job-candidate-contract.ts";
import { candidateSourceSelection } from "./job-candidate-source-contract.ts";
import { publicationSourceRead } from "./job-publication-read-contract.ts";
import { publicationPreparationInput } from "./job-publication-preparation.ts";
import { brokerPublicationClosedScope } from "./job-publication-renewal-contract.ts";
import { publicationReadPermission, pushReadTarget } from "./job-publication-readback-contract.ts";
import type { JobRuntimeClient } from "./job-runtime-client.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import type { JobWorkspaces } from "./job-workspace-client.ts";
import { effectsConfiguration, effectsCoverage, effectsCoverageActive, effectsCoverageRecognized, effectsCoverageHasNoWriters, effectsCleanup,
  effectsDispatch, effectsTarget, effectsAcknowledgment, effectsObservation, effectsObservationMatches } from "./job-effects-contract.ts";

type Dependencies = {
  runtime: Pick<JobRuntimeClient, "inventory" | "adopt" | "dispatchCheckout" | "dispatchQualification" | "dispatch" | "status" | "acknowledge" | "terminate" | "quiesce" | "captureWorkspace">;
  broker: Pick<JobBrokerClient, "inventory" | "adopt" | "prepareWorkspace" | "readSourceTree" | "readConfiguration" | "dispatch" | "status" | "readDispatch" | "readStatus" | "readRetire" | "inspectPublicationScope" | "authorizePublication" | "acknowledge" | "terminate" | "quiesce">;
  allocator: Pick<JobWorkspaces, "controlCandidates" | "captureSelected"> & { readonly config: Pick<JobWorkspaces["config"], "policyDigest" | "poolUuid" | "device"> };
};
export class EffectsRefused extends Error {
  constructor() { super("effects_recovery_required"); this.name = "EffectsRefused"; }
}
const hold = () => new EffectsRefused();

function reportControlFailures(scope: z.infer<typeof effectScope>, action: "terminate" | "quiesce",
  results: [PromiseSettledResult<unknown>,PromiseSettledResult<unknown>,PromiseSettledResult<unknown>]) {
  const [runtime,broker,allocator] = results;
  const failures = [{ backend: "runtime", result: runtime },{ backend: "broker", result: broker },{ backend: "allocator", result: allocator }]
    .flatMap(({ backend,result }) => {
      if (result.status !== "rejected") return [];
      const reason: unknown = result.reason;
      const code = reason instanceof Error && "code" in reason && typeof reason.code === "string" ? reason.code : "unclassified";
      return [{ backend, code: /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : "unclassified" }];
    });
  if (failures.length) console.error(JSON.stringify({ event: "coding_job_effects_control_failed", ...scope, action, failures }));
  return failures.length > 0;
}

/** A fixed physical backend set. SQL owns operation identity and first-start
 * decisions; this class retains only current-process admission and pending IO. */
export class JobEffects {
  private readonly identity: z.infer<typeof effectsConfiguration>;
  private readonly backends: Dependencies;
  private readonly sealed = new Map<string, number>();
  private readonly pending = new Map<Promise<unknown>, string>();
  constructor(configuration: unknown, dependencies: Dependencies) {
    this.identity = effectsConfiguration.parse(configuration); this.backends = dependencies;
    if (dependencies.allocator.config.policyDigest !== this.identity.allocator.policyDigest || dependencies.allocator.config.poolUuid !== this.identity.allocator.poolUuid ||
      dependencies.allocator.config.device !== this.identity.allocator.device) throw hold();
  }
  async inventory(input: unknown) {
    const scope = effectScope.parse(input), { runtime, broker, allocator } = this.backends;
    const results = await Promise.allSettled([runtime.inventory(), broker.inventory(), allocator.controlCandidates({ action: "status", scope })]);
    const [runtimeResult, brokerResult, allocatorResult] = results;
    if (runtimeResult.status !== "fulfilled" || brokerResult.status !== "fulfilled" || allocatorResult.status !== "fulfilled") throw hold();
    return effectsCoverage.parse({ version: 1, scope, identity: this.identity, runtime: runtimeResult.value, broker: brokerResult.value, allocator: allocatorResult.value });
  }
  private tracked<T>(jobId: string, work: () => Promise<T>) {
    // Register before running any async preparation or sending a mutation.
    const result = Promise.resolve().then(work); this.pending.set(result, jobId);
    void result.then(() => this.pending.delete(result), () => this.pending.delete(result)); return result;
  }
  private admitted(scope: z.infer<typeof effectScope>) { if ((this.sealed.get(scope.jobId) ?? 0) >= scope.generation) throw hold(); }
  private async checkedRuntime() {
    const coverage = await this.backends.runtime.inventory();
    if (coverage.registry.installationId !== this.identity.installationId || coverage.registry.policyDigest !== this.identity.runtimePolicyDigest) throw hold();
    return coverage;
  }
  private async runtimeQuery(request: Extract<z.infer<typeof effectsTarget> | z.infer<typeof effectsAcknowledgment>, { backend: "runtime" }>) {
    const coverage = await this.checkedRuntime(), authority = coverage.registry.jobs.find(job => job.jobId === request.input.jobId);
    const original = coverage.registry.attempts.find(attempt => attempt.attemptId === request.input.attemptId);
    if (!authority || authority.generation < request.input.generation || !original) throw hold();
    // Runtime queries use current authority; the physical target and returned
    // receipt keep the original generation. Validate it before any retirement.
    const reference = "resultDigest" in request.input ? (({ resultDigest: _, ...target }) => target)(request.input) : request.input;
    this.observation({ backend: "runtime", input: reference }, original);
    return { ...runtimeTarget.strip().parse(request.input), generation: authority.generation };
  }
  private observation(request: z.infer<typeof effectsDispatch> | z.infer<typeof effectsTarget> | z.infer<typeof effectsAcknowledgment>, attempt: unknown) {
    const reply = effectsObservation.parse({ backend: request.backend, attempt }); if (!effectsObservationMatches(request, reply)) throw hold();
    if (reply.backend === "runtime" && reply.attempt.toolKind === "checkout_repository") {
      const phase = reply.attempt.phase;
      if ((phase.kind === "completed" || phase.kind === "retired") && phase.outcome.kind === "installed" &&
          (phase.outcome.installation.installationId !== this.identity.installationId || phase.outcome.installation.runtimePolicyDigest !== this.identity.runtimePolicyDigest)) throw hold();
    }
    if (reply.backend === "runtime" && reply.attempt.toolKind === "qualify_candidate" &&
        (reply.attempt.phase.kind === "completed" || reply.attempt.phase.kind === "retired") && reply.attempt.phase.report.policyDigest !== this.identity.runtimePolicyDigest) throw hold();
    return reply;
  }
  adopt(input: unknown) {
    const value = z.union([runtimeAdoption,brokerPublicationOwnerAdoption]).parse(input);
    const legacy=runtimeAdoption.strip().parse(value),scope={jobId:value.jobId,generation:value.previousGeneration+1};
    const marker="version" in value ? brokerPublicationOwnerMarker.strip().parse(value) : null;
    const markerMatches=(authority:z.infer<typeof effectsCoverage>["broker"]["registry"]["jobs"][number])=>marker ?
      !!authority.publicationOwner && canonicalDigest(authority.publicationOwner)===canonicalDigest(marker) : authority.publicationOwner===undefined;
    return this.tracked(value.jobId, async () => {
      const { runtime, broker, allocator } = this.backends;
      // Broker adoption cannot reopen a sealed replay. Inspect its saved
      // receipt first; a historical adoption is a fact, never dispatch permission.
      const adoptingBroker = async () => {
        const coverage = await broker.inventory();
        if (canonicalDigest(brokerRegistryIdentity.strip().parse(coverage.registry)) !== canonicalDigest(this.identity.broker)) throw hold();
        const prior = coverage.registry.jobs.find(job => job.jobId === value.jobId);
        if (prior?.generation === scope.generation && prior.adoptionId === value.adoptionId) {
          if(!markerMatches(prior))throw hold();
          return;
        }
        await broker.adopt(value);
      };
      const adoptingRuntime = async () => {
        await this.checkedRuntime();
        await runtime.adopt(legacy);
      };
      const results = await Promise.allSettled([adoptingRuntime(), adoptingBroker(), allocator.controlCandidates({ action: "adopt", adoption: legacy })]);
      if (results.some(result => result.status === "rejected")) throw hold();
      const coverage = await this.inventory(scope), authorities = [coverage.runtime.registry.jobs.find(job => job.jobId === value.jobId),
        coverage.broker.registry.jobs.find(job => job.jobId === value.jobId), coverage.allocator.registry.authority];
      if (!effectsCoverageRecognized(coverage) || authorities.some(authority => !authority || authority.generation !== scope.generation || authority.adoptionId !== value.adoptionId)) throw hold();
      const brokerAuthority=coverage.broker.registry.jobs.find(job=>job.jobId===value.jobId);
      if(!brokerAuthority || !markerMatches(brokerAuthority))throw hold();
      return { generation: scope.generation, coverage };
    });
  }
  dispatch(input: unknown) {
    const request = effectsDispatch.parse(input);
    const scope = effectScope.strip().parse(request.backend === "allocator" && "version" in request.input ? request.input.request : request.input);
    return this.tracked(scope.jobId, async () => {
      this.admitted(scope); const coverage = await this.inventory(scope);
      if (!effectsCoverageActive(coverage)) throw hold(); this.admitted(scope);
      switch (request.backend) {
        case "runtime": return this.observation(request, request.input.request.kind === "checkout_repository" ?
          await this.backends.runtime.dispatchCheckout(request.input) : request.input.request.kind === "qualify_candidate" ?
          await this.backends.runtime.dispatchQualification(request.input) : await this.backends.runtime.dispatch(runtimeDispatch.strip().parse(request.input)));
        case "broker": return this.observation(request, await this.backends.broker.dispatch(request.input));
        case "allocator": return this.observation(request, await this.backends.allocator.captureSelected(request.input));
        default: { const exhaustive: never = request; return exhaustive; }
      }
    });
  }
  prepareBrokerWorkspace(input: unknown) {
    const scope = brokerWorkspaceScope.parse(input);
    return this.tracked(scope.jobId, async () => {
      this.admitted(scope);
      const before = await this.inventory(effectScope.strip().parse(scope));
      if (!effectsCoverageActive(before) || before.broker.registry.jobs.find(job => job.jobId === scope.jobId)?.adoptionId !== scope.adoptionId) throw hold();
      this.admitted(scope);
      const preparation = brokerWorkspacePreparation.parse(await this.backends.broker.prepareWorkspace(scope));
      if (canonicalDigest(brokerWorkspaceScope.strip().parse(preparation)) !== canonicalDigest(scope) ||
          canonicalDigest(preparation.identity) !== canonicalDigest(this.identity.broker)) throw hold();
      const after = await this.inventory(effectScope.strip().parse(scope));
      if (!effectsCoverageActive(after) || after.broker.registry.jobs.find(job => job.jobId === scope.jobId)?.adoptionId !== scope.adoptionId) throw hold();
      this.admitted(scope); return preparation;
    });
  }
  readCandidateSource(input: unknown) {
    const selection = candidateSourceSelection.parse(input), read = selection.version === 1 ? selection.source.read : selection.basis.read, scope = read.scope;
    if (!("version" in this.identity.allocator)) throw hold();
    return this.tracked(scope.jobId, async () => {
      this.admitted(scope);
      if (canonicalDigest(read.expectedIdentity) !== canonicalDigest(this.identity.broker) ||
          !effectsCoverageActive(await this.inventory(effectScope.strip().parse(scope)))) throw hold();
      const manifest = await this.backends.broker.readSourceTree({ ...read, artifact: "source" }, AbortSignal.timeout(180000));
      if (!effectsCoverageActive(await this.inventory(effectScope.strip().parse(scope)))) throw hold();
      this.admitted(scope); return manifest;
    });
  }
  readPublicationSource(input:unknown) {
    const read = publicationSourceRead.parse(input), scope = read.target.scope;
    return this.tracked(scope.jobId,async () => {
      this.admitted(scope);
      if (canonicalDigest(read.target.expectedIdentity) !== canonicalDigest(this.identity.broker) ||
          !effectsCoverageActive(await this.inventory(effectScope.strip().parse(scope)))) throw hold();
      const signal = AbortSignal.timeout(180000), broker = this.backends.broker;
      const baseManifest = await broker.readSourceTree(read.base,signal), targetManifest = await broker.readSourceTree(read.target,signal);
      const baseConfiguration = await broker.readConfiguration({read:{...read.base,artifact:"configuration"},source:baseManifest,signal});
      const targetConfiguration = await broker.readConfiguration({read:{...read.target,artifact:"configuration"},source:targetManifest,signal});
      if (!effectsCoverageActive(await this.inventory(effectScope.strip().parse(scope)))) throw hold();
      this.admitted(scope);
      return publicationPreparationInput.parse({kind:"push_commit",read,baseManifest,targetManifest,baseConfiguration,targetConfiguration});
    });
  }
  captureWorkspace(input: unknown) {
    const request = workspaceSnapshotRequest.parse(input);
    return this.tracked(request.jobId, async () => {
      this.admitted(request); const coverage = await this.inventory(effectScope.strip().parse(request));
      if (!effectsCoverageActive(coverage) || !effectsCoverageHasNoWriters(coverage)) throw hold();
      this.admitted(request); return this.backends.runtime.captureWorkspace(request);
    });
  }
  async status(input: unknown) {
    const request = effectsTarget.parse(input);
    switch (request.backend) {
      case "runtime": return this.observation(request, await this.backends.runtime.status(await this.runtimeQuery(request)));
      case "broker": return this.observation(request, await this.backends.broker.status(request.input));
      case "allocator": {
        const coverage = await this.backends.allocator.controlCandidates({ action: "inspect", target: candidateTarget.strip().parse(request.input) });
        if (canonicalDigest(coverage.identity) !== canonicalDigest(this.identity.allocator)) throw hold();
        const attempt = coverage.registry.attempts.find(attempt => attempt.attemptId === request.input.attemptId);
        return this.observation(request, attempt);
      }
      default: { const exhaustive: never = request; return exhaustive; }
    }
  }
  readDispatch(input: unknown) {
    const permission = publicationReadPermission.parse(input);
    if (permission.installationId !== this.identity.broker.installationId || permission.instanceId !== this.identity.broker.instanceId) return Promise.reject(hold());
    // The coding writer seal stays closed. This distinct SQL permission and
    // Root's saved remote-read floor are the read lane's admission boundary.
    return this.tracked(permission.original.jobId, () => this.backends.broker.readDispatch(permission));
  }
  async readStatus(input: unknown) {
    const result = await this.backends.broker.readStatus(pushReadTarget.parse(input));
    if (canonicalDigest(result.identity) !== canonicalDigest(this.identity.broker)) throw hold();
    return result;
  }
  readRetire(input: unknown) {
    const target = pushReadTarget.parse(input);
    return this.tracked(target.original.jobId, async () => {
      const observed = await this.backends.broker.readRetire(target);
      if (canonicalDigest(observed.identity) !== canonicalDigest(this.identity.broker)) throw hold();
      return observed.result;
    });
  }
  async acknowledge(input: unknown) {
    const request = effectsAcknowledgment.parse(input);
    switch (request.backend) {
      case "runtime": return this.observation(request, await this.backends.runtime.acknowledge({ ...await this.runtimeQuery(request), resultDigest: request.input.resultDigest }));
      case "broker": return this.observation(request, await this.backends.broker.acknowledge(request.input));
      case "allocator": {
        const before = await this.backends.allocator.controlCandidates({ action: "inspect", target: candidateTarget.strip().parse(request.input) });
        if (canonicalDigest(before.identity) !== canonicalDigest(this.identity.allocator)) throw hold();
        const coverage = await this.backends.allocator.controlCandidates({ action: "acknowledge", acknowledgment: request.input });
        if (canonicalDigest(coverage.identity) !== canonicalDigest(this.identity.allocator)) throw hold();
        const attempt = coverage.registry.attempts.find(attempt => attempt.attemptId === request.input.attemptId);
        return this.observation(request, attempt);
      }
      default: { const exhaustive: never = request; return exhaustive; }
    }
  }
  private async stopBackends(scope: z.infer<typeof effectScope>) {
    const { runtime, broker, allocator } = this.backends;
    return Promise.allSettled([runtime.terminate(scope), broker.terminate(scope), allocator.controlCandidates({ action: "seal", scope })]);
  }
  async authorizePublication(input:unknown) {
    const request=brokerPublicationGrantRequest.parse(input),grant=brokerPublicationGrant.parse(await this.backends.broker.authorizePublication(request));
    if(canonicalDigest(brokerPublicationGrantRequest.strip().parse(grant))!==canonicalDigest(request) ||
      canonicalDigest(grant.identity)!==canonicalDigest(this.identity.broker))throw hold();
    return grant;
  }
  async inspectPublicationScope(input: unknown) {
    const target=brokerTarget.parse(input), scope=brokerPublicationClosedScope.parse(await this.backends.broker.inspectPublicationScope(target));
    if(canonicalDigest(scope.original)!==canonicalDigest(target) || canonicalDigest(scope.identity)!==canonicalDigest(this.identity.broker))throw hold();
    return scope;
  }
  async terminate(input: unknown) {
    const scope = effectScope.parse(input); this.sealed.set(scope.jobId, Math.max(this.sealed.get(scope.jobId) ?? 0, scope.generation));
    // Begin every cleanup immediately, including when an adoption or dispatch
    // reply is pending. After it settles, cover any authority created late.
    const initial = this.stopBackends(scope), pending = [...this.pending].filter(([, jobId]) => jobId === scope.jobId).map(([work]) => work);
    const [first] = await Promise.all([initial, Promise.allSettled(pending)]);
    const results = pending.length ? await this.stopBackends(scope) : first;
    if (reportControlFailures(scope,"terminate",results)) throw hold();
    const value = { version: 1, kind: "terminated", coverage: await this.inventory(scope), observedAt: new Date().toISOString() };
    return effectsCleanup.parse({ ...value, evidenceDigest: canonicalDigest(value) });
  }
  async quiesce(input: unknown) {
    const scope = effectScope.parse(input); await this.terminate(scope);
    const { runtime, broker, allocator } = this.backends;
    const results = await Promise.allSettled([runtime.quiesce(scope), broker.quiesce(scope), allocator.controlCandidates({ action: "seal", scope })]);
    if (reportControlFailures(scope,"quiesce",results)) throw hold();
    const value = { version: 1, kind: "quiesced", coverage: await this.inventory(scope), observedAt: new Date().toISOString() };
    return effectsCleanup.parse({ ...value, evidenceDigest: canonicalDigest(value) });
  }
}
