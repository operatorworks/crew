import { currentHistoryFixture } from "./job-current-history-fixture.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobExecutions } from "../../src/service/job-executions.ts";
import { JobController } from "../../src/service/job-activities.ts";
import { JobToolRelay } from "../../src/service/job-tool-relay.ts";
import type { JobEffects } from "../../src/service/job-effects.ts";
import type { JobRuntimeClient } from "../../src/service/job-runtime-client.ts";
import { runtimeAdoption, runtimeTarget, runtimeAcknowledgment, runtimeDispatch, runtimeAttempt } from "../../src/service/job-runtime-state.ts";
import { effectsConfiguration, effectsCoverage, effectsCleanup, effectsDispatch, effectsTarget, effectsAcknowledgment, effectsObservation, effectsObservationMatches } from "../../src/service/job-effects-contract.ts";
import { brokerWorkspaceScope, brokerWorkspacePreparation } from "../../src/service/job-broker-contract.ts";
import { effectScope } from "../../src/service/job-operation-contract.ts";
import { withJobModelWorker } from "../../src/service/job-model-worker.ts";

// SQL/controller/Native-worker tests control physical replies. These helpers
// never qualify Docker, broker death or allocator IO; their real composition is
// exercised by the separate owned-VM/CI proofs.
type Runtime = Pick<JobRuntimeClient, "adopt" | "quiesce" | "terminate" | "dispatch" | "status" | "acknowledge" | "progress" | "captureWorkspace" | "inspectLinkedScope" | "authorizeLinkedOperation">;
type Callbacks = Partial<Runtime>;
type Authority = { generation: number; adoptionId: string; phase: "active" | "quiescing" | "quiesced"; attempts: z.infer<typeof runtimeAttempt>[] };
const installations = new Map<string, { identity: z.infer<typeof effectsConfiguration>; jobs: Map<string, Authority> }>();
function installation(installationId: string) {
  let saved = installations.get(installationId);
  if (!saved) {
    const identity = effectsConfiguration.parse({ installationId, runtimePolicyDigest: "a".repeat(64),
      broker: { installationId, instanceId: randomUUID(), policyDigest: "b".repeat(64) },
      allocator: { installationId, registryId: randomUUID(), poolUuid: randomUUID(), device: "7", policyDigest: "c".repeat(64), candidatePolicyDigest: "d".repeat(64) } });
    saved = { identity, jobs: new Map() }; installations.set(installationId, saved);
  }
  return saved;
}
export function controlledCleanup(input: { installationId: string; jobId: string; generation: number; adoptionId?: string; attempts?: unknown[]; kind?: "terminated" | "quiesced" }) {
  const saved = installation(input.installationId), prior = saved.jobs.get(input.jobId), kind = input.kind ?? "quiesced";
  const authority: Authority = { generation: input.generation, adoptionId: input.adoptionId ?? prior?.adoptionId ?? randomUUID(),
    phase: kind === "quiesced" ? "quiesced" : "quiescing", attempts: input.attempts ? z.array(runtimeAttempt).parse(input.attempts) : prior?.attempts ?? [] };
  saved.jobs.set(input.jobId, authority);
  const coverage = coverageFor(input.installationId, input.jobId);
  const value = { version: 1, kind, coverage, observedAt: new Date().toISOString() };
  return effectsCleanup.parse({ ...value, evidenceDigest: canonicalDigest(value) });
}
function coverageFor(installationId: string, jobId: string) {
  const saved = installation(installationId), job = saved.jobs.get(jobId); if (!job) throw new Error("Unconfigured controlled authority");
  const authority = { jobId, generation: job.generation, adoptionId: job.adoptionId, phase: job.phase };
  return effectsCoverage.parse({ version: 1, scope: { jobId, generation: job.generation }, identity: saved.identity,
    runtime: { registry: { version: 2, installationId, policyDigest: saved.identity.runtimePolicyDigest, jobs: [authority], attempts: job.attempts, network: null },
      containers: [], orphanedContainerIds: [], changedContainerIds: [], network: { proxies: [], networks: [], unverifiedResources: [] } },
    broker: { registry: { version: 1, ...saved.identity.broker, jobs: [authority], attempts: [] }, scopes: [], orphanedScopes: [], changedScopes: [], preparations: [], artifactReads: [], inflight: [] },
    allocator: { version: 1, identity: saved.identity.allocator, registry: { version: 1, authority: { ...authority, phase: job.phase === "active" ? "active" : "quiesced" }, attempts: [] } } });
}
export function controlledEffects(installationId: string, raw: Callbacks): Pick<JobEffects, "adopt" | "prepareBrokerWorkspace" | "readCandidateSource" | "readPublicationSource" | "terminate" | "quiesce" | "dispatch" | "status" | "readDispatch" | "readStatus" | "readRetire" | "inspectPublicationScope" | "authorizePublication" | "acknowledge" | "captureWorkspace"> {
  const saved = installation(installationId);
  const record = (attempt: z.infer<typeof runtimeAttempt>) => {
    const job = saved.jobs.get(attempt.jobId); if (!job) return;
    job.attempts = [...job.attempts.filter(old => old.attemptId !== attempt.attemptId), attempt];
  };
  const observe = (request: Parameters<typeof effectsObservationMatches>[0], input: unknown) => {
    const reply = effectsObservation.parse({ backend: "runtime", attempt: input });
    if (!effectsObservationMatches(request, reply)) throw new Error("effects_recovery_required");
    if (reply.backend === "runtime") record(reply.attempt); return reply;
  };
  const query = (input: z.infer<typeof runtimeTarget>) => ({ ...runtimeTarget.strip().parse(input), generation: saved.jobs.get(input.jobId)?.generation ?? input.generation });
  return {
    async adopt(input) {
      const value = runtimeAdoption.parse(input), generation = raw.adopt ? await raw.adopt(value) : value.previousGeneration + 1;
      if (generation !== value.previousGeneration + 1) throw new Error("Controlled adoption mismatch");
      const prior = saved.jobs.get(value.jobId);
      if (!prior || prior.generation !== generation || prior.adoptionId !== value.adoptionId)
        saved.jobs.set(value.jobId, { generation, adoptionId: value.adoptionId, phase: "active", attempts: prior?.attempts ?? [] });
      return { generation, coverage: coverageFor(installationId, value.jobId) };
    },
    async prepareBrokerWorkspace(input) {
      const scope = brokerWorkspaceScope.parse(input), authority = saved.jobs.get(scope.jobId);
      if (!authority || authority.phase !== "active" || authority.generation !== scope.generation || authority.adoptionId !== scope.adoptionId) throw new Error("Controlled preparation mismatch");
      return brokerWorkspacePreparation.parse({ version: 1, ...scope, identity: saved.identity.broker,
        workspaceLeaseDigest: canonicalDigest({ installationId, jobId: scope.jobId }), preparedAt: new Date().toISOString() });
    },
    async readCandidateSource() { throw new Error("Unconfigured controlled source read"); },
    async readPublicationSource() { throw new Error("Unconfigured controlled publication read"); },
    async readDispatch() { throw new Error("Unconfigured controlled remote read dispatch"); },
    async readRetire() { throw new Error("Unconfigured controlled remote read retirement"); },
    async readStatus() { throw new Error("Unconfigured controlled remote read status"); },
    async inspectPublicationScope() { throw new Error("Unconfigured controlled publication scope"); },
    async authorizePublication() { throw new Error("Unconfigured controlled publication grant"); },
    async terminate(input) {
      const scope = effectScope.parse(input), prior = saved.jobs.get(scope.jobId);
      const attempts = raw.terminate ? await raw.terminate(scope) : prior?.attempts ?? [];
      return controlledCleanup({ installationId, ...scope, attempts, kind: "terminated" });
    },
    async quiesce(input) {
      const scope = effectScope.parse(input); if (raw.quiesce) await raw.quiesce(scope);
      return controlledCleanup({ installationId, ...scope });
    },
    async dispatch(input) {
      const request = effectsDispatch.parse(input); if (request.backend !== "runtime" || !raw.dispatch) throw new Error("Unconfigured controlled dispatch");
      return observe(request, await raw.dispatch(runtimeDispatch.strip().parse(request.input)));
    },
    async status(input) {
      const request = effectsTarget.parse(input); if (request.backend !== "runtime" || !raw.status) throw new Error("Unconfigured controlled readback");
      return observe(request, await raw.status(query(request.input)));
    },
    async acknowledge(input) {
      const request = effectsAcknowledgment.parse(input); if (request.backend !== "runtime" || !raw.acknowledge) throw new Error("Unconfigured controlled ACK");
      return observe(request, await raw.acknowledge(runtimeAcknowledgment.parse({ ...query(request.input), resultDigest: request.input.resultDigest })));
    },
    async captureWorkspace(input) { if (!raw.captureWorkspace) throw new Error("Unconfigured controlled snapshot"); return raw.captureWorkspace(input); },
  };
}
export function controlledJobController(config: ConstructorParameters<typeof JobController>[0], dependencies: {
  history?: ConstructorParameters<typeof JobController>[1]["history"];
  store: ConstructorParameters<typeof JobController>[1]["store"]; runtime: Runtime; profile: ConstructorParameters<typeof JobController>[1]["profile"];
}) {
  const { installationId } = z.object({ installationId: z.uuid() }).parse(config);
  return new JobController(config, { ...dependencies, history: dependencies.history ?? currentHistoryFixture, effects: controlledEffects(installationId, dependencies.runtime) });
}
export function controlledToolRelay(input: { store: ConstructorParameters<typeof JobToolRelay>[0]["store"]; runtime: Pick<Runtime, "dispatch" | "status" | "acknowledge" | "progress"> }) {
  return new JobToolRelay({ history: currentHistoryFixture, ...input, effects: controlledEffects(randomUUID(), input.runtime) });
}
type Worker = Parameters<Parameters<typeof withJobModelWorker>[2]>[0];
type ControlledWorker = Omit<Worker, "release" | "releaseRecovery"> & {
  release(input: unknown, runtime: Pick<Runtime, "adopt" | "quiesce">): ReturnType<Worker["release"]>;
  releaseRecovery(input: unknown, runtime: Pick<Runtime, "adopt" | "quiesce">): ReturnType<Worker["releaseRecovery"]>;
};
export function withControlledJobModelWorker<T>(config: Parameters<typeof withJobModelWorker>[0], store: Parameters<typeof withJobModelWorker>[1], run: (worker: ControlledWorker) => Promise<T>) {
  const { installationId } = z.object({ installationId: z.uuid() }).parse(config);
  return withJobModelWorker(config, store, worker => run({ ...worker,
    release(input, runtime) { return worker.release(input, controlledEffects(installationId, runtime)); },
    async releaseRecovery(input, runtime) {
      const { attempts, ...scope } = z.object({ ownerId: z.string(), jobId: z.uuid(), generation: z.int(), workerId: z.uuid(), attempts: z.array(runtimeAttempt) }).parse(input);
      const execution = await store.transaction(db => new JobExecutions().get(db, { ownerId: scope.ownerId, jobId: scope.jobId }));
      if (!execution) throw new Error("Missing controlled execution");
      const effects = controlledCleanup({ installationId, ...scope, adoptionId: execution.adoptionId, attempts, kind: "terminated" });
      return worker.releaseRecovery({ ...scope, effects }, controlledEffects(installationId, runtime));
    } }));
}
