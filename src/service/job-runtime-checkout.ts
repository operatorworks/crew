import { join } from "node:path";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { RuntimeState } from "./job-runtime-state.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { runtimeCheckoutAttempt, runtimeTarget, type RuntimeCheckoutAttempt } from "./job-runtime-contract.ts";
import { runtimeCheckoutDispatch, runtimeCheckoutImport, runtimeCheckoutOutcome, checkoutInputName, checkoutStageJournal } from "./job-runtime-checkout-contract.ts";
import { RuntimeCheckoutFiles } from "./job-runtime-checkout-files.ts";
import { CheckoutInstallation, CheckoutInstallationRefused } from "./job-checkout-install.ts";
import { checkoutInstallation, checkoutWorkerResult, checkoutStageName } from "./job-checkout-contract.ts";
import { containerExitEvidence, effectScope } from "./job-operation-contract.ts";
import { physicalStartTarget, physicalStartRequest, physicalStartReceipt } from "./job-physical-start-contract.ts";
import { runtimeContainerId } from "./job-runtime-api-contract.ts";
import type { JobDocker, ContainerObservation } from "./job-docker.ts";
import type { JobWorkspaces } from "./job-workspace-client.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import type { JobPhysicalStarts } from "./job-physical-start.ts";

type Options = { state: RuntimeState;
  docker: Pick<JobDocker, "config" | "inspect" | "confirmEmpty" | "confirmProcessScope" | "create" | "start" | "stop" | "remove" | "logs">;
  workspaces: Pick<JobWorkspaces, "config" | "allocate" | "controlCandidates" | "prepareCheckoutStage">;
  broker: Pick<JobBrokerClient, "config" | "readArtifact">; starts: Pick<JobPhysicalStarts, "claim">;
  beforeReserve(jobId: string): Promise<void>;
};
const hold = () => new RuntimeRefused("runtime_recovery_required");
const targetOf = (attempt: RuntimeCheckoutAttempt) => physicalStartTarget.extend({ backend: z.literal("runtime") }).strip().parse(attempt);
const scopeKey = (scope: z.infer<typeof effectScope>) => `${scope.jobId}:${scope.generation}`;
const environment = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "NODE_VERSION=24.22.3", "YARN_VERSION=1.22.22",
  "HOME=/nonexistent", "TMPDIR=/tmp", "NODE_OPTIONS=", "NODE_PATH="];

/** This runner shares RuntimeState's queue, slots and generation fences. Private
 * checkpoints retain physical facts; only the original SQL claim can open a
 * newly retained helper's gate. Observation never recreates that permission. */
export class RuntimeCheckout {
  private readonly options: Options;
  private readonly files: RuntimeCheckoutFiles;
  private readonly installer: CheckoutInstallation;
  private readonly dispatching = new Set<string>();
  private readonly controllers = new Map<string, { scope: string; controller: AbortController }>();
  private readonly sealed = new Map<string, number>();
  private closed = false;
  constructor(options: Options) {
    this.options = options;
    const { state, workspaces } = options, saved = state.snapshot(), config = workspaces.config;
    this.files = new RuntimeCheckoutFiles(state.directory, config.poolPath, config.executionGid);
    this.installer = new CheckoutInstallation({ installationId: saved.installationId, runtimePolicyDigest: saved.policyDigest, directory: state.directory,
      poolPath: config.poolPath, poolUuid: config.poolUuid, allocatorPolicyDigest: config.policyDigest, device: config.device,
      executionUid: process.getuid?.(), executionGid: config.executionGid, writableUid: config.writableUid, writableGid: config.writableGid });
  }
  abort(scope: z.infer<typeof effectScope>) {
    const key = scopeKey(scope);
    for (const pending of this.controllers.values()) if (pending.scope === key) pending.controller.abort();
    const authority = this.options.state.snapshot().jobs.find(job => job.jobId === scope.jobId);
    if (!authority || authority.generation !== scope.generation) throw new RuntimeRefused("stale_generation");
    this.sealed.set(scope.jobId, scope.generation);
  }
  close() { this.closed = true; for (const pending of this.controllers.values()) pending.controller.abort(); }
  private signal(attempt: z.infer<typeof effectScope> & { attemptId: string }) {
    let saved = this.controllers.get(attempt.attemptId);
    if (!saved) { saved = { scope: scopeKey(attempt), controller: new AbortController() }; this.controllers.set(attempt.attemptId, saved); }
    if (this.closed || (this.sealed.get(attempt.jobId) ?? 0) >= attempt.generation) saved.controller.abort();
    return saved.controller.signal;
  }
  private current(attempt: RuntimeCheckoutAttempt, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.options.state.current(attempt).adoptionId !== attempt.prepared.source.read.scope.adoptionId) throw hold();
  }
  labels(attempt: RuntimeCheckoutAttempt) {
    const saved = this.options.state.snapshot();
    return { "crew.role": "attempt", "crew.installation": saved.installationId, "crew.policy": saved.policyDigest, "crew.job": attempt.jobId,
      "crew.operation": attempt.operationId, "crew.attempt": attempt.attemptId, "crew.generation": String(attempt.generation), "crew.input": attempt.inputDigest,
      "crew.prepared": attempt.preparedDigest, "crew.nonce": attempt.nonce, "crew.tool": "checkout_repository" };
  }
  verify(attempt: RuntimeCheckoutAttempt, observed: ContainerObservation) {
    const { docker, workspaces } = this.options, config = observed.HostConfig, id = runtimeContainerId(attempt);
    if ((id && observed.Id !== id) || observed.Name !== `/${attempt.containerName}` || observed.Image !== docker.config.imageId ||
        Object.entries(this.labels(attempt)).some(([key, value]) => observed.Config.Labels[key] !== value) || observed.Config.User !== "65534:65534" || observed.Config.OpenStdin || observed.Config.Tty ||
        canonicalDigest(observed.Config.Entrypoint) !== canonicalDigest(["/usr/local/bin/crew-checkout-launch"]) || (observed.Config.Cmd !== null && observed.Config.Cmd.length) ||
        observed.Config.WorkingDir !== "/workspace" || !observed.Config.Env || canonicalDigest([...observed.Config.Env].sort()) !== canonicalDigest([...environment].sort()) ||
        !config.ReadonlyRootfs || config.Privileged || config.AutoRemove || config.RestartPolicy.Name !== "no" || config.PidMode !== "" || config.IpcMode !== "private" || config.NetworkMode !== "none" ||
        config.Memory !== 2 * 1024 ** 3 || config.MemorySwap !== 2 * 1024 ** 3 || config.NanoCpus !== 1000000000 || config.PidsLimit !== 256 ||
        config.CapDrop.length !== 1 || config.CapDrop[0] !== "ALL" || canonicalDigest(config.SecurityOpt) !== canonicalDigest(["no-new-privileges"]) ||
        config.CapAdd === undefined || (config.CapAdd !== null && config.CapAdd.length !== 0) || config.GroupAdd === undefined || (config.GroupAdd !== null && config.GroupAdd.length !== 0) ||
        config.Devices === undefined || (config.Devices !== null && config.Devices.length !== 0) || config.DeviceRequests === undefined || (config.DeviceRequests !== null && config.DeviceRequests.length !== 0) ||
        config.UsernsMode !== "" || config.UTSMode !== "" || config.CgroupnsMode !== "private" || config.Init !== true ||
        canonicalDigest(config.Tmpfs) !== canonicalDigest({ "/tmp": "rw,nosuid,nodev,size=64m,mode=1777" }) || Object.keys(observed.NetworkSettings.Networks).some(name => name !== "none")) throw hold();
    const mounts = [[checkoutStageName(attempt.attemptId), "/workspace", true], [checkoutInputName(attempt.attemptId), "/run/crew-checkout", false]] as const;
    if (observed.Mounts.length !== mounts.length) throw hold();
    for (const [name, destination, writable] of mounts) {
      const mount = observed.Mounts.find(mount => mount.Destination === destination);
      if (!mount || mount.Type !== "bind" || mount.RW !== writable || mount.Source !== join(workspaces.config.poolPath, attempt.jobId, name)) throw hold();
    }
  }
  async dispatch(input: unknown) {
    const value = runtimeCheckoutDispatch.parse(input), { state, workspaces, broker, docker, starts } = this.options;
    const claimed = await state.serial(async () => {
      state.current(value);
      if (canonicalDigest(broker.config.identity) !== canonicalDigest(value.prepared.source.read.expectedIdentity)) throw hold();
      const existing = state.snapshot().attempts.some(attempt => attempt.attemptId === value.attemptId || attempt.operationId === value.operationId);
      if (!existing) await this.options.beforeReserve(value.jobId);
      if (this.closed || (!existing && (this.sealed.get(value.jobId) ?? 0) >= value.generation)) throw new RuntimeRefused("stale_generation");
      const saved = await state.reserveCheckout(value);
      if (saved.fresh) this.dispatching.add(saved.attempt.attemptId);
      return saved;
    });
    if (!claimed.fresh) return state.serial(() => this.observe(claimed.attempt));
    const { attempt } = claimed, target = targetOf(attempt), signal = this.signal(attempt);
    try {
      const authority = await workspaces.controlCandidates({ action: "status", scope: { jobId: attempt.jobId, generation: attempt.generation } });
      if (authority.registry.authority?.phase !== "active" || authority.registry.authority.adoptionId !== attempt.prepared.source.read.scope.adoptionId) throw hold();
      await state.serial(async () => this.current(attempt, signal));
      const lease = await workspaces.allocate(attempt.jobId);
      await state.serial(async () => this.current(attempt, signal));
      const stage = await workspaces.prepareCheckoutStage({ jobId: attempt.jobId, generation: attempt.generation, adoptionId: attempt.prepared.source.read.scope.adoptionId,
        operationId: attempt.operationId, attemptId: attempt.attemptId, leaseDigest: canonicalDigest(lease) });
      if (stage.kind !== "created") throw hold();
      const journal = checkoutStageJournal.parse({ version: 1, target, lease, stage: stage.receipt, request: runtimeCheckoutImport(attempt) });
      await this.files.stage(target, journal);
      await state.serial(async () => this.current(attempt, signal));
      await this.files.receive(attempt, journal, broker, signal);
      const id = await state.serial(async () => {
        this.current(attempt, signal);
        if (state.get(runtimeTarget.strip().parse(attempt)).phase.kind !== "intent") throw hold();
        const id = await docker.create(attempt.containerName, { Image: docker.config.imageId, Entrypoint: ["/usr/local/bin/crew-checkout-launch"], Cmd: [],
          User: "65534:65534", WorkingDir: "/workspace", OpenStdin: false, Tty: false, Env: environment, Labels: this.labels(attempt),
          HostConfig: { NetworkMode: "none", ReadonlyRootfs: true, Privileged: false, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"],
            CapAdd: [], GroupAdd: [], Devices: [], DeviceRequests: [], UsernsMode: "", UTSMode: "", CgroupnsMode: "private",
            Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3, NanoCpus: 1000000000, PidsLimit: 256, AutoRemove: false,
            RestartPolicy: { Name: "no" }, IpcMode: "private", Init: true, StopTimeout: 5,
            LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } }, Tmpfs: { "/tmp": "rw,nosuid,nodev,size=64m,mode=1777" },
            Mounts: [[checkoutStageName(attempt.attemptId), "/workspace", false], [checkoutInputName(attempt.attemptId), "/run/crew-checkout", true]].map(([name, destination, readOnly]) =>
              ({ Type: "bind", Source: join(lease.root, String(name)), Target: destination, ReadOnly: readOnly, BindOptions: { Propagation: "rprivate" } })) } });
        const prepared = runtimeCheckoutAttempt.parse(await state.replace({ ...attempt, phase: { kind: "prepared", containerId: id } }));
        const observed = await docker.inspect(id); if (!observed) throw hold(); this.verify(prepared, observed);
        if (observed.State.Status !== "created") throw hold(); this.current(attempt, signal); return id;
      });
      // Deliberately outside the runtime queue: Stop can remove the retained,
      // unopened handle while SQL is slow, then joins this original call.
      const grant = await starts.claim(physicalStartRequest.parse({ ...target, installationId: broker.config.identity.installationId,
        instanceId: broker.config.identity.instanceId, nonce: attempt.nonce }));
      return await state.serial(async () => {
        this.current(attempt, signal);
        if (grant.kind !== "claimed") throw hold();
        const start = this.checkedStart(attempt, id, grant.receipt);
        const current = state.get(runtimeTarget.strip().parse(attempt)); if (current.phase.kind !== "prepared" || current.phase.containerId !== id) throw hold();
        const observed = await docker.inspect(id); if (!observed || observed.State.Status !== "created") throw hold(); this.verify(attempt, observed);
        await this.files.start(target, { version: 1, target, containerId: id, start });
        this.current(attempt, signal);
        const deadline = new Date(Date.now() + 600000).toISOString();
        await state.replace({ ...attempt, phase: { kind: "starting", containerId: id, deadline } });
        this.current(attempt, signal); await docker.start(id);
        return state.replace({ ...attempt, phase: { kind: "running", containerId: id, deadline } });
      });
    } catch (error) {
      process.stderr.write(JSON.stringify({ event: "crew.runtime.checkout_unproven", timestamp: new Date().toISOString(), jobId: attempt.jobId,
        operationId: attempt.operationId, attemptId: attempt.attemptId, code: error instanceof RuntimeRefused ? error.code : "runtime_recovery_required" }) + "\n");
      this.dispatching.delete(attempt.attemptId);
      return state.serial(() => {
        const authority = state.snapshot().jobs.find(job => job.jobId === attempt.jobId); if (!authority) throw hold();
        return this.observe(runtimeCheckoutAttempt.parse(state.get(runtimeTarget.strip().parse({ ...attempt, generation: authority.generation }))));
      });
    } finally { this.dispatching.delete(attempt.attemptId); }
  }
  private checkedStart(attempt: RuntimeCheckoutAttempt, id: string, input: unknown) {
    const receipt = physicalStartReceipt.parse(input), expected = physicalStartRequest.parse({ ...targetOf(attempt), nonce: attempt.nonce,
      installationId: this.options.broker.config.identity.installationId, instanceId: this.options.broker.config.identity.instanceId });
    if (canonicalDigest(physicalStartRequest.strip().parse(receipt)) !== canonicalDigest(expected) || !/^[a-f0-9]{64}$/.test(id)) throw hold(); return receipt;
  }
  private async start(attempt: RuntimeCheckoutAttempt) {
    const saved = await this.files.start(targetOf(attempt));
    if (!saved || saved.containerId !== runtimeContainerId(attempt)) throw hold();
    return this.checkedStart(attempt, saved.containerId, saved.start);
  }
  private expectedImport(attempt: RuntimeCheckoutAttempt) {
    const facts = attempt.prepared.source.read.completion.evidence.worker.facts.sourceTree;
    return { ...runtimeCheckoutImport(attempt), treeDigest: facts.treeDigest, entries: facts.entries, bytes: facts.bytes };
  }
  private async removed(id: string) {
    const { docker } = this.options;
    await docker.remove(id); if (await docker.inspect(id)) throw hold(); await docker.confirmEmpty(id);
  }
  async observe(attempt: RuntimeCheckoutAttempt, allowInstallation = true): Promise<RuntimeCheckoutAttempt> {
    if (this.dispatching.has(attempt.attemptId)) return attempt;
    if (["completed", "retired", "cancelled"].includes(attempt.phase.kind)) return attempt;
    const target = targetOf(attempt), saved = await this.files.outcome(target), imported = await this.files.imported(target);
    if (saved || imported || attempt.phase.kind === "finishing") {
      const start = await this.start(attempt), exit = saved?.exit ?? imported?.exit;
      if (!exit || exit.containerId !== runtimeContainerId(attempt)) throw hold();
      await this.removed(exit.containerId);
      if (saved) return this.complete(attempt, start, exit, saved.outcome);
      if (!imported) throw hold();
      return this.install(attempt, start, imported, allowInstallation);
    }
    if (attempt.phase.kind === "uncertain") return attempt;
    const { docker, state } = this.options, observed = await docker.inspect(runtimeContainerId(attempt) ?? attempt.containerName);
    if (!observed) return runtimeCheckoutAttempt.parse(await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: runtimeContainerId(attempt), reason: "handle_unproven", termination: null } }));
    this.verify(attempt, observed);
    if (observed.State.Running) {
      if (attempt.phase.kind !== "running" && attempt.phase.kind !== "starting") throw hold();
      try { await docker.confirmProcessScope(observed); }
      catch (error) {
        const after = await docker.inspect(observed.Id);
        if (after && this.exited(after)) return this.finish(attempt, after, allowInstallation);
        throw error;
      }
      if (Date.parse(attempt.phase.deadline) > Date.now()) return attempt;
      try { await docker.stop(observed.Id); } catch { /* Require a fresh stopped observation. */ }
      const after = await docker.inspect(observed.Id); if (!after || !this.exited(after)) throw hold(); return this.finish(attempt, after, allowInstallation);
    }
    if ((attempt.phase.kind === "running" || attempt.phase.kind === "starting") && this.exited(observed)) return this.finish(attempt, observed, allowInstallation);
    return runtimeCheckoutAttempt.parse(await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: observed.Id, reason: "start_unproven", termination: null } }));
  }
  private exited(observed: ContainerObservation) {
    return observed.State.Status === "exited" && observed.State.Pid === 0 && !observed.State.Running && !observed.State.Restarting && !observed.State.Dead && !observed.State.StartedAt.startsWith("0001-");
  }
  private async finish(attempt: RuntimeCheckoutAttempt, observed: ContainerObservation, allowInstallation: boolean) {
    this.verify(attempt, observed); if (!this.exited(observed)) throw hold();
    const { docker, state } = this.options, target = targetOf(attempt), start = await this.start(attempt), empty = await docker.confirmEmpty(observed.Id);
    const exit = containerExitEvidence.parse({ containerId: observed.Id, finishedAt: observed.State.FinishedAt, exitCode: observed.State.ExitCode,
      noDescendants: true, evidenceDigest: canonicalDigest({ state: observed.State, empty }) });
    let result: z.infer<typeof checkoutWorkerResult>;
    try {
      const raw = await docker.logs(observed.Id); if (Buffer.byteLength(raw) > 32768 || observed.State.OOMKilled || ![0, 1].includes(exit.exitCode)) throw hold();
      result = checkoutWorkerResult.parse(JSON.parse(raw));
      if (exit.exitCode !== (result.kind === "imported" ? 0 : 1)) throw hold();
      if (result.kind === "imported") {
        if (canonicalDigest(result.receipt) !== canonicalDigest(this.expectedImport(attempt))) throw hold();
      }
    } catch {
      await this.removed(observed.Id);
      return runtimeCheckoutAttempt.parse(await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: observed.Id, reason: "result_unproven", termination: {
        containerId: observed.Id, terminatedAt: exit.finishedAt, noDescendants: true, evidenceDigest: exit.evidenceDigest } } }));
    }
    const stage = await this.files.stage(target); if (!stage) throw hold();
    if (result.kind === "refused") {
      await this.removed(observed.Id); return this.complete(attempt, start, exit, { kind: "import_refused", stage: stage.stage });
    }
    const imported = await this.files.imported(target, { version: 1, target, exit, imported: result.receipt }); if (!imported) throw hold();
    await this.removed(observed.Id);
    const finishing = runtimeCheckoutAttempt.parse(await state.replace({ ...attempt, phase: { kind: "finishing", start, exit } }));
    return this.install(finishing, start, imported, allowInstallation);
  }
  private async install(attempt: RuntimeCheckoutAttempt, start: z.infer<typeof physicalStartReceipt>, imported: NonNullable<Awaited<ReturnType<RuntimeCheckoutFiles["imported"]>>>, allowInstallation: boolean) {
    const target = targetOf(attempt), stage = await this.files.stage(target); if (!stage) throw hold();
    if (canonicalDigest(imported.imported) !== canonicalDigest(this.expectedImport(attempt))) throw hold();
    const plan = checkoutInstallation.parse({ version: 1, target, adoptionId: attempt.prepared.source.read.scope.adoptionId,
      bindingRevision: attempt.prepared.source.bindingRevision, imported: imported.imported, stage: stage.stage });
    const observed = await this.installer.inspect(stage.lease, plan);
    if (observed.kind === "installed") return this.complete(attempt, start, imported.exit, { kind: "installed", installation: observed.receipt });
    // An existing original intent is never another live installation permit.
    const signal = this.signal(attempt), authority = this.options.state.snapshot().jobs.find(job => job.jobId === attempt.jobId);
    if (observed.kind !== "not_prepared" || !allowInstallation || signal.aborted || authority?.phase !== "active" || authority.generation !== attempt.generation ||
        authority.adoptionId !== attempt.prepared.source.read.scope.adoptionId) return this.uncertainInstallation(attempt, imported.exit);
    this.current(attempt, signal);
    const permit = await this.installer.prepare(stage.lease, plan, signal); if (permit.kind !== "fresh") throw hold();
    this.current(attempt, signal);
    try {
      const installation = await this.installer.apply(permit.permit, signal);
      return this.complete(attempt, start, imported.exit, { kind: "installed", installation });
    } catch (error) {
      if (error instanceof CheckoutInstallationRefused && error.code === "checkout_workspace_not_empty") return this.complete(attempt, start, imported.exit,
        { kind: "workspace_not_empty", stage: stage.stage, imported: imported.imported });
      throw error;
    }
  }
  private async uncertainInstallation(attempt: RuntimeCheckoutAttempt, exit: z.infer<typeof containerExitEvidence>) {
    return runtimeCheckoutAttempt.parse(await this.options.state.replace({ ...attempt, phase: { kind: "uncertain", containerId: exit.containerId,
      reason: "result_unproven", termination: { containerId: exit.containerId, terminatedAt: exit.finishedAt, noDescendants: true, evidenceDigest: exit.evidenceDigest } } }));
  }
  private async complete(attempt: RuntimeCheckoutAttempt, start: z.infer<typeof physicalStartReceipt>, exit: z.infer<typeof containerExitEvidence>, outcome: z.infer<typeof runtimeCheckoutOutcome>) {
    const target = targetOf(attempt), stage = await this.files.stage(target), saved = this.options.state.snapshot();
    if (!stage || canonicalDigest(outcome.kind === "installed" ? outcome.installation.plan.stage : outcome.stage) !== canonicalDigest(stage.stage) ||
        (outcome.kind === "installed" && (outcome.installation.runtimePolicyDigest !== saved.policyDigest || outcome.installation.installationId !== saved.installationId))) throw hold();
    const result = { text: JSON.stringify({ kind: "checkout_repository", outcome: outcome.kind }), isError: outcome.kind !== "installed" };
    const completed = runtimeCheckoutAttempt.parse({ ...attempt, phase: { kind: "completed", result, start, exit, outcome } });
    await this.files.outcome(target, { version: 1, target, exit, outcome });
    return runtimeCheckoutAttempt.parse(await this.options.state.replace(completed));
  }
  async acknowledge(attempt: RuntimeCheckoutAttempt, resultDigest: string) {
    if (attempt.phase.kind === "retired") { if (attempt.phase.resultDigest !== resultDigest) throw hold(); return attempt; }
    if (attempt.phase.kind !== "completed" || canonicalDigest(attempt.phase.result) !== resultDigest) throw new RuntimeRefused("runtime_conflict");
    await this.removed(attempt.phase.exit.containerId);
    const stage = await this.files.stage(targetOf(attempt)); if (!stage) throw hold();
    await this.files.removeInputs(targetOf(attempt), stage);
    const { result: _result, ...phase } = attempt.phase;
    const retired = runtimeCheckoutAttempt.parse(await this.options.state.replace({ ...attempt, phase: { ...phase, kind: "retired", resultDigest } }));
    this.controllers.delete(attempt.attemptId); return retired;
  }
}
