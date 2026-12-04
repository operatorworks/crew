import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { brokerAdoption, brokerTarget, brokerAttemptScope, brokerRegistryIdentity, brokerWorkspaceScope, brokerWorkspacePreparation } from "./job-broker-contract.ts";
import { BrokerState, BrokerStateRefused } from "./job-broker-state.ts";
import { BrokerProcesses } from "./job-broker-processes.ts";
import { BrokerDispatch, type BrokerDispatchOptions } from "./job-broker-dispatch.ts";

export class BrokerCleanupRefused extends BrokerStateRefused {
  readonly failures: readonly unknown[];
  constructor(failures: readonly unknown[]) {
    super("broker_recovery_required"); this.name = "BrokerCleanupRefused"; this.failures = failures;
  }
}
const hold = () => new BrokerStateRefused("broker_recovery_required");

/** Root physical supervision. The retained registry and complete kernel
 * inventory must agree; neither is permission to launch or repeat an effect. */
export class BrokerSupervision {
  protected readonly options: { state: BrokerState; processes: BrokerProcesses };
  constructor(options: { state: BrokerState; processes: BrokerProcesses }) { this.options = options; }

  async inventory() {
    const { state, processes } = this.options, registry = await state.snapshot(), scopes = await processes.inventory();
    if (canonicalDigest(registry) !== canonicalDigest(await state.snapshot())) throw hold();
    const orphanedScopes = scopes.filter(scope => !registry.attempts.some(attempt => attempt.attemptId === scope.attemptId));
    const changedScopes = scopes.filter(scope => {
      const attempt = registry.attempts.find(attempt => attempt.attemptId === scope.attemptId);
      const original = attempt && brokerAttemptScope(attempt);
      return original && original.cgroupInode !== scope.cgroupInode;
    });
    return { registry, scopes, orphanedScopes, changedScopes };
  }

  async adopt(input: unknown) {
    const value = brokerAdoption.parse(input), coverage = await this.inventory();
    if (coverage.orphanedScopes.length || coverage.changedScopes.length) throw hold();
    const prior = coverage.registry.jobs.find(job => job.jobId === value.jobId);
    if (prior?.generation === value.previousGeneration + 1 && prior.adoptionId === value.adoptionId) {
      if (prior.phase !== "active") throw hold();
    } else {
      for (const attempt of coverage.registry.attempts.filter(attempt => attempt.jobId === value.jobId)) {
        if (attempt.phase.kind !== "retired") throw hold();
        await this.options.processes.proveDeath(attempt.phase.handle);
      }
    }
    const generation = await this.options.state.adopt(value);
    const saved = (await this.options.state.snapshot()).jobs.find(job => job.jobId === value.jobId);
    if (!saved || saved.generation !== generation || saved.phase !== "active" || saved.adoptionId !== value.adoptionId) throw hold();
    return generation;
  }
  status(input: unknown) { return this.options.state.status(brokerTarget.parse(input)); }

  async acknowledge(input: unknown) {
    const value = brokerTarget.extend({ resultDigest: z.string().regex(/^[a-f0-9]{64}$/) }).parse(input);
    const target = brokerTarget.strip().parse(value), attempt = await this.options.state.status(target);
    if (attempt.phase.kind !== "completed" && attempt.phase.kind !== "retired") throw hold();
    await this.options.processes.proveDeath(attempt.phase.handle);
    return this.options.state.acknowledge(target, value.resultDigest);
  }

  async terminate(input: unknown) {
    const value = effectScope.parse(input), { state, processes } = this.options;
    // Seal and retain uncertainty before any external operation. One bad scope
    // must not prevent termination of the remaining independently owned scopes.
    const attempts = await state.beginTermination(value), failures: unknown[] = [];
    for (const attempt of attempts) {
      try {
        const target = brokerTarget.strip().parse(attempt), phase = attempt.phase;
        if (phase.kind === "completed" || phase.kind === "retired") {
          await processes.proveDeath(phase.handle); continue;
        }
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
      } catch (error) { failures.push(error); }
    }
    try {
      const coverage = await this.inventory();
      if (coverage.orphanedScopes.length || coverage.changedScopes.length || coverage.scopes.some(scope =>
        coverage.registry.attempts.some(attempt => attempt.jobId === value.jobId && attempt.attemptId === scope.attemptId) &&
        (scope.populated || scope.pids.length))) throw hold();
    } catch (error) { failures.push(error); }
    if (failures.length) throw new BrokerCleanupRefused(failures);
    return (await state.snapshot()).attempts.filter(attempt => attempt.jobId === value.jobId);
  }

  async quiesce(input: unknown) {
    const value = effectScope.parse(input);
    await this.terminate(value);
    await this.options.state.quiesce(value);
    return this.inventory();
  }
}

/** The production backend always supplies SQL admission, selected credentials,
 * immutable candidate storage and the allocator alongside physical supervision. */
export class JobBroker extends BrokerSupervision {
  private readonly execution: BrokerDispatch;
  private readonly workspaces: BrokerDispatchOptions["workspaces"];
  private readonly credentialIdentity: Pick<BrokerDispatchOptions["configuration"], "credentialUid" | "credentialGid">;
  private readonly preparations = new Map<string, { scope: z.infer<typeof brokerWorkspaceScope>; work: Promise<z.infer<typeof brokerWorkspacePreparation>> }>();
  private closing: Promise<void> | null = null;
  constructor(options: BrokerDispatchOptions) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    super(options); this.execution = new BrokerDispatch(options); this.workspaces = options.workspaces;
    this.credentialIdentity = { credentialUid: options.configuration.credentialUid, credentialGid: options.configuration.credentialGid };
  }
  async preflight() {
    await this.execution.preflight();
    const coverage = await this.inventory();
    if (coverage.orphanedScopes.length || coverage.changedScopes.length) throw hold();
  }
  dispatch(input: unknown) { return this.execution.dispatch(input); }
  prepareWorkspace(input: unknown) {
    if (this.closing) return Promise.reject(hold());
    const scope = brokerWorkspaceScope.parse(input), prior = this.preparations.get(scope.jobId);
    if (prior) return canonicalDigest(prior.scope) === canonicalDigest(scope) ? prior.work : Promise.reject(hold());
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
  override async adopt(input: unknown) {
    if (this.closing) throw hold();
    const value = brokerAdoption.parse(input); await this.execution.settle(value); if (this.closing) throw hold(); return super.adopt(value);
  }
  override async inventory() { return { ...await super.inventory(), inflight: this.execution.inventory(), preparations: [...this.preparations.values()].map(preparation => preparation.scope) }; }
  override async acknowledge(input: unknown) {
    const target = brokerTarget.extend({ resultDigest: z.string().regex(/^[a-f0-9]{64}$/) }).parse(input);
    await this.execution.settle(target, target.attemptId); return super.acknowledge(input);
  }
  override async terminate(input: unknown) {
    const scope = effectScope.parse(input), failures: unknown[] = [];
    const preparation = this.preparations.get(scope.jobId);
    try { await this.execution.seal(scope); } catch (error) { failures.push(error); }
    const results = await Promise.allSettled([super.terminate(scope), this.execution.settle(scope)]);
    failures.push(...results.flatMap(result => result.status === "rejected" ? [result.reason] : []));
    if (preparation) await Promise.allSettled([preparation.work]);
    if (failures.length) throw new BrokerCleanupRefused(failures);
    return (await this.options.state.snapshot()).attempts.filter(attempt => attempt.jobId === scope.jobId);
  }
  shutdown() {
    if (this.closing) return this.closing;
    this.execution.stopAdmission();
    this.closing = (async () => {
      const failures: unknown[] = [];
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
      try { await this.execution.settleAll(); } catch (error) { failures.push(error); }
      try {
        const coverage = await this.inventory();
        if (coverage.orphanedScopes.length || coverage.changedScopes.length || coverage.scopes.some(scope => scope.populated || scope.pids.length)) throw hold();
      } catch (error) { failures.push(error); }
      if (failures.length) throw new BrokerCleanupRefused(failures);
    })();
    return this.closing;
  }
}
