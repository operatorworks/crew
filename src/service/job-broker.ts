import type { JobHistory } from "./job-restored-history-contract.ts";
import { sourceOperationTarget } from "./job-operation-observation-contract.ts";
import { brokerPublicationGrantRequest } from "./job-publication-grant-contract.ts";
import { z } from "zod";
import { BrokerPublicationScopes } from "./job-broker-publication-scopes.ts";
import { randomUUID } from "node:crypto";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { brokerAdoption, brokerTarget, brokerOwnedPhysicalScopes, brokerRegistryIdentity, brokerWorkspaceScope, brokerWorkspacePreparation, type BrokerAttempt } from "./job-broker-contract.ts";
import { BrokerState, BrokerStateRefused } from "./job-broker-state.ts";
import { BrokerProcesses, BrokerProcessCleanupFailed } from "./job-broker-processes.ts";
import { BrokerDispatch, type BrokerDispatchOptions } from "./job-broker-dispatch.ts";
import { BrokerReadDispatch } from "./job-broker-read-dispatch.ts";
import { BrokerReadRetirement } from "./job-broker-read-retirement.ts";
import { brokerArtifactRead, brokerArtifactSelection, brokerArtifactMatchesAttempt } from "./job-broker-artifact-contract.ts";
import { brokerArtifactBytes } from "./job-broker-artifacts.ts";
import { brokerCandidateRead, candidateSourceBytes } from "./job-candidate-stream.ts";
import { publicationReadPermission, pushReadPermissionTarget, pushReadTarget } from "./job-publication-readback-contract.ts";
import { brokerAcknowledgment } from "./job-broker-api-contract.ts";
import { brokerPushReadTerminal, type BrokerPushReadProbe } from "./job-broker-read-state-contract.ts";
import { BrokerSettlement } from "./job-broker-settlement.ts";
import { BrokerSources } from "./job-broker-sources.ts";
import { BrokerCalls } from "./job-broker-calls.ts";
import { BrokerWatchDispatch } from "./job-watch-dispatch.ts";
import { brokerWatchTarget,brokerWatchCallScope } from "./job-watch-broker-contract.ts";
import type { brokerWatchCoverageEntry } from "./job-watch-api-contract.ts";

export class BrokerCleanupRefused extends BrokerStateRefused {
  readonly failures: readonly unknown[];
  constructor(failures: readonly unknown[]) {
    super("broker_recovery_required"); this.name = "BrokerCleanupRefused"; this.failures = failures;
  }
  diagnostic(): Array<{ origins: string[] }> {
    const describe = (value: unknown, depth: number): Array<{ origins: string[] }> => {
      if (value instanceof BrokerCleanupRefused && depth < 3)
        return value.failures.slice(0, 16).flatMap(failure => describe(failure, depth + 1)).slice(0, 16);
      if (!(value instanceof Error) || typeof value.stack !== "string") return [{ origins: [] }];
      const header = Error.prototype.toString.call(value) + "\n";
      if (!value.stack.startsWith(header)) return [{ origins: [] }];
      const origins = value.stack.slice(header.length).split("\n").flatMap(frame => {
        const match = /^\s+at .*(?:[/(])?(src\/service\/[A-Za-z0-9._-]+\.ts):(\d+):\d+\)?$/.exec(frame);
        return match ? [`${match[1]}:${match[2]}`] : [];
      }).slice(0, 3);
      return [{ origins }];
    };
    return describe(this, 0);
  }
}
const hold = () => new BrokerStateRefused("broker_recovery_required");
type SupervisedPhysical = { kind: "original"; value: BrokerAttempt } | { kind: "read"; value: BrokerPushReadProbe };

/** Root physical supervision. The retained registry and complete kernel
 * inventory must agree; neither is permission to launch or repeat an effect. */
export class BrokerSupervision {
  protected readonly options: { state: BrokerState; processes: BrokerProcesses };
  protected readonly settlement: BrokerSettlement;
  protected readonly sources = new BrokerSources();
  protected readonly calls = new BrokerCalls();
  constructor(options: { state: BrokerState; processes: BrokerProcesses }) { this.options = options; this.settlement = new BrokerSettlement(options); }

  inventory() { return this.calls.run(null, () => this.captureCoverage()); }
  protected async watchCoverage():Promise<Array<z.infer<typeof brokerWatchCoverageEntry>>>{return [];}
  protected async captureCoverage() {
    const { state, processes } = this.options;
    for(let scan=0;scan<2;scan++){
      const watchReads=await this.watchCoverage();
      const {registry,scopes}=await state.observePhysicalInventory(() => processes.inventory());
      if(canonicalDigest(watchReads)===canonicalDigest(await this.watchCoverage()))
        return this.comparePhysicalScopes(registry,scopes,watchReads);
    }
    throw hold();
  }
  private comparePhysicalScopes(registry:Awaited<ReturnType<BrokerState["observePhysicalInventory"]>>["registry"],
    scopes:Awaited<ReturnType<BrokerProcesses["inventory"]>>,watchReads:Awaited<ReturnType<BrokerSupervision["watchCoverage"]>>) {
    const owned = brokerOwnedPhysicalScopes(registry);
    const orphanedScopes = scopes.filter(scope => !owned.some(record => record.attemptId === scope.attemptId) && !watchReads.some(read=>read.target.readId===scope.attemptId));
    const changedScopes = scopes.filter(scope => {
      const original = owned.find(record => record.attemptId === scope.attemptId)?.physical;
      const watch=watchReads.find(read=>read.target.readId===scope.attemptId);
      return original && original.cgroupInode !== scope.cgroupInode || watch &&
        (watch.removed || watch.phase==="reserved" || watch.physical!==null && watch.physical.cgroupInode!==scope.cgroupInode);
    });
    return { registry, scopes, orphanedScopes, changedScopes,...(watchReads.length?{watchReads}:{}) };
  }

  adopt(input: unknown) {
    const value = brokerAdoption.parse(input);
    return this.calls.run({ jobId: value.jobId, generation: value.previousGeneration + 1 }, () => this.adoptAdmitted(value));
  }
  protected async adoptAdmitted(value: z.infer<typeof brokerAdoption>) {
    if("version" in value)throw hold();
    const coverage = await this.captureCoverage();
    if (coverage.orphanedScopes.length || coverage.changedScopes.length) throw hold();
    const prior = coverage.registry.jobs.find(job => job.jobId === value.jobId);
    for (const attempt of coverage.registry.attempts.filter(attempt => attempt.jobId === value.jobId)) {
      if (attempt.phase.kind === "retired") await this.settlement.verify({ target: brokerTarget.strip().parse(attempt), purpose: "control" });
      for (const probe of attempt.reads ?? []) if (probe.physical?.kind === "removed") await this.options.processes.proveReadRemoval(probe);
    }
    if (prior?.generation === value.previousGeneration + 1 && prior.adoptionId === value.adoptionId) {
      if (prior.phase !== "active") throw hold();
    } else {
      for (const attempt of coverage.registry.attempts.filter(attempt => attempt.jobId === value.jobId)) {
        if (attempt.phase.kind !== "retired") throw hold();
      }
      for (const record of brokerOwnedPhysicalScopes(coverage.registry).filter(record => record.owner.jobId === value.jobId && record.kind === "push_read")) {
        if (record.unproven || record.cleanupPending || !record.physical) throw hold();
        if ("supervisor" in record.physical) await this.options.processes.proveDeath(record.physical);
        else await this.options.processes.proveDiscoveredDeath(record.physical);
      }
    }
    const generation = await this.options.state.adopt(value);
    const saved = (await this.options.state.snapshot()).jobs.find(job => job.jobId === value.jobId);
    if (!saved || saved.generation !== generation || saved.phase !== "active" || saved.adoptionId !== value.adoptionId) throw hold();
    return generation;
  }
  status(input: unknown) {
    const target = brokerTarget.parse(input);
    return this.calls.run(effectScope.strip().parse(target), () => this.options.state.status(target));
  }

  acknowledge(input: unknown) {
    const value = brokerAcknowledgment.parse(input);
    return this.calls.run(effectScope.strip().parse(value), () => this.acknowledgeAdmitted(value));
  }
  protected async acknowledgeAdmitted(input: z.infer<typeof brokerAcknowledgment>) {
    const value = brokerTarget.extend({ resultDigest: z.string().regex(/^[a-f0-9]{64}$/) }).parse(input);
    const target = brokerTarget.strip().parse(value), attempt = await this.options.state.status(target);
    if (attempt.phase.kind !== "completed" && attempt.phase.kind !== "retired") throw hold();
    await this.settlement.verify({ target, purpose: "replay" });
    return this.options.state.acknowledge(target, value.resultDigest);
  }

  protected async terminateKnown(input: unknown) {
    const value = effectScope.parse(input), { state, processes } = this.options;
    // Seal and retain uncertainty before any external operation. One bad scope
    // must not prevent termination of the remaining independently owned scopes.
    const attempts = await state.beginTermination(value), failures: unknown[] = [];
    const work: SupervisedPhysical[] = [];
    for (const attempt of attempts) {
      work.push({ kind: "original", value: attempt });
      for (const probe of attempt.reads ?? []) work.push({ kind: "read", value: probe });
    }
    // Recovered live scopes have no dispatcher task to kill them. Settle all
    // uncertain scopes before any completed scope can wait on cold history.
    const priority = (item: SupervisedPhysical) => {
      const phase = item.value.phase;
      if (phase.kind !== "uncertain" || item.kind === "read" && item.value.physical) return 2;
      return "handle" in phase.launch || phase.launch.kind === "scoped" ? 0 : 1;
    };
    work.sort((a, b) => priority(a) - priority(b));
    for (const item of work) {
      try {
        if (item.kind === "original") {
          const attempt = item.value;
          const target = brokerTarget.strip().parse(attempt), phase = attempt.phase;
          if (phase.kind === "completed" || phase.kind === "retired") {
            const observation = await state.lookupTarget(target);
            if (observation.kind === "retained" || observation.kind === "archived") await this.settlement.verify({ target, purpose: "control" });
            // A registered retirement may still finish publication. The final
            // control check after owner settlement must reject any pending stage.
          } else {
            if (phase.kind !== "uncertain") throw hold();
            const launch = phase.launch;
            if ("handle" in launch) {
              const death = await processes.terminate(launch.handle);
              if (!phase.death) await state.recordDeath(target, death);
            } else {
              let scope;
              if (launch.kind === "scoped") scope = launch.scope;
              else {
                const found = (await processes.inventory()).find(scope => scope.attemptId === attempt.attemptId);
                // A missing or still-empty scope can precede native attachment.
                // Without a retained launch actor it cannot prove launch death.
                if (!found || !found.populated || !found.pids.length) throw hold();
                scope = await processes.discoverScope({ attemptId: found.attemptId, cgroupInode: found.cgroupInode });
                await state.retainDiscoveredScope(target, scope);
              }
              const death = await processes.terminateDiscovered(scope);
              if (!phase.death) await state.recordDeath(target, death);
            }
          }
        } else {
          const probe = item.value;
          if (probe.physical?.kind === "removed") { await processes.proveReadRemoval(probe); continue; }
          if (probe.physical?.kind === "removing") continue;
          const target = pushReadPermissionTarget(probe.permission), phase = probe.phase;
          if (phase.kind === "completed") { await processes.proveDeath(phase.receipt.handle); continue; }
          if (phase.kind === "never_launched") {
            if ((await processes.inventory()).some(scope => scope.attemptId === probe.permission.probeId)) throw hold();
            continue;
          }
          if (phase.kind !== "uncertain") throw hold();
          const launch = phase.launch;
          if (launch.kind === "not_started") {
            if ((await processes.inventory()).some(scope => scope.attemptId === probe.permission.probeId)) throw hold();
            continue;
          }
          if ("handle" in launch) {
            const death = await processes.terminate(launch.handle);
            if (!phase.death) await state.recordReadDeath(target, death);
          } else {
            let scope;
            if (launch.kind === "scoped") scope = launch.scope;
            else {
              const found = (await processes.inventory()).find(scope => scope.attemptId === probe.permission.probeId);
              if (!found || !found.populated || !found.pids.length) throw hold();
              scope = await processes.discoverScope({ attemptId: found.attemptId, cgroupInode: found.cgroupInode });
              await state.retainReadDiscoveredScope(target, scope);
            }
            const death = await processes.terminateDiscovered(scope);
            if (!phase.death) await state.recordReadDeath(target, death);
          }
        }
      } catch (error) { failures.push(error); }
    }
    try {
      const coverage = await this.captureCoverage();
      if (coverage.orphanedScopes.length || coverage.changedScopes.length || coverage.scopes.some(scope =>
        brokerOwnedPhysicalScopes(coverage.registry).some(record => record.owner.jobId === value.jobId && record.attemptId === scope.attemptId) &&
        (scope.populated || scope.pids.length))) throw hold();
    } catch (error) { failures.push(error); }
    if (failures.length) throw new BrokerCleanupRefused(failures);
    return (await state.snapshot()).attempts.filter(attempt => attempt.jobId === value.jobId);
  }

  async terminate(input: unknown) {
    const attempts = await this.terminateKnown(input);
    for (const attempt of attempts) if (attempt.phase.kind === "completed" || attempt.phase.kind === "retired") {
      await this.settlement.verify({ target: brokerTarget.strip().parse(attempt), purpose: "control" });
    }
    if (attempts.some(attempt => attempt.reads?.some(probe => probe.physical?.kind === "removing"))) throw hold();
    return attempts;
  }

  async quiesce(input: unknown) {
    const value = effectScope.parse(input);
    await this.terminate(value);
    await this.options.state.quiesce(value);
    return this.captureCoverage();
  }
}

/** The production backend always supplies SQL admission, selected credentials,
 * immutable candidate storage and the allocator alongside physical supervision. */
export class JobBroker extends BrokerSupervision {
  private readonly history: JobHistory;
  private readonly watch:BrokerWatchDispatch;
  private readonly execution: BrokerDispatch;
  private readonly remote: BrokerReadDispatch;
  private readonly retirement: BrokerReadRetirement;
  private readonly starts: BrokerDispatchOptions["starts"];
  private readonly workspaces: BrokerDispatchOptions["workspaces"];
  private readonly candidates: BrokerDispatchOptions["candidates"];
  private readonly credentialIdentity: Pick<BrokerDispatchOptions["configuration"], "credentialUid" | "credentialGid">;
  private readonly publicationScopes: BrokerPublicationScopes;
  private readonly preparations = new Map<string, { scope: z.infer<typeof brokerWorkspaceScope>; work: Promise<z.infer<typeof brokerWorkspacePreparation>> }>();
  private readonly artifactReads = new Map<string, { scope: z.infer<typeof brokerWorkspaceScope>; cancellation: AbortController; work: Promise<void>; cleanupFailed: boolean }>();
  private readonly artifactSeals = new Map<string, number>();
  private closing: Promise<void> | null = null;
  constructor(options: BrokerDispatchOptions & { history: JobHistory }) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    super(options); this.execution = new BrokerDispatch(options, this.sources, this.calls); this.remote = new BrokerReadDispatch(options, this.calls); this.workspaces = options.workspaces; this.candidates = options.candidates;
    this.starts = options.starts; this.history = options.history;
    this.publicationScopes = new BrokerPublicationScopes({ ...options, sources: this.sources, coverage: () => this.captureCoverage(),
      verifyOriginal: async target => (await this.settlement.verify({target,purpose:"control"})).attempt,
      verifyPublicationOriginal:async target=>(await this.settlement.verify({target,purpose:"publication"})).attempt });
    this.retirement = new BrokerReadRetirement({ ...options, dispatch: this.remote, cgroupRoot: options.configuration.cgroupRoot });
    this.watch=new BrokerWatchDispatch(options,this.calls);
    this.credentialIdentity = { credentialUid: options.configuration.credentialUid, credentialGid: options.configuration.credentialGid };
  }
  async preflight() {
    await this.watch.preflight();
    await this.retirement.resumeExisting();
    await this.execution.preflight();
    await this.remote.preflight();
    const coverage = await this.captureCoverage();
    if (coverage.orphanedScopes.length || coverage.changedScopes.length) throw hold();
  }
  startMaintenance() { this.retirement.startMaintenance(); }
  dispatch(input: unknown) { return this.execution.dispatch(input); }
  watchDispatch(input:unknown){const target=brokerWatchTarget.parse(input);return this.calls.run(brokerWatchCallScope.strip().parse({...target,kind:"watch"}),()=>this.watch.dispatch(target));}
  historyOperation(input: unknown) {
    const target = sourceOperationTarget.parse(input);
    return this.calls.run(effectScope.strip().parse(target.input), () => this.history.operation(target));
  }
  watchStatus(input:unknown){const target=brokerWatchTarget.parse(input);return this.calls.run(brokerWatchCallScope.strip().parse({...target,kind:"watch"}),()=>this.watch.status(target));}
  watchRetire(input:unknown){const target=brokerWatchTarget.parse(input);return this.calls.run(brokerWatchCallScope.strip().parse({...target,kind:"watch"}),()=>this.watch.retire(target));}
  watchCancel(input:unknown){return this.watch.cancel(brokerWatchTarget.parse(input));}
  protected override watchCoverage(){return this.watch.coverage();}
  readDispatch(input: unknown) {
    const permission = publicationReadPermission.parse(input);
    return this.calls.run(effectScope.strip().parse(permission.original), () => this.readDispatchAdmitted(permission));
  }
  private async readDispatchAdmitted(permission: z.infer<typeof publicationReadPermission>) {
    if (this.closing) throw hold();
    const target = pushReadPermissionTarget(permission);
    const replay = await this.options.state.lookupRead(permission);
    if (replay && brokerPushReadTerminal(replay)) {
      if (replay.physical?.kind === "removing" || this.retirement.pending(target)) throw hold();
      if (replay.physical?.kind === "removed") await this.options.processes.proveReadRemoval(replay);
      if (canonicalDigest(await this.options.state.lookupRead(permission)) !== canonicalDigest(replay)) throw hold();
      return replay;
    }
    const pending = this.retirement.pending(target); if (pending) await pending;
    await this.retirement.drainBefore(target);
    return this.retirement.control(target.original.jobId, async () => {
      if (this.closing) throw hold();
      const attempt = await this.options.state.status(target.original), retained = attempt.reads?.find(probe => probe.permission.probeId === target.probeId);
      if (attempt.reads?.some(probe => probe.permission.probeId !== target.probeId && probe.physical?.kind !== "removed" && probe.phase.kind !== "never_launched")) throw hold();
      if (retained && canonicalDigest(retained.permission) !== canonicalDigest(permission)) throw new BrokerStateRefused("broker_conflict");
      if (retained?.physical) {
        if (retained.physical.kind !== "removed") throw hold();
        await this.options.processes.proveReadRemoval(retained); return retained;
      }
      return this.remote.dispatch(permission);
    });
  }
  readStatus(input: unknown) {
    const target = pushReadTarget.parse(input);
    return this.calls.run(effectScope.strip().parse(target.original), () => this.readStatusAdmitted(target));
  }
  private async readStatusAdmitted(target: z.infer<typeof pushReadTarget>) {
    const before = this.retirement.pending(target);
    const observed = await this.remote.status(target);
    return { ...observed, settled: observed.settled && !before && !this.retirement.pending(target) && observed.probe.physical?.kind !== "removing" };
  }
  authorizePublication(input:unknown) {
    const request=brokerPublicationGrantRequest.parse(input);
    if(this.closing)return Promise.reject(hold());
    return this.calls.run(effectScope.strip().parse(request.original),()=>
      this.retirement.control(request.original.jobId,()=>this.publicationScopes.grant(request)));
  }
  inspectPublicationScope(input: unknown) {
    const target = brokerTarget.parse(input);
    return this.calls.run(effectScope.strip().parse(target), () =>
      this.retirement.control(target.jobId, () => this.publicationScopes.inspect(target)));
  }
  readRetire(input: unknown) { if (this.closing) return Promise.reject(hold()); return this.retirement.retire(input); }
  readCandidate(input: unknown, destination: Writable, hooks: { ready(): void; verified(): void }, signal: AbortSignal) {
    const read = brokerCandidateRead.parse(input);
    if (this.closing || (this.artifactSeals.get(read.scope.jobId) ?? 0) >= read.scope.generation) return Promise.reject(hold());
    if (this.artifactReads.size >= 32) return Promise.reject(new BrokerStateRefused("broker_capacity"));
    const readId = randomUUID(), cancellation = new AbortController(), combined = AbortSignal.any([signal, cancellation.signal]);
    let ticket: ReturnType<BrokerSources["external"]>;
    try { ticket = this.sources.external({ scope: read.scope, originals: [], signal: combined }); }
    catch (error) { return Promise.reject(error); }
    const active = async () => {
      combined.throwIfAborted();
      if (this.closing || (this.artifactSeals.get(read.scope.jobId) ?? 0) >= read.scope.generation) throw hold();
      const registry = await this.options.state.snapshot(), authority = registry.jobs.find(job => job.jobId === read.scope.jobId);
      if (canonicalDigest(brokerRegistryIdentity.strip().parse(registry)) !== canonicalDigest(read.expectedIdentity) || !authority || authority.phase !== "active" ||
          canonicalDigest(brokerWorkspaceScope.strip().parse(authority)) !== canonicalDigest(read.scope)) throw hold();
    };
    const task = { scope: read.scope, cancellation, cleanupFailed: false, work: Promise.resolve() };
    const broker = this;
    const bytes = (async function* () {
      await active(); const source = await broker.candidates.open(read.candidate, combined);
      try { await active(); hooks.ready(); yield* candidateSourceBytes(source, combined); }
      finally { try { await source.close(); } catch (error) { task.cleanupFailed = true; throw error; } }
      await active(); hooks.verified();
    })();
    task.work = Promise.resolve().then(async () => {
      try { await ticket.ready; await pipeline(Readable.from(bytes, { objectMode: false, highWaterMark: 65536 }), destination, { signal: combined }); }
      finally { ticket.finish(!task.cleanupFailed); }
    });
    this.artifactReads.set(readId, task);
    void task.work.then(() => this.artifactReads.delete(readId), () => { if (!task.cleanupFailed) this.artifactReads.delete(readId); });
    return task.work.then(() => read.candidate);
  }
  readArtifact(input: unknown, destination: Writable, hooks: { ready(): void; verified(): void }, signal: AbortSignal) {
    const read = brokerArtifactRead.parse(input), descriptor = brokerArtifactSelection(read);
    if (this.closing || (this.artifactSeals.get(read.scope.jobId) ?? 0) >= read.scope.generation) return Promise.reject(hold());
    if (this.artifactReads.size >= 32) return Promise.reject(new BrokerStateRefused("broker_capacity"));
    const readId = randomUUID(), cancellation = new AbortController(), combined = AbortSignal.any([signal, cancellation.signal]);
    let ticket: ReturnType<BrokerSources["external"]>;
    try { ticket = this.sources.external({ scope: read.scope, originals: [read.completion.target], signal: combined }); }
    catch (error) { return Promise.reject(error); }
    const authority = async () => {
      combined.throwIfAborted();
      if (this.closing || (this.artifactSeals.get(read.scope.jobId) ?? 0) >= read.scope.generation) throw hold();
      const registry = await this.options.state.snapshot(), authority = registry.jobs.find(job => job.jobId === read.scope.jobId);
      if (canonicalDigest(brokerRegistryIdentity.strip().parse(registry)) !== canonicalDigest(read.expectedIdentity) || !authority || authority.phase !== "active" ||
          canonicalDigest(brokerWorkspaceScope.strip().parse(authority)) !== canonicalDigest(read.scope)) throw hold();
    };
    const active = async () => {
      await authority();
      const verified = await this.settlement.verify({ target: read.completion.target, purpose: "source" }).catch(error => {
        if (error instanceof BrokerProcessCleanupFailed) task.cleanupFailed = true; throw error;
      });
      await authority();
      if (!brokerArtifactMatchesAttempt(read, verified.attempt)) throw hold();
      return verified.attempt;
    };
    const task = { scope: read.scope, cancellation, cleanupFailed: false, work: Promise.resolve() };
    task.work = Promise.resolve().then(async () => { try {
      await ticket.ready;
      const attempt = await active(), lease = await this.workspaces.inspectBroker(read.scope.jobId);
      if (canonicalDigest(lease) !== attempt.prepared.workspaceLeaseDigest || lease.credentialUid !== this.credentialIdentity.credentialUid ||
          lease.credentialGid !== this.credentialIdentity.credentialGid || read.completion.evidence.backend !== "broker") throw hold();
      await active();
      const bytes = brokerArtifactBytes({ lease, descriptor, signal: combined, ready: hooks.ready, verified: hooks.verified,
        verifyAuthority: async () => { await active(); }, cleanupFailed: () => { task.cleanupFailed = true; } });
      await pipeline(Readable.from(bytes, { objectMode: false, highWaterMark: 65536 }), destination, { signal: combined });
    } finally { ticket.finish(!task.cleanupFailed); } });
    // Registration precedes the first asynchronous check, so Stop covers even
    // an allocator inspection or a source open that has not returned yet.
    this.artifactReads.set(readId, task);
    void task.work.then(() => this.artifactReads.delete(readId), () => { if (!task.cleanupFailed) this.artifactReads.delete(readId); });
    return task.work.then(() => descriptor);
  }
  private stopArtifactReads(scope: { jobId: string; generation: number }) {
    this.artifactSeals.set(scope.jobId, Math.max(this.artifactSeals.get(scope.jobId) ?? 0, scope.generation));
    const tasks = [...this.artifactReads.values()].filter(task => task.scope.jobId === scope.jobId && task.scope.generation <= scope.generation);
    for (const task of tasks) task.cancellation.abort();
    return Promise.allSettled(tasks.map(task => task.work)).then(() => {
      if (tasks.some(task => task.cleanupFailed)) throw hold();
    });
  }
  prepareWorkspace(input: unknown) {
    if (this.closing) return Promise.reject(hold());
    const scope = brokerWorkspaceScope.parse(input), prior = this.preparations.get(scope.jobId);
    if (prior) return canonicalDigest(prior.scope) === canonicalDigest(scope) ? prior.work : Promise.reject(hold());
    if (this.preparations.size >= 1024) return Promise.reject(new BrokerStateRefused("broker_capacity"));
    const active = async () => {
      if (this.closing) throw hold();
      const registry = await this.options.state.snapshot(), authority = registry.jobs.find(job => job.jobId === scope.jobId);
      if (!authority || authority.phase !== "active" || canonicalDigest(brokerWorkspaceScope.strip().parse(authority)) !== canonicalDigest(scope)) throw hold();
      return brokerRegistryIdentity.strip().parse(registry);
    };
    const work = Promise.resolve().then(async () => {
      const identity = await active(), lease = await this.workspaces.allocateBroker(scope.jobId);
      if (lease.credentialUid !== this.credentialIdentity.credentialUid || lease.credentialGid !== this.credentialIdentity.credentialGid ||
          canonicalDigest(await active()) !== canonicalDigest(identity)) throw hold();
      return brokerWorkspacePreparation.parse({ version: 1, ...scope, identity, workspaceLeaseDigest: canonicalDigest(lease), preparedAt: new Date().toISOString() });
    });
    this.preparations.set(scope.jobId, { scope, work });
    const remove = () => { if (this.preparations.get(scope.jobId)?.work === work) this.preparations.delete(scope.jobId); };
    void work.then(remove, remove); return work;
  }
  protected override async adoptAdmitted(value: z.infer<typeof brokerAdoption>) {
    if (this.closing) throw hold();
    await this.stopArtifactReads({ jobId: value.jobId, generation: value.previousGeneration }); await this.execution.settle(value); await this.remote.settle(value);
    await this.retirement.resumeExisting(value); await this.retirement.settle(value);
    return this.retirement.control(value.jobId, async () => {
      if (this.closing) throw hold();
      const snapshot=await this.options.state.snapshot();
      if("version" in value || snapshot.attempts.some(attempt=>attempt.jobId===value.jobId && attempt.phase.kind==="uncertain"))
        return this.options.state.adoptVerifiedPublication(await this.publicationScopes.verifyAdoption(value));
      return super.adoptAdmitted(value);
    });
  }
  override inventory() { return this.calls.run(null, () => this.captureCoverage()); }
  protected override async captureCoverage() { return { ...await super.captureCoverage(), inflight: this.execution.inventory(), preparations: [...this.preparations.values()].map(preparation => preparation.scope),
    artifactReads: [...this.artifactReads].map(([readId, task]) => ({ readId, scope: task.scope, cleanupFailed: task.cleanupFailed })), remoteReads: this.remote.inventory(), readRetirements: this.retirement.inventory() }; }
  protected override async acknowledgeAdmitted(target: z.infer<typeof brokerAcknowledgment>) {
    await this.execution.settle(target, target.attemptId);
    await this.remote.settle(target);
    await this.retirement.settle(target);
    return this.retirement.control(target.jobId, async () => {
      if (!("completion" in target)) return super.acknowledgeAdmitted(target);
      const committed = await this.starts.inspectReconciledPush(brokerTarget.strip().parse(target));
      if (canonicalDigest(committed) !== canonicalDigest(target.completion)) throw hold();
      await this.settlement.verify({ target: committed.target, purpose: "replay" });
      const attempt = await this.options.state.status(committed.target), probe = attempt.reads?.find(probe => probe.permission.probeId === committed.evidence.read.permission.probeId);
      if (probe?.physical?.kind === "removed") {
        if (attempt.phase.kind !== "retired" || !attempt.phase.reconciliation || canonicalDigest(attempt.phase.reconciliation.retired.receipt.completion) !== canonicalDigest(committed)) throw hold();
        await this.options.processes.proveReadRemoval(probe);
      } else await this.options.processes.proveDeath(committed.evidence.read.handle);
      return this.options.state.acknowledgeReconciled(committed);
    });
  }
  override async terminate(input: unknown) {
    const scope = effectScope.parse(input), failures: unknown[] = [];
    const prior=(await this.options.state.snapshot()).jobs.find(job=>job.jobId===scope.jobId);
    if(prior && prior.generation<scope.generation) {
      // Only a committed live owner slot may advance a backend that never
      // adopted it. The transition seals the new generation, never activates it.
      const verified=await this.publicationScopes.verifyControl(scope,previous=>this.quiesce(previous));
      return this.options.state.sealPendingPublication(verified);
    }
    const remoteSeal = this.remote.seal(scope); void remoteSeal.catch(() => {});
    const readers = this.stopArtifactReads(scope); void readers.catch(() => {});
    const preparation = this.preparations.get(scope.jobId);
    const localSeal = this.execution.seal(scope); void localSeal.catch(() => {});
    const results = await Promise.allSettled([super.terminateKnown(scope), localSeal, this.execution.settle(scope), this.remote.settle(scope), remoteSeal, readers]);
    failures.push(...results.flatMap(result => result.status === "rejected" ? [result.reason] : []));
    if (preparation) await Promise.allSettled([preparation.work]);
    try {
      await this.retirement.resumeExisting(scope); await this.retirement.settle(scope);
      await this.retirement.control(scope.jobId, () => super.terminate(scope));
    } catch (error) { failures.push(error); }
    if (failures.length) {
      const error = new BrokerCleanupRefused(failures);
      console.error(JSON.stringify({ event: "crew.broker.cleanup_refused", ...scope, failures: error.diagnostic() }));
      throw error;
    }
    this.execution.releaseSeal(scope);
    this.remote.releaseSeal(scope);
    return (await this.options.state.snapshot()).attempts.filter(attempt => attempt.jobId === scope.jobId);
  }
  shutdown() {
    if (this.closing) return this.closing;
    this.execution.stopAdmission();
    this.watch.stopAdmission();
    this.remote.stopAdmission();
    this.retirement.stopMaintenance();
    const callsDrained = this.calls.close();
    this.closing = (async () => {
      const failures: unknown[] = [];
      try{await this.watch.shutdown();}catch(error){failures.push(error);}
      try {
        const registry = await this.options.state.snapshot();
        // Each termination checks the complete registry around kernel inventory.
        // Shutdown owns these writes, so finish one job before changing another.
        for (const job of registry.jobs) {
          try { await this.terminate({ jobId: job.jobId, generation: job.generation }); }
          catch (error) { failures.push(error); }
        }
      } catch (error) { failures.push(error); }
      this.execution.cancelAll();
      this.remote.cancelAll();
      try { await this.execution.settleAll(); } catch (error) { failures.push(error); }
      try { await this.remote.settle(); } catch (error) { failures.push(error); }
      try { await this.retirement.shutdown(); } catch (error) { failures.push(error); }
      await callsDrained;
      try {
        const coverage = await this.captureCoverage();
        if (coverage.orphanedScopes.length || coverage.changedScopes.length || coverage.artifactReads.length || coverage.remoteReads.length || coverage.scopes.some(scope => scope.populated || scope.pids.length)) throw hold();
      } catch (error) { failures.push(error); }
      if (failures.length) throw new BrokerCleanupRefused(failures);
    })();
    return this.closing;
  }
}
