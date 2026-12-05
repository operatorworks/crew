import { join } from "node:path";
import { z } from "zod";
import { encodeQualificationCommand } from "./job-qualification-result-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { RuntimeState } from "./job-runtime-state.ts";
import { runtimeTarget } from "./job-runtime-contract.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { RuntimeQualificationFiles, qualificationDirectoryName } from "./job-runtime-qualification-files.ts";
import { runtimeQualificationDispatch } from "./job-qualification-contract.ts";
import { runtimeQualificationAttempt, runtimeQualificationRunAttempt, runtimeQualificationStorageAttempt,
  type RuntimeQualificationAttempt, type RuntimeQualificationRunAttempt, type RuntimeQualificationStorageAttempt } from "./job-runtime-qualification-contract.ts";
import { qualificationRunReport, qualificationNotRunReport, qualificationNativeResult, qualificationStorageWitness,
  observeQualificationStorageSettlement } from "./job-qualification-report.ts";
import { qualificationWorkerOutput } from "./job-qualification-worker-contract.ts";
import { observeCandidateActor } from "./job-candidate-lifecycle.ts";
import { containerExitEvidence, effectScope } from "./job-operation-contract.ts";
import { physicalStartReceipt, physicalStartRequest, physicalStartTarget } from "./job-physical-start-contract.ts";
import { runtimeContainerId } from "./job-runtime-api-contract.ts";
import type { JobDocker, ContainerObservation } from "./job-docker.ts";
import type { JobWorkspaces } from "./job-workspace-client.ts";
import type { JobBrokerClient } from "./job-broker-client.ts";
import type { JobPhysicalStarts } from "./job-physical-start.ts";

type Options = { state: RuntimeState;
  docker: Pick<JobDocker, "config" | "inspect" | "confirmEmpty" | "confirmProcessScope" | "create" | "start" | "stop" | "remove" | "logs">;
  workspaces: Pick<JobWorkspaces, "config" | "allocate" | "controlCandidates">;
  broker: Pick<JobBrokerClient, "config" | "withCandidate" | "inventory">; starts: Pick<JobPhysicalStarts, "claim">;
  beforeReserve(jobId: string): Promise<{ coverageDigest: string }>;
};
const hold = () => new RuntimeRefused("runtime_recovery_required");
const targetOf = (attempt: RuntimeQualificationAttempt) => physicalStartTarget.extend({ backend: z.literal("runtime") }).strip().parse(attempt);
const environment = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "NODE_VERSION=24.22.3", "YARN_VERSION=1.22.22",
  "HOME=/outputs/home", "XDG_CACHE_HOME=/outputs/cache", "TMPDIR=/tmp", "NODE_OPTIONS=", "NODE_PATH=", "CREW_JOB_TOOL_RUNNER=1", "CREW_TOOL_MODE=qualification", "CREW_OUTPUTS=/outputs"];
const entrypoint = ["/usr/local/bin/crew-tool-launch", "/usr/local/bin/node", "--disable-sigusr1", "/opt/crew-tool.mjs"];
const scopeKey = (scope: z.infer<typeof effectScope>) => `${scope.jobId}:${scope.generation}`;

/** One retained physical attempt per SQL operation. The start permit is spent
 * once; status and restart only observe the original container or report. */
export class RuntimeQualification {
  private readonly options: Options;
  private readonly files: RuntimeQualificationFiles;
  private readonly dispatching = new Set<string>();
  private readonly controllers = new Map<string, { scope: string; controller: AbortController }>();
  private readonly sealed = new Map<string, number>();
  private closed = false;
  constructor(options: Options) {
    this.options = options;
    this.files = new RuntimeQualificationFiles(options.state.directory, options.workspaces.config.poolPath, options.workspaces.config.executionGid);
  }
  close() { this.closed = true; for (const pending of this.controllers.values()) pending.controller.abort(); }
  abort(scope: z.infer<typeof effectScope>) {
    for (const pending of this.controllers.values()) if (pending.scope === scopeKey(scope)) pending.controller.abort();
    const authority = this.options.state.snapshot().jobs.find(job => job.jobId === scope.jobId);
    if (!authority || authority.generation !== scope.generation) throw new RuntimeRefused("stale_generation");
    this.sealed.set(scope.jobId, scope.generation);
  }
  private signal(attempt: RuntimeQualificationAttempt) {
    let saved = this.controllers.get(attempt.attemptId);
    if (!saved) { saved = { scope: scopeKey(attempt), controller: new AbortController() }; this.controllers.set(attempt.attemptId, saved); }
    if (this.closed || (this.sealed.get(attempt.jobId) ?? 0) >= attempt.generation) saved.controller.abort();
    return saved.controller.signal;
  }
  private current(attempt: RuntimeQualificationAttempt, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.options.state.current(attempt).adoptionId !== attempt.prepared.source.read.scope.adoptionId) throw hold();
  }
  labels(attempt: RuntimeQualificationRunAttempt) {
    const state = this.options.state.snapshot();
    return { "crew.role": "attempt", "crew.installation": state.installationId, "crew.policy": state.policyDigest, "crew.job": attempt.jobId,
      "crew.operation": attempt.operationId, "crew.attempt": attempt.attemptId, "crew.generation": String(attempt.generation), "crew.input": attempt.inputDigest,
      "crew.prepared": attempt.preparedDigest, "crew.nonce": attempt.nonce, "crew.tool": "qualify_candidate", "crew.candidate": attempt.request.candidateId };
  }
  verify(attempt: RuntimeQualificationAttempt, observed: ContainerObservation) {
    if (attempt.version !== 4) throw hold();
    const config = observed.HostConfig, id = runtimeContainerId(attempt), path = join(this.options.workspaces.config.poolPath, attempt.jobId, qualificationDirectoryName(attempt.attemptId));
    if (id && observed.Id !== id || observed.Name !== `/${attempt.containerName}` || observed.Image !== this.options.docker.config.imageId ||
        Object.entries(this.labels(attempt)).some(([key, value]) => observed.Config.Labels[key] !== value) || observed.Config.User !== "65534:65534" || observed.Config.OpenStdin || observed.Config.Tty ||
        canonicalDigest(observed.Config.Entrypoint) !== canonicalDigest(entrypoint) || observed.Config.Cmd !== null && observed.Config.Cmd.length !== 0 ||
        observed.Config.WorkingDir !== "/outputs/source" || !observed.Config.Env || canonicalDigest([...observed.Config.Env].sort()) !== canonicalDigest([...environment].sort()) ||
        !config.ReadonlyRootfs || config.Privileged || config.AutoRemove || config.RestartPolicy.Name !== "no" || config.PidMode !== "" || config.IpcMode !== "private" || config.NetworkMode !== "none" ||
        config.Memory !== 2 * 1024 ** 3 || config.MemorySwap !== 2 * 1024 ** 3 || config.NanoCpus !== 1000000000 || config.PidsLimit !== 256 ||
        canonicalDigest(config.CapDrop) !== canonicalDigest(["ALL"]) || canonicalDigest(config.SecurityOpt) !== canonicalDigest(["no-new-privileges"]) ||
        config.CapAdd === undefined || config.CapAdd !== null && config.CapAdd.length !== 0 || config.GroupAdd === undefined || config.GroupAdd !== null && config.GroupAdd.length !== 0 ||
        config.Devices === undefined || config.Devices !== null && config.Devices.length !== 0 || config.DeviceRequests === undefined || config.DeviceRequests !== null && config.DeviceRequests.length !== 0 ||
        config.UsernsMode !== "" || config.UTSMode !== "" || config.CgroupnsMode !== "private" || config.Init !== true ||
        canonicalDigest(config.Tmpfs) !== canonicalDigest({ "/tmp": "rw,nosuid,nodev,size=64m,mode=1777" }) || Object.keys(observed.NetworkSettings.Networks).some(name => name !== "none")) throw hold();
    const mounts = [["outputs", "/outputs", true], ["source", "/outputs/source", false], ["input", "/run/crew-qualification", false]] as const;
    if (observed.Mounts.length !== mounts.length) throw hold();
    for (const [name, destination, writable] of mounts) {
      const mount = observed.Mounts.find(value => value.Destination === destination);
      if (!mount || mount.Type !== "bind" || mount.RW !== writable || mount.Source !== join(path, name)) throw hold();
    }
  }
  async dispatch(input: unknown) {
    const value = runtimeQualificationDispatch.parse(input), { state, workspaces, broker, docker, starts } = this.options;
    const claimed = await state.serial(async () => {
      state.current(value);
      if (canonicalDigest(broker.config.identity) !== canonicalDigest(value.prepared.source.read.expectedIdentity)) throw hold();
      const existing = state.snapshot().attempts.find(attempt => attempt.attemptId === value.attemptId || attempt.operationId === value.operationId);
      if (existing) {
        if (existing.toolKind !== "qualify_candidate" || canonicalDigest(runtimeQualificationDispatch.strip().parse(existing)) !== canonicalDigest(value)) throw new RuntimeRefused("runtime_conflict");
        return { fresh: false, attempt: existing };
      }
      if (this.closed || (this.sealed.get(value.jobId) ?? 0) >= value.generation) throw new RuntimeRefused("stale_generation");
      const runtime = await this.options.beforeReserve(value.jobId), scope = value.prepared.source.read.scope;
      const root = await workspaces.controlCandidates({ action: "status", scope: { jobId: value.jobId, generation: value.generation } }), brokerCoverage = await broker.inventory();
      const brokerAuthority = brokerCoverage.registry.jobs.find(job => job.jobId === value.jobId);
      if (canonicalDigest({ installationId: brokerCoverage.registry.installationId, instanceId: brokerCoverage.registry.instanceId, policyDigest: brokerCoverage.registry.policyDigest }) !== canonicalDigest(broker.config.identity) ||
          root.identity.installationId !== broker.config.identity.installationId || root.registry.authority?.phase !== "active" || root.registry.authority.adoptionId !== scope.adoptionId ||
          !brokerAuthority || brokerAuthority.phase !== "active" || brokerAuthority.generation !== scope.generation || brokerAuthority.adoptionId !== scope.adoptionId ||
          brokerCoverage.orphanedScopes.length || brokerCoverage.changedScopes.length ||
          brokerCoverage.preparations.some(item => item.jobId === value.jobId) || brokerCoverage.artifactReads.some(item => item.scope.jobId === value.jobId) ||
          brokerCoverage.inflight.some(item => item.target.jobId === value.jobId) ||
          brokerCoverage.scopes.some(item => item.populated && brokerCoverage.registry.attempts.some(attempt => attempt.jobId === value.jobId && attempt.attemptId === item.attemptId)) ||
          brokerCoverage.registry.attempts.some(attempt => attempt.jobId === value.jobId && !(attempt.phase.kind === "completed" || attempt.phase.kind === "retired" || attempt.phase.kind === "uncertain" && attempt.phase.death)) ||
          root.registry.attempts.some(attempt => !(attempt.phase.kind === "completed" || attempt.phase.kind === "retired" || attempt.phase.kind === "uncertain" && attempt.phase.settlement))) throw hold();
      const actor = await observeCandidateActor(), snapshot = state.snapshot();
      const facts = { version: 1, scope: { jobId: value.jobId, generation: value.generation }, observer: actor, observedAt: new Date().toISOString(),
        policyDigest: snapshot.policyDigest, coverageDigest: canonicalDigest({ runtime: runtime.coverageDigest, root, broker: brokerCoverage }), noRepositoryWriters: true };
      const storage = value.request.check.kind === "run" ? { kind: "run" } as const : { kind: "not_run", actor,
        witness: qualificationStorageWitness.parse({ ...facts, evidenceDigest: canonicalDigest(facts) }) } as const;
      const saved = await state.reserveQualification(value, storage); if (saved.fresh) this.dispatching.add(saved.attempt.attemptId); return saved;
    });
    if (!claimed.fresh) return state.serial(() => this.observe(claimed.attempt));
    const { attempt } = claimed, target = targetOf(attempt), signal = this.signal(attempt);
    try {
      const root = await workspaces.controlCandidates({ action: "status", scope: { jobId: attempt.jobId, generation: attempt.generation } });
      if (root.registry.authority?.phase !== "active" || root.registry.authority.adoptionId !== attempt.prepared.source.read.scope.adoptionId) throw hold();
      await state.serial(async () => this.current(attempt, signal));
      if (attempt.version === 5) {
        const start = await starts.claim(physicalStartRequest.parse({ ...target, installationId: broker.config.identity.installationId,
          instanceId: broker.config.identity.instanceId, nonce: attempt.nonce }));
        if (start.kind !== "claimed") throw hold();
        return await state.serial(async () => {
          this.current(attempt, signal);
          const active = runtimeQualificationStorageAttempt.parse(await state.replace({ ...attempt, phase: { kind: "intent", start: start.receipt } }));
          this.current(active, signal);
          const report = qualificationNotRunReport.parse({ version: 1, reportId: attempt.prepared.reportId, target, candidate: attempt.prepared.source.read.candidate,
            checkDigest: canonicalDigest(attempt.request.check), checkName: attempt.request.check.name, policyDigest: state.snapshot().policyDigest, finishedAt: new Date().toISOString(),
            kind: "not_run", reason: attempt.request.check.reason, witness: attempt.witness });
          await this.files.report(target, report); return this.completeStorage(active, start.receipt, report);
        });
      }
      const lease = await workspaces.allocate(attempt.jobId); await state.serial(async () => this.current(attempt, signal));
      await this.files.prepare(target, lease); await this.files.receive(attempt, broker, signal);
      const containerId = await state.serial(async () => {
        this.current(attempt, signal); const mounts = await this.files.mounts(target, false);
        const id = await docker.create(attempt.containerName, { Image: docker.config.imageId, Entrypoint: entrypoint, Cmd: [], User: "65534:65534", WorkingDir: "/outputs/source",
          OpenStdin: false, Tty: false, Env: environment, Labels: this.labels(attempt), HostConfig: {
            NetworkMode: "none", ReadonlyRootfs: true, Privileged: false, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], CapAdd: [], GroupAdd: [], Devices: [], DeviceRequests: [],
            UsernsMode: "", UTSMode: "", CgroupnsMode: "private", Init: true, Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3, NanoCpus: 1000000000, PidsLimit: 256,
            Tmpfs: { "/tmp": "rw,nosuid,nodev,size=64m,mode=1777" }, Binds: [`${mounts.outputs}:/outputs:rw`, `${mounts.source}:/outputs/source:ro`, `${mounts.input}:/run/crew-qualification:ro`],
            RestartPolicy: { Name: "no" }, AutoRemove: false } });
        const observed = await docker.inspect(id); if (!observed) throw hold(); this.verify(attempt, observed);
        await state.replace({ ...attempt, phase: { kind: "prepared", containerId: id } }); return id;
      });
      const grant = await starts.claim(physicalStartRequest.parse({ ...target, installationId: broker.config.identity.installationId,
        instanceId: broker.config.identity.instanceId, nonce: attempt.nonce }));
      if (grant.kind !== "claimed") throw hold();
      return await state.serial(async () => {
        this.current(attempt, signal); const retained = runtimeQualificationRunAttempt.parse(state.get(runtimeTarget.strip().parse(attempt)));
        if (retained.phase.kind !== "prepared" || retained.phase.containerId !== containerId) throw hold();
        await this.files.permit(target, { version: 1, target, containerId, start: grant.receipt });
        await this.files.source(target, signal); await this.files.mounts(target, true);
        const starting = runtimeQualificationRunAttempt.parse(await state.replace({ ...attempt, phase: { kind: "starting", containerId,
          deadline: new Date(Date.now() + attempt.request.check.timeoutMs + 15000).toISOString() } }));
        const observed = await docker.inspect(containerId); if (!observed) throw hold(); this.verify(starting, observed);
        this.current(starting, signal);
        await docker.start(containerId); return this.observe(starting);
      });
    } catch {
      return state.serial(async () => {
        const saved = runtimeQualificationAttempt.parse(state.get(runtimeTarget.strip().parse(attempt)));
        if (saved.version === 5) return this.observeStorage(saved);
        if (["completed", "retired", "cancelled"].includes(saved.phase.kind) || saved.phase.kind === "uncertain" && saved.phase.termination) return saved;
        if (saved.phase.kind === "finishing") return this.observe(saved);
        return runtimeQualificationRunAttempt.parse(await state.replace({ ...saved, phase: { kind: "uncertain", containerId: runtimeContainerId(saved), reason: "result_unproven", termination: null } }));
      });
    } finally { this.dispatching.delete(attempt.attemptId); }
  }
  async observe(attempt: RuntimeQualificationAttempt) {
    if (attempt.version === 5) return this.observeStorage(attempt);
    if (attempt.phase.kind === "completed" || attempt.phase.kind === "retired" || attempt.phase.kind === "cancelled") return attempt;
    if (attempt.phase.kind === "finishing") return this.completeRun(attempt, attempt.phase.start, attempt.phase.report);
    if (this.dispatching.has(attempt.attemptId) && attempt.phase.kind === "intent") return attempt;
    const { docker, state } = this.options, observed = await docker.inspect(runtimeContainerId(attempt) ?? attempt.containerName);
    if (!observed) {
      if (attempt.phase.kind === "uncertain" && attempt.phase.termination) { await docker.confirmEmpty(attempt.phase.termination.containerId); return attempt; }
      return runtimeQualificationRunAttempt.parse(await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: runtimeContainerId(attempt), reason: "handle_unproven", termination: null } }));
    }
    this.verify(attempt, observed);
    if (observed.State.Status === "exited" && observed.State.Pid === 0 && !observed.State.Running && !observed.State.Restarting && !observed.State.Dead && !observed.State.StartedAt.startsWith("0001-")) return this.finish(attempt, observed);
    if (attempt.phase.kind === "starting" || attempt.phase.kind === "running") {
      if (Date.now() > Date.parse(attempt.phase.deadline)) return this.terminate(attempt);
      if (observed.State.Running) { await docker.confirmProcessScope(observed); return runtimeQualificationRunAttempt.parse(await state.replace({ ...attempt,
        phase: { ...attempt.phase, kind: "running" } })); }
    }
    return attempt;
  }
  private async completeStorage(attempt: RuntimeQualificationStorageAttempt, start: z.infer<typeof physicalStartReceipt>, report: z.infer<typeof qualificationNotRunReport>) {
    const settlement = await observeQualificationStorageSettlement(attempt.actor); if (!settlement) throw hold();
    return runtimeQualificationStorageAttempt.parse(await this.options.state.replace({ ...attempt, phase: { kind: "completed", start, report, settlement, result: qualificationNativeResult(report) } }));
  }
  private async observeStorage(attempt: RuntimeQualificationStorageAttempt) {
    if (attempt.phase.kind === "completed" || attempt.phase.kind === "retired") return attempt;
    const report = await this.files.report(targetOf(attempt));
    if (report && report.kind === "not_run" && attempt.phase.start) return this.completeStorage(attempt, attempt.phase.start, report);
    if (this.dispatching.has(attempt.attemptId) && attempt.phase.kind === "intent" && !this.signal(attempt).aborted) return attempt;
    const settlement = await observeQualificationStorageSettlement(attempt.actor);
    return runtimeQualificationStorageAttempt.parse(await this.options.state.replace({ ...attempt, phase: { kind: "uncertain", reason: "result_unproven", termination: null,
      start: attempt.phase.start, settlement } }));
  }
  private async finish(attempt: RuntimeQualificationRunAttempt, observed: ContainerObservation) {
    const { docker, state } = this.options, target = targetOf(attempt), permit = await this.files.start(target);
    if (!permit || permit.containerId !== observed.Id) throw hold();
    const empty = await docker.confirmEmpty(observed.Id), exit = containerExitEvidence.parse({ containerId: observed.Id, finishedAt: observed.State.FinishedAt,
      exitCode: observed.State.ExitCode, noDescendants: true, evidenceDigest: canonicalDigest({ state: observed.State, empty }) });
    let command;
    try {
      if (exit.exitCode !== 0 || observed.State.OOMKilled) throw hold();
      const bytes = await docker.logs(observed.Id); if (Buffer.byteLength(bytes) > 32768) throw hold();
      const output = qualificationWorkerOutput.parse(JSON.parse(bytes));
      if (canonicalDigest(output.target) !== canonicalDigest(target) || output.nonce !== attempt.nonce || output.containerId !== observed.Id || output.startDigest !== canonicalDigest(permit.start)) throw hold();
      command = output.command;
    } catch { return this.terminate(attempt); }
    const original = await this.files.originalSource(target), mounts = await this.files.mounts(target, true);
    let postcondition: z.infer<typeof qualificationRunReport>["postcondition"];
    try { await this.files.source(target, this.signal(attempt)); postcondition = { kind: "unchanged", metadataDigest: original.receipt.metadataDigest }; }
    catch { postcondition = { kind: "unproven", evidenceDigest: canonicalDigest({ target, original: original.receipt, observedAt: new Date().toISOString(), sourceUnproven: true }) }; }
    const report = qualificationRunReport.parse({ version: 2, kind: "run", reportId: attempt.prepared.reportId, target, candidate: attempt.prepared.source.read.candidate,
      checkDigest: canonicalDigest(attempt.request.check), checkName: attempt.request.check.name, policyDigest: state.snapshot().policyDigest,
      finishedAt: new Date().toISOString(), imageId: docker.config.imageId, source: original.receipt, sourceMountDigest: mounts.evidenceDigest,
      execution: { kind: "completed", exit, command:encodeQualificationCommand(command) }, postcondition });
    await this.removed(observed.Id);
    const finishing = runtimeQualificationRunAttempt.parse(await state.replace({ ...attempt, phase: { kind: "finishing", start: permit.start, report } }));
    return this.completeRun(finishing, permit.start, report);
  }
  private async completeRun(attempt: RuntimeQualificationRunAttempt, start: z.infer<typeof physicalStartReceipt>, report: z.infer<typeof qualificationRunReport>) {
    await this.files.report(targetOf(attempt), report);
    return runtimeQualificationRunAttempt.parse(await this.options.state.replace({ ...attempt, phase: { kind: "completed", start, report, result: qualificationNativeResult(report) } }));
  }
  private async removed(id: string) {
    const { docker } = this.options; await docker.remove(id); if (await docker.inspect(id)) throw hold(); await docker.confirmEmpty(id);
  }
  async terminate(attempt: RuntimeQualificationAttempt) {
    if (attempt.version === 5) return this.observeStorage(attempt);
    if (["completed", "retired", "cancelled"].includes(attempt.phase.kind)) return attempt;
    if (attempt.phase.kind === "finishing") return this.completeRun(attempt, attempt.phase.start, attempt.phase.report);
    const { docker, state } = this.options, observed = await docker.inspect(runtimeContainerId(attempt) ?? attempt.containerName), id = observed?.Id ?? runtimeContainerId(attempt);
    if (observed) { this.verify(attempt, observed); try { if (observed.State.Running) await docker.stop(observed.Id); } catch { /* Removal still fences this retained identity. */ } }
    if (!id) return runtimeQualificationRunAttempt.parse(await state.replace({ ...attempt, phase: { kind: "cancelled" } }));
    await this.removed(id);
    const empty = await docker.confirmEmpty(id);
    return runtimeQualificationRunAttempt.parse(await state.replace({ ...attempt, phase: { kind: "uncertain", containerId: id, reason: "result_unproven",
      termination: { containerId: id, terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: canonicalDigest({ removed: id, empty }) } } }));
  }
  async acknowledge(attempt: RuntimeQualificationAttempt, resultDigest: string) {
    if (attempt.phase.kind === "retired") { if (attempt.phase.resultDigest !== resultDigest) throw hold(); return attempt; }
    if (attempt.phase.kind !== "completed" || canonicalDigest(attempt.phase.result) !== resultDigest) throw new RuntimeRefused("runtime_conflict");
    if (canonicalDigest(await this.files.report(targetOf(attempt))) !== canonicalDigest(attempt.phase.report)) throw hold();
    if (attempt.version === 4) { const id = runtimeContainerId(attempt); if (!id) throw hold(); await this.removed(id); }
    const { result: _result, ...phase } = attempt.phase;
    const retired = runtimeQualificationAttempt.parse(await this.options.state.replace(runtimeQualificationAttempt.parse({ ...attempt, phase: { ...phase, kind: "retired", resultDigest } })));
    this.controllers.delete(attempt.attemptId); return retired;
  }
}
