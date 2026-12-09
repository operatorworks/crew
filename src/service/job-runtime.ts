import { containerExitEvidence, effectScope } from "./job-operation-contract.ts";
import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { JobDocker, type ContainerObservation } from "./job-docker.ts";
import { JobWorkspaces } from "./job-workspace-client.ts";
import { codingToolOutcome } from "./job-tools.ts";
import { workspaceSnapshotRequest, runtimeWorkspaceSnapshotReceipt } from "./job-workspace-snapshot-contract.ts";
import { RuntimeState, RuntimeRefused, runtimeAdoption, runtimeDispatch, runtimeTarget, runtimeTermination, runtimeAcknowledgment, runtimeLinkedScope, runtimeProgress, runtimeAttemptSettled, runtimeWorkspaceAttempt, type RuntimeAttempt, type RuntimeWorkspaceAttempt } from "./job-runtime-state.ts";
import { RuntimeCheckout } from "./job-runtime-checkout.ts";
import { RuntimeQualification } from "./job-runtime-qualification.ts";
import { runtimeQualificationDispatch } from "./job-qualification-contract.ts";
import { runtimeCheckoutDispatch } from "./job-runtime-checkout-contract.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import type { JobPhysicalStarts } from "./job-physical-start.ts";
import { runtimeContainerId, runtimeCoverage, runtimeCoverageHasNoJobWriters, runtimeUnrecognizedJobEndpoints } from "./job-runtime-api-contract.ts";
import { egressCoverage } from "./job-egress-coverage.ts";
import { candidateProxyControl, candidateProxyCapture, candidateControlReplyMatches, candidateCaptureReplyMatches } from "./job-candidate-lifecycle.ts";

export const jobNetworkLease = z.strictObject({ jobId: z.uuid(), name: z.string().regex(/^crew-job-[a-f0-9-]{36}$/),
  proxy: z.string().url().refine(value => /^http:\/\/[0-9.]+:8080$/.test(value)) });
export interface JobNetworks {
  readonly policyDigest: string;
  acquire(jobId: string): Promise<z.infer<typeof jobNetworkLease>>;
  release(jobId: string): Promise<void>;
  inventory(): Promise<z.infer<typeof egressCoverage>>;
}
type Options = { state: RuntimeState;
  docker: Pick<JobDocker, "config" | "managed" | "inspect" | "confirmEmpty" | "confirmProcessScope" | "commandProgress" | "create" | "start" | "stop" | "remove" | "logs">;
  workspaces: Pick<JobWorkspaces, "config" | "controlCandidates" | "provisionCandidates" | "allocate" | "capture" | "captureSelected" | "prepareCheckoutStage">; networks: JobNetworks;
  checkout: { kind: "disabled" } | { kind: "enabled"; qualification: "enabled" | "disabled"; broker: Pick<JobBrokerClient, "config" | "readArtifact" | "withCandidate" | "inventory">; starts: Pick<JobPhysicalStarts, "claim"> } };
type PolicyInput = { docker: JobDocker["config"]; workspaces: JobWorkspaces["config"]; networkPolicyDigest: string } &
  ({ version: 1 } | { version: 2 | 3; broker: JobBrokerClient["config"] });
export const runtimePolicyDigest = (input: PolicyInput) =>
  canonicalDigest({ ...input, limits: { memory: 2 * 1024 ** 3, cpus: 1, pids: 256, timeoutMs: 600000, termGraceMs: 5000, slots: 2 } });
const hold = () => new RuntimeRefused("runtime_recovery_required");
const containerOf = runtimeContainerId;
const completed = (attempt: RuntimeAttempt) => ["completed", "retired", "cancelled", "uncertain"].includes(attempt.phase.kind);

/** An execution-account service, never an agent callback. Physical identity and
 * start intent are durable before Docker can run repository code. A retry reads
 * the original attempt; it cannot manufacture a new container or repeat start. */
export class JobRuntime {
  private readonly options: Options;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private monitoring = false;
  private reported = new Set<string>();
  private readonly candidateCopies = new Map<string, z.infer<typeof candidateProxyCapture>>();
  private readonly workspaceCopies = new Map<string, z.infer<typeof workspaceSnapshotRequest>>();
  private readonly preparations = new Map<Promise<unknown>, string>();
  private readonly dispatching = new Set<string>();
  private readonly checkout: RuntimeCheckout | null;
  private readonly qualification: RuntimeQualification | null;
  private closing: Promise<void> | null = null;
  private shuttingDown: Promise<void> | null = null;
  constructor(options: Options) {
    this.options = options;
    const policy = { docker: options.docker.config, workspaces: options.workspaces.config, networkPolicyDigest: options.networks.policyDigest };
    if (options.state.snapshot().policyDigest !== runtimePolicyDigest(options.checkout.kind === "enabled" ? { ...policy,
      version: options.checkout.qualification === "enabled" ? 3 : 2, broker: options.checkout.broker.config } : { ...policy, version: 1 })) throw new RuntimeRefused("host_unqualified");
    this.checkout = options.checkout.kind === "enabled" ? new RuntimeCheckout({ ...options, ...options.checkout, beforeReserve: async jobId => {
      this.noCandidateCopy(jobId);
      const authority = options.state.snapshot().jobs.find(job => job.jobId === jobId); if (!authority || !runtimeCoverageHasNoJobWriters(await this.inventoryNow(), authority)) throw hold();
    } }) : null;
    this.qualification = options.checkout.kind === "enabled" && options.checkout.qualification === "enabled" ? new RuntimeQualification({ ...options, ...options.checkout,
      beforeReserve: async jobId => {
        this.noCandidateCopy(jobId);
        const authority = options.state.snapshot().jobs.find(job => job.jobId === jobId), coverage = await this.inventoryNow();
        if (!authority || !runtimeCoverageHasNoJobWriters(coverage, authority)) throw hold();
        return { coverageDigest: canonicalDigest(coverage) };
      } }) : null;
  }
  async preflight() {
    const { state, docker } = this.options, saved = state.snapshot();
    if (!this.checkout && saved.attempts.some(attempt => attempt.toolKind === "checkout_repository")) throw hold();
    if (!this.qualification && saved.attempts.some(attempt => attempt.toolKind === "qualify_candidate")) throw hold();
    for (const id of await docker.managed({ installationId: saved.installationId, role: "attempt" })) {
      const observation = await docker.inspect(id);
      if (!observation) throw hold();
      const attempt = saved.attempts.find(attempt => observation.Name === `/${attempt.containerName}`);
      if (!attempt) throw hold();
      if (runtimeAttemptSettled(attempt)) throw hold();
      this.verify(attempt, observation);
    }
    for (const job of state.snapshot().jobs) if (job.phase === "quiescing") await this.terminate({ jobId: job.jobId, generation: job.generation });
    if (!this.monitor) {
      this.monitor = setInterval(() => {
        if (this.monitoring) return;
        this.monitoring = true;
        void state.serial(async () => {
          for (const attempt of state.executing()) {
            try { await this.observe(attempt); this.reported.delete(attempt.attemptId); }
            catch (error) { this.report(attempt, error); }
          }
        }).catch(error => this.report(null, error)).finally(() => { this.monitoring = false; });
      }, 100);
      this.monitor.unref();
    }
  }
  close() {
    if (this.closing) return this.closing;
    if (this.monitor) clearInterval(this.monitor); this.monitor = undefined;
    this.checkout?.close();
    this.qualification?.close();
    this.closing = (async () => {
      await Promise.allSettled([...this.preparations.keys()]);
      await this.options.state.serial(async () => {});
    })();
    void this.closing.catch(error => this.report(null, error)); return this.closing;
  }
  /** Call after the private server has stopped admitting and joined handlers.
   * Process exit alone cannot stop containers owned by the separate user daemon. */
  shutdown() {
    return this.shuttingDown ??= (async () => {
      await this.close();
      const failures: unknown[] = [];
      for (const job of this.options.state.snapshot().jobs) {
        try {
          if (job.phase !== "quiesced") {
            await this.terminate({ jobId: job.jobId, generation: job.generation });
            await this.quiesce({ jobId: job.jobId, generation: job.generation });
          }
        } catch (error) { failures.push(error); }
      }
      const coverage = await this.inventory();
      if (coverage.registry.jobs.some(job => job.phase !== "quiesced") || coverage.containers.length ||
          coverage.orphanedContainerIds.length || coverage.changedContainerIds.length ||
          coverage.network.unverifiedResources.length || coverage.network.proxies.length || coverage.network.networks.length ||
          coverage.registry.network?.leases.length || runtimeUnrecognizedJobEndpoints(coverage).length ||
          this.candidateCopies.size || this.workspaceCopies.size) failures.push(hold());
      if (failures.length) throw new AggregateError(failures, "runtime_recovery_required");
    })();
  }
  provisionCandidates(input: unknown) { z.strictObject({}).parse(input); return this.options.workspaces.provisionCandidates(); }
  /** Transport only. These waits never occupy the runtime queue that must
   * terminate command containers. Root owns candidate state and its queue. */
  async candidateControl(input: unknown) {
    const request = candidateProxyControl.parse(input);
    if (canonicalDigest(await this.options.workspaces.provisionCandidates()) !== canonicalDigest(request.expectedIdentity)) throw hold();
    const reply = await this.options.workspaces.controlCandidates(request.input);
    if (canonicalDigest(reply.identity) !== canonicalDigest(request.expectedIdentity) || !candidateControlReplyMatches(request.input, reply)) throw hold();
    if (request.input.action === "seal") this.releaseCandidateFence(request.input.scope, reply);
    return reply;
  }
  private noCandidateCopy(jobId: string) { if (this.candidateCopies.has(jobId) || this.workspaceCopies.has(jobId)) throw hold(); }
  private preparing<T>(jobId: string, run: () => Promise<T>) {
    const result = Promise.resolve().then(run); this.preparations.set(result, jobId);
    void result.then(() => this.preparations.delete(result), () => this.preparations.delete(result)); return result;
  }
  private pendingPreparations(jobId: string) { return [...this.preparations].filter(([, job]) => job === jobId).map(([pending]) => pending); }
  private releaseCandidateFence(scope: z.infer<typeof effectScope>, reply: Awaited<ReturnType<JobWorkspaces["controlCandidates"]>>) {
    const copy = this.candidateCopies.get(scope.jobId);
    const workspaceCopy = this.workspaceCopies.get(scope.jobId);
    if (!candidateControlReplyMatches({ action: "seal", scope }, reply) ||
        (copy && ((copy.version === 1 ? copy.input.generation : copy.input.request.generation) !== scope.generation || canonicalDigest(copy.expectedIdentity) !== canonicalDigest(reply.identity))) ||
        (workspaceCopy && workspaceCopy.generation !== scope.generation)) throw hold();
    this.candidateCopies.delete(scope.jobId);
    this.workspaceCopies.delete(scope.jobId);
  }
  /** The fence is registered before any asynchronous preparation. Root's durable
   * intent is the physical journal; a lost reply keeps this process fenced until
   * Root positively reports the generation sealed and every copy settled. */
  async candidateCapture(input: unknown) {
    const request = candidateProxyCapture.parse(input), { state, workspaces } = this.options;
    if ((request.version === 2) !== ("version" in request.expectedIdentity)) throw new RuntimeRefused("runtime_conflict");
    const capture = request.version === 1 ? request.input : request.input.request;
    this.noCandidateCopy(capture.jobId); this.candidateCopies.set(capture.jobId, request);
    let sent = false;
    try {
      await state.serial(async () => {
        state.current(capture);
        if (!runtimeCoverageHasNoJobWriters(await this.inventoryNow(), capture)) throw hold();
      });
      if (canonicalDigest(await workspaces.provisionCandidates()) !== canonicalDigest(request.expectedIdentity)) throw hold();
      // A Stop can seal Root while identity preparation is in flight. Root
      // checks its durable generation again before admitting the first copy.
      sent = true;
      const reply = await workspaces.captureSelected(request.input);
      if (!candidateCaptureReplyMatches(request.input, reply) || (reply.phase.kind === "completed" &&
          (reply.phase.receipt.installationId !== request.expectedIdentity.installationId ||
           reply.phase.receipt.policyDigest !== request.expectedIdentity.candidatePolicyDigest))) throw hold();
      if (reply.phase.kind === "intent" || (reply.phase.kind === "uncertain" && !reply.phase.settlement)) throw hold();
      if (this.candidateCopies.get(capture.jobId) === request) this.candidateCopies.delete(capture.jobId);
      return reply;
    } catch (error) {
      if (!sent && this.candidateCopies.get(capture.jobId) === request) this.candidateCopies.delete(capture.jobId);
      throw error;
    }
  }
  inventory() { return this.options.state.serial(() => this.inventoryNow()); }
  private async inventoryNow() {
    const { state, docker } = this.options, registry = state.snapshot();
    // Inspect retained identities as well as the installation's enumeration.
    // Changed labels must not make a previously retained container disappear.
    const identities = new Set(await docker.managed({ installationId: registry.installationId, role: "attempt" }));
    for (const attempt of registry.attempts) identities.add(containerOf(attempt) ?? attempt.containerName);
    const observed = new Map<string, ContainerObservation>();
    for (const identity of identities) { const container = await docker.inspect(identity); if (container) observed.set(container.Id, container); }
    const containers = [], orphanedContainerIds: string[] = [], changedContainerIds: string[] = [];
    for (const container of observed.values()) {
      const attempt = registry.attempts.find(attempt => containerOf(attempt) === container.Id || `/${attempt.containerName}` === container.Name);
      let verified = false;
      if (!attempt) orphanedContainerIds.push(container.Id);
      else {
        try { this.verify(attempt, container); verified = true; } catch { changedContainerIds.push(container.Id); }
      }
      containers.push({ containerId: container.Id, name: container.Name, running: container.State.Running, pid: container.State.Pid, verified });
    }
    // Absence in Docker alone cannot stand in for the original cgroup's death.
    for (const attempt of registry.attempts) {
      const id = containerOf(attempt);
      if (id && !observed.has(id)) await docker.confirmEmpty(id);
    }
    return runtimeCoverage.parse({ registry, containers, orphanedContainerIds, changedContainerIds, network: await this.options.networks.inventory() });
  }
  private report(attempt: RuntimeAttempt | null, error: unknown) {
    const key = attempt?.attemptId ?? "registry";
    if (this.reported.has(key)) return;
    this.reported.add(key);
    process.stderr.write(JSON.stringify({ event: "crew.runtime.reconciliation_failed", timestamp: new Date().toISOString(), jobId: attempt?.jobId,
      attemptId: attempt?.attemptId, code: error instanceof RuntimeRefused ? error.code : "runtime_recovery_required" }) + "\n");
  }
  adopt(input: unknown) {
    const value = runtimeAdoption.parse(input), { state } = this.options;
    return state.serial(async () => {
      this.noCandidateCopy(value.jobId);
      if (this.pendingPreparations(value.jobId).length) throw hold();
      const coverage = await this.inventoryNow();
      if (coverage.orphanedContainerIds.length || coverage.changedContainerIds.length || coverage.network.unverifiedResources.length || runtimeUnrecognizedJobEndpoints(coverage).length) throw hold();
      const prior = coverage.registry.jobs.find(job => job.jobId === value.jobId);
      const replay = prior?.generation === value.previousGeneration + 1 && prior.adoptionId === value.adoptionId;
      if (!replay && prior && !runtimeCoverageHasNoJobWriters(coverage, prior)) throw hold();
      return state.adopt(value);
    });
  }
  private async activeAllocator(scope: z.infer<typeof effectScope>) {
    const physical = await this.options.workspaces.controlCandidates({ action: "status", scope: { jobId: scope.jobId, generation: scope.generation } });
    if (physical.registry.authority?.phase !== "active") throw new RuntimeRefused("stale_generation");
  }
  authorizeLinkedOperation(input: unknown) { return this.options.state.serial(() => this.options.state.authorizeLinkedOperation(input)); }
  async captureWorkspace(input: unknown) {
    const value = workspaceSnapshotRequest.parse(input), { state, docker, workspaces } = this.options;
    this.noCandidateCopy(value.jobId); this.workspaceCopies.set(value.jobId, value);
    return this.preparing(value.jobId, async () => {
      let sent = false;
      try {
        const saved = await state.serial(async () => {
          state.current(value);
          const saved = state.snapshot();
          // Runtime cleanup and the SQL result acknowledgment are distinct. A
          // completed but unacknowledged result is not a rollover boundary.
          const attempts = saved.attempts.filter(attempt => attempt.jobId === value.jobId);
          if (attempts.some(attempt => attempt.phase.kind !== "retired" && attempt.phase.kind !== "cancelled" &&
              !(attempt.phase.kind === "uncertain" && runtimeAttemptSettled(attempt)))) throw hold();
          for (const id of await docker.managed({ installationId: saved.installationId, role: "attempt" })) {
            const observed = await docker.inspect(id);
            if (!observed || observed.Config.Labels["crew.job"] === value.jobId) throw hold();
          }
          // A read-only content capture preserves unknown outcomes. Reconfirm the
          // physical death of retained attempts without changing their results or
          // granting any permission to run another operation.
          for (const attempt of attempts) if (attempt.phase.kind === "uncertain" && attempt.phase.termination) {
            if (await docker.inspect(attempt.phase.termination.containerId)) throw hold();
            await docker.confirmEmpty(attempt.phase.termination.containerId);
          }
          return saved;
        });
        await this.activeAllocator(value);
        await state.serial(async () => { state.current(value); });
        const lease = await workspaces.allocate(value.jobId);
        await state.serial(async () => { state.current(value); });
        sent = true;
        const captured = await workspaces.capture(value);
        if (captured.installationId !== saved.installationId || captured.leaseDigest !== canonicalDigest(lease) || captured.allocatorPolicyDigest !== lease.policyDigest) throw hold();
        const receipt = runtimeWorkspaceSnapshotReceipt.parse({ ...captured, runtimePolicyDigest: saved.policyDigest });
        await state.serial(async () => { state.current(value); });
        if (this.workspaceCopies.get(value.jobId) === value) this.workspaceCopies.delete(value.jobId);
        return receipt;
      } catch (error) {
        if (!sent && this.workspaceCopies.get(value.jobId) === value) this.workspaceCopies.delete(value.jobId);
        throw error;
      }
    });
  }
  /** Read through the current generation, returning the original attempt's
   * generation. The lease identifies provisioned scope, not mutable file bytes. */
  inspectLinkedScope(input: unknown) {
    const value = runtimeTarget.parse(input), { state, workspaces } = this.options;
    return this.preparing(value.jobId, async () => {
      await state.serial(async () => {
        const original = state.get(value);
        if (original.toolKind === "checkout_repository" || original.toolKind === "qualify_candidate" || original.generation > value.generation || original.phase.kind !== "uncertain" || !original.phase.termination) throw hold();
      });
      const workspace = await workspaces.allocate(value.jobId);
      return state.serial(async () => {
        const original = state.get(value), saved = state.snapshot();
        if (original.toolKind === "checkout_repository" || original.toolKind === "qualify_candidate" || original.generation > value.generation || original.phase.kind !== "uncertain" || !original.phase.termination) throw hold();
        return runtimeLinkedScope.parse({ ...value, generation: original.generation, installationId: saved.installationId, policyDigest: saved.policyDigest,
          workspaceDigest: canonicalDigest(workspace), inputDigest: original.inputDigest, terminationDigest: canonicalDigest(original.phase.termination) });
      });
    });
  }
  status(input: unknown) {
    const value = runtimeTarget.parse(input);
    return this.options.state.serial(async () => this.observe(this.options.state.get(value)));
  }
  progress(input: unknown) {
    const value = runtimeTarget.parse(input), { state, docker } = this.options;
    return state.serial(async () => {
      state.current(value);
      const attempt = state.get(value);
      if (attempt.generation !== value.generation) throw new RuntimeRefused("stale_generation");
      const unavailable = runtimeProgress.parse({ kind: "unavailable" });
      if (attempt.toolKind !== "command" || (attempt.phase.kind !== "running" && attempt.phase.kind !== "starting")) return unavailable;
      const observation = await docker.inspect(attempt.phase.containerId);
      if (!observation || !observation.State.Running) return unavailable;
      this.verify(attempt, observation);
      await docker.confirmProcessScope(observation);
      const frame = await docker.commandProgress(observation.Id);
      return frame ? runtimeProgress.parse({ ...value, inputDigest: attempt.inputDigest, kind: "available", toolKind: "command", frame }) : unavailable;
    });
  }
  async dispatch(input: unknown) {
    const value = runtimeDispatch.parse(input), { state, docker, workspaces, networks } = this.options;
    const target = runtimeTarget.strip().parse(value);
    return this.preparing(value.jobId, async () => {
      const claimed = await state.serial(async () => {
        state.current(value);
        this.noCandidateCopy(value.jobId);
        const { fresh, attempt } = await state.reserve(value);
        if (fresh) this.dispatching.add(attempt.attemptId);
        return { fresh, attempt: fresh ? attempt : await this.observe(attempt) };
      });
      if (!claimed.fresh) return claimed.attempt;
      const attempt = runtimeWorkspaceAttempt.parse(claimed.attempt);
      try {
        await this.activeAllocator(value);
        await state.serial(async () => { state.current(value); });
        const workspace = await workspaces.allocate(value.jobId);
        return await state.serial(async () => {
          state.current(value); this.noCandidateCopy(value.jobId);
          const current = state.get(target);
          if (current.phase.kind !== "intent") return this.observe(current);
          const network = jobNetworkLease.parse(await networks.acquire(value.jobId));
          if (network.jobId !== value.jobId) throw hold();
          const inputFile = join(state.directory, `${attempt.attemptId}.input.json`);
          const file = await open(inputFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { await file.writeFile(JSON.stringify(value.request)); await file.chmod(0o444); await file.sync(); } finally { await file.close(); }
          const directory = await open(state.directory, constants.O_RDONLY | constants.O_DIRECTORY);
          try { await directory.sync(); } finally { await directory.close(); }
          const labels = this.labels(attempt);
          const id = await docker.create(attempt.containerName, {
            Image: docker.config.imageId, Cmd: [], User: "65534:65534", WorkingDir: "/workspace", OpenStdin: false, Tty: false,
            Env: ["CREW_JOB_TOOL_RUNNER=1", "HOME=/home/job", "TMPDIR=/tmp", "XDG_CACHE_HOME=/cache", "NODE_OPTIONS=", "NODE_PATH=", "NO_PROXY=", "no_proxy=",
              ...["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map(name => `${name}=${network.proxy}`)], Labels: labels,
            HostConfig: { NetworkMode: network.name, Dns: ["192.0.2.1"], ReadonlyRootfs: true, Privileged: false, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"],
              Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3, NanoCpus: 1000000000, PidsLimit: 256, AutoRemove: false,
              RestartPolicy: { Name: "no" }, IpcMode: "private", Init: true, StopTimeout: 5,
              LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
              Tmpfs: { "/tmp": "rw,nosuid,nodev,size=64m,mode=1777" },
              Mounts: [ ...[["workspace", "/workspace"], ["home", "/home/job"], ["cache", "/cache"]].map(([source, target]) => ({ Type: "bind", Source: join(workspace.root, source), Target: target, ReadOnly: false, BindOptions: { Propagation: "rprivate" } })),
                { Type: "bind", Source: inputFile, Target: "/run/crew-input.json", ReadOnly: true, BindOptions: { Propagation: "rprivate" } } ],
            },
          });
          const prepared = await state.replace({ ...attempt, phase: { kind: "prepared", containerId: id } });
          const observation = await docker.inspect(id); if (!observation) throw hold(); this.verify(prepared, observation);
          if (observation.State.Status !== "created") throw hold();
          const deadline = new Date(Date.now() + 600000).toISOString();
          const starting = runtimeWorkspaceAttempt.parse(await state.replace({ ...attempt, phase: { kind: "starting", containerId: id, deadline } }));
          await docker.start(id);
          return state.replace({ ...starting, phase: { kind: "running", containerId: id, deadline } });
        });
      } catch {
        // Neither a transport failure nor lack of a handle proves no effect.
        this.dispatching.delete(attempt.attemptId);
        return state.serial(() => this.observe(state.get(target)));
      } finally { this.dispatching.delete(attempt.attemptId); }
    });
  }
  dispatchCheckout(input: unknown) {
    const value = runtimeCheckoutDispatch.parse(input), checkout = this.checkout; if (!checkout) throw hold();
    return this.preparing(value.jobId, () => checkout.dispatch(value));
  }
  dispatchQualification(input: unknown) {
    const value = runtimeQualificationDispatch.parse(input), qualification = this.qualification; if (!qualification) throw hold();
    return this.preparing(value.jobId, () => qualification.dispatch(value));
  }
  async wait(input: unknown, signal?: AbortSignal) {
    const value = runtimeTarget.parse(input);
    for (;;) {
      const observed = await this.status(value);
      if (completed(observed)) return observed;
      await delay(100, undefined, { signal });
    }
  }
  async terminate(input: unknown) {
    const value = effectScope.parse(input), pending = this.pendingPreparations(value.jobId);
    this.checkout?.abort(value);
    this.qualification?.abort(value);
    const [initial] = await Promise.all([Promise.allSettled([this.terminateNow(value)]), Promise.allSettled(pending)]);
    if (pending.length) return this.terminateNow(value);
    const result = initial[0];
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }
  private async terminateNow(value: z.infer<typeof effectScope>) {
    const { state, docker, networks } = this.options;
    return state.serial(async () => {
      await state.beginTermination(value);
      const failures: unknown[] = [];
      try { await networks.release(value.jobId); } catch (error) { failures.push(error); }
      const attempts = state.snapshot().attempts.filter(attempt => attempt.jobId === value.jobId);
      const results: RuntimeAttempt[] = [];
      for (const attempt of attempts) {
        try {
          if (["retired", "completed", "cancelled"].includes(attempt.phase.kind)) continue;
          if (attempt.toolKind === "qualify_candidate") {
            if (!this.qualification) throw hold();
            results.push(await this.qualification.terminate(attempt)); continue;
          }
          if (attempt.phase.kind === "uncertain" && attempt.phase.termination) {
            if (await docker.inspect(attempt.phase.termination.containerId)) throw hold();
            await docker.confirmEmpty(attempt.phase.termination.containerId); results.push(attempt); continue;
          }
          if (attempt.phase.kind === "finishing" && attempt.toolKind !== "checkout_repository") { results.push(await this.cleanup(attempt)); continue; }
          if (attempt.toolKind === "checkout_repository" && attempt.phase.kind === "finishing") {
            if (!this.checkout) throw hold();
            const settled = await this.checkout.observe(attempt, false);
            if (settled.phase.kind === "completed" || settled.phase.kind === "retired") { results.push(settled); continue; }
          }
          const observation = await docker.inspect(containerOf(attempt) ?? attempt.containerName);
          if (!observation) {
            const id = containerOf(attempt);
            if (!id) { results.push(await state.replace({ ...attempt, phase: { kind: "cancelled" } })); continue; }
            await docker.remove(id);
            const empty = await docker.confirmEmpty(id);
            results.push(await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: id, reason: "result_unproven", termination: {
              containerId: id, terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: canonicalDigest({ removed: id, empty }),
            } } })); continue;
          }
          this.verify(attempt, observation);
          // A force-remove acknowledgment followed by absence fences even an
          // earlier start RPC whose reply was lost. That exact CID cannot restart.
          try { if (observation.State.Running) await docker.stop(observation.Id); } catch { /* Removal is still required. */ }
          await docker.remove(observation.Id);
          if (await docker.inspect(observation.Id)) throw hold();
          const empty = await docker.confirmEmpty(observation.Id);
          const termination = runtimeTermination.parse({ containerId: observation.Id, terminatedAt: new Date().toISOString(),
            noDescendants: true, evidenceDigest: canonicalDigest({ removed: observation.Id, empty }) });
          // Termination proves quiescence, not the repository command's result.
          results.push(await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: observation.Id, reason: "result_unproven", termination } }));
        } catch (error) { failures.push(error); }
      }
      try { await networks.release(value.jobId); } catch (error) { failures.push(error); }
      try { if (!runtimeCoverageHasNoJobWriters(await this.inventoryNow(), value)) throw hold(); } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, "runtime_recovery_required");
      return results;
    });
  }
  async quiesce(input: unknown) {
    const scope = effectScope.parse(input), { state } = this.options;
    return state.serial(async () => {
      this.noCandidateCopy(scope.jobId);
      if (this.pendingPreparations(scope.jobId).length) throw hold();
      if (!runtimeCoverageHasNoJobWriters(await this.inventoryNow(), scope)) throw hold();
      await state.quiesce(scope);
    });
  }
  async acknowledge(input: unknown) {
    const value = runtimeAcknowledgment.parse(input), { state, docker } = this.options;
    return state.serial(async () => {
      const attempt = state.get({ jobId: value.jobId, generation: value.generation, operationId: value.operationId, attemptId: value.attemptId });
      if (attempt.toolKind === "checkout_repository") { if (!this.checkout) throw hold(); return this.checkout.acknowledge(attempt, value.resultDigest); }
      if (attempt.toolKind === "qualify_candidate") { if (!this.qualification) throw hold(); return this.qualification.acknowledge(attempt, value.resultDigest); }
      if (attempt.phase.kind === "retired") {
        if (attempt.phase.resultDigest !== value.resultDigest) throw new RuntimeRefused("runtime_conflict");
        return attempt;
      }
      if (attempt.phase.kind !== "completed" || canonicalDigest(attempt.phase.result) !== value.resultDigest) throw new RuntimeRefused("runtime_conflict");
      await docker.remove(attempt.phase.exit.containerId);
      await unlink(join(state.directory, `${attempt.attemptId}.input.json`)).catch(error => { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; });
      return state.replace({ ...attempt, phase: { kind: "retired", exit: attempt.phase.exit, resultDigest: value.resultDigest } });
    });
  }
  private labels(attempt: RuntimeAttempt) {
    const saved = this.options.state.snapshot();
    return { "crew.role": "attempt", "crew.installation": saved.installationId, "crew.policy": saved.policyDigest, "crew.job": attempt.jobId,
      "crew.operation": attempt.operationId, "crew.attempt": attempt.attemptId, "crew.generation": String(attempt.generation), "crew.input": attempt.inputDigest };
  }
  private verify(attempt: RuntimeAttempt, observation: ContainerObservation) {
    if (attempt.toolKind === "checkout_repository") { if (!this.checkout) throw hold(); return this.checkout.verify(attempt, observation); }
    if (attempt.toolKind === "qualify_candidate") { if (!this.qualification) throw hold(); return this.qualification.verify(attempt, observation); }
    const expectedId = containerOf(attempt), config = observation.HostConfig;
    if ((expectedId && observation.Id !== expectedId) || observation.Name !== `/${attempt.containerName}` || observation.Image !== this.options.docker.config.imageId ||
        Object.entries(this.labels(attempt)).some(([key, value]) => observation.Config.Labels[key] !== value) || observation.Config.User !== "65534:65534" || observation.Config.OpenStdin || observation.Config.Tty ||
        JSON.stringify(observation.Config.Entrypoint) !== JSON.stringify(["/usr/local/bin/crew-tool-launch", "/usr/local/bin/node", "--disable-sigusr1", "/opt/crew-tool.mjs"]) ||
        (observation.Config.Cmd !== null && observation.Config.Cmd.length !== 0) ||
        !config.ReadonlyRootfs || config.Privileged || config.AutoRemove || config.RestartPolicy.Name !== "no" || config.PidMode !== "" || config.IpcMode !== "private" ||
        config.NetworkMode !== `crew-job-${attempt.jobId}` || config.Memory !== 2 * 1024 ** 3 || config.MemorySwap !== 2 * 1024 ** 3 || config.NanoCpus !== 1000000000 || config.PidsLimit !== 256 ||
        config.CapDrop.length !== 1 || config.CapDrop[0] !== "ALL" || !config.SecurityOpt.includes("no-new-privileges")) throw hold();
    const input = observation.Mounts.find(mount => mount.Destination === "/run/crew-input.json");
    if (observation.Mounts.length !== 4 || !input || input.Type !== "bind" || input.RW || input.Source !== join(this.options.state.directory, `${attempt.attemptId}.input.json`)) throw hold();
    for (const [name, destination] of [["workspace", "/workspace"], ["home", "/home/job"], ["cache", "/cache"]]) {
      const mount = observation.Mounts.find(mount => mount.Destination === destination);
      if (!mount || mount.Type !== "bind" || !mount.RW || mount.Source !== join(this.options.workspaces.config.poolPath, attempt.jobId, name)) throw hold();
    }
  }
  private async observe(attempt: RuntimeAttempt): Promise<RuntimeAttempt> {
    if (attempt.toolKind === "checkout_repository") { if (!this.checkout) throw hold(); return this.checkout.observe(attempt); }
    if (attempt.toolKind === "qualify_candidate") { if (!this.qualification) throw hold(); return this.qualification.observe(attempt); }
    if (attempt.phase.kind === "intent" && this.dispatching.has(attempt.attemptId)) return attempt;
    if (completed(attempt)) return attempt;
    if (attempt.phase.kind === "finishing") return this.cleanup(attempt);
    const { docker, state } = this.options;
    const observation = await docker.inspect(containerOf(attempt) ?? attempt.containerName);
    if (!observation) return state.replace({ ...attempt, phase: { kind: "uncertain", containerId: containerOf(attempt), reason: "handle_unproven", termination: null } });
    this.verify(attempt, observation);
    if (observation.State.Running) {
      if (attempt.phase.kind !== "running" && attempt.phase.kind !== "starting") throw hold();
      try { await docker.confirmProcessScope(observation); }
      catch (error) {
        // A short tool can exit between inspect and the /proc read. Only a
        // fresh stopped observation resolves that race.
        const after = await docker.inspect(observation.Id);
        if (after && after.State.Status === "exited" && after.State.Pid === 0 && !after.State.Running && !after.State.Dead && !after.State.Restarting) return this.finish(attempt, after);
        throw error;
      }
      if (Date.parse(attempt.phase.deadline) <= Date.now()) {
        try { await docker.stop(observation.Id); } catch { /* Force removal is handled by terminate; do not infer an exit. */ }
        const after = await docker.inspect(observation.Id);
        if (!after || after.State.Running) throw hold();
        return this.finish(attempt, after);
      }
      return attempt;
    }
    if (observation.State.Status === "exited" && observation.State.Pid === 0 && !observation.State.Restarting && !observation.State.Dead &&
        (attempt.phase.kind === "running" || attempt.phase.kind === "starting") && !observation.State.StartedAt.startsWith("0001-")) return this.finish(attempt, observation);
    return state.replace({ ...attempt, phase: { kind: "uncertain", containerId: observation.Id, reason: "start_unproven", termination: null } });
  }
  private async finish(attempt: RuntimeWorkspaceAttempt, observation: ContainerObservation) {
    const { docker, state } = this.options, empty = await docker.confirmEmpty(observation.Id);
    const exit = containerExitEvidence.parse({ containerId: observation.Id, finishedAt: observation.State.FinishedAt, exitCode: observation.State.ExitCode,
      noDescendants: true, evidenceDigest: canonicalDigest({ state: observation.State, empty }) });
    let result: { text: string; isError: boolean };
    try {
      const raw = (await docker.logs(observation.Id)).trimEnd();
      if (Buffer.byteLength(raw) > 32768) throw hold();
      const parsed: unknown = JSON.parse(raw);
      if (observation.State.OOMKilled || ![0, 1].includes(exit.exitCode)) throw hold();
      result = { text: raw, ...codingToolOutcome(parsed, attempt.toolKind, exit.exitCode) };
    } catch {
      await docker.remove(observation.Id);
      await docker.confirmEmpty(observation.Id);
      await this.options.networks.release(attempt.jobId);
      return state.replace({ ...attempt, phase: { kind: "uncertain", containerId: observation.Id, reason: "result_unproven", termination: {
        containerId: exit.containerId, terminatedAt: exit.finishedAt, noDescendants: true, evidenceDigest: exit.evidenceDigest,
      } } });
    }
    await state.replace({ ...attempt, phase: { kind: "finishing", result, exit } });
    return this.cleanup({ ...attempt, phase: { kind: "finishing", result, exit } });
  }
  private async cleanup(attempt: RuntimeWorkspaceAttempt) {
    if (attempt.phase.kind !== "finishing") throw hold();
    const { docker, networks, state } = this.options;
    await docker.remove(attempt.phase.exit.containerId);
    if (await docker.inspect(attempt.phase.exit.containerId)) throw hold();
    await docker.confirmEmpty(attempt.phase.exit.containerId);
    await networks.release(attempt.jobId);
    return state.replace({ ...attempt, phase: { ...attempt.phase, kind: "completed" } });
  }
}
