import { realpath } from "node:fs/promises";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import type { brokerHandle } from "./job-broker-process-contract.ts";
import { brokerDispatchConfiguration } from "./job-broker-program-contract.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";
import type { BrokerDispatchOptions } from "./job-broker-dispatch.ts";
import { brokerPushReadTerminal, type BrokerPushReadProbe } from "./job-broker-read-state-contract.ts";
import { publicationReadPermission, pushReadPermissionTarget, pushReadTarget, publicationReadReceipt } from "./job-publication-readback-contract.ts";
import { publicationReadWorkerInput, publicationReadWorkerOutput, publicationReadWorkerOutputMatches } from "./job-push-read-worker-contract.ts";
import { pushReadWorkerFrame } from "./job-broker-wire.ts";
import { launchBrokerNative, requireProtectedBrokerProgram } from "./job-broker-native-launch.ts";
import { readBrokerNativeOutput } from "./job-broker-native-output.ts";
import type { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { BrokerLaunchSeals, type BrokerLaunchFence } from "./job-broker-launch-fence.ts";
import { BrokerProcessCleanupFailed } from "./job-broker-processes.ts";
import type { BrokerCalls } from "./job-broker-calls.ts";

type Options = Omit<BrokerDispatchOptions, "candidates">;
type Permission = z.infer<typeof publicationReadPermission>;
type Task = { permission: Permission; cancellation: AbortController; child: ChildProcessWithoutNullStreams | null;
  handle: z.infer<typeof brokerHandle> | null; native: ReturnType<typeof launchBrokerNative> | null;
  fence: BrokerLaunchFence;
  reserved: ReturnType<typeof Promise.withResolvers<BrokerPushReadProbe>>; done: ReturnType<typeof Promise.withResolvers<void>>; failed: boolean };
const hold = () => new BrokerStateRefused("broker_recovery_required");

/** A separately gated read of retained intent. Status and repeated identifiers
 * supply facts; neither can start a new child or acquire another nonce. */
export class BrokerReadDispatch {
  private readonly options: Options;
  private readonly config: z.infer<typeof brokerDispatchConfiguration>;
  private readonly calls: BrokerCalls;
  private readonly tasks = new Map<string, Task>();
  private readonly seals = new BrokerLaunchSeals();
  private admission = Promise.resolve();
  private closed = false;
  constructor(options: Options, calls: BrokerCalls) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    this.options = options; this.calls = calls; this.config = brokerDispatchConfiguration.parse(options.configuration);
  }
  private serial<T>(run: () => Promise<T>) {
    const next = this.admission.then(run); this.admission = next.then(() => {}, () => {}); return next;
  }
  async preflight() {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.versions.node !== "24.22.3" || await realpath(process.execPath) !== this.config.node) throw hold();
    await requireProtectedBrokerProgram(this.config.launcher, true); await requireProtectedBrokerProgram(this.config.node, true);
    await requireProtectedBrokerProgram(this.config.readWorker, false); await requireProtectedBrokerProgram(this.config.programs.credentialHelper, true);
  }
  inventory() { return [...this.tasks.values()].map(task => ({ target: pushReadPermissionTarget(task.permission), cleanupFailed: task.failed })); }
  async status(input: unknown) {
    const target = pushReadTarget.parse(input), before = this.tasks.has(target.probeId);
    const probe = await this.options.state.readStatus(target);
    return { probe, settled: !before && !this.tasks.has(target.probeId) };
  }
  dispatch(input: unknown) {
    const permission = publicationReadPermission.parse(input);
    if (this.closed || this.isSealed(permission.original)) return Promise.reject(hold());
    const prior = this.tasks.get(permission.probeId);
    if (prior) return canonicalDigest(prior.permission) === canonicalDigest(permission) ? prior.reserved.promise : Promise.reject(new BrokerStateRefused("broker_conflict"));
    const cancellation = new AbortController();
    const task: Task = { permission, cancellation, child: null, handle: null, native: null,
      fence: this.seals.fence({ target: { kind: "read", target: pushReadPermissionTarget(permission) }, signal: cancellation.signal }),
      reserved: Promise.withResolvers<BrokerPushReadProbe>(), done: Promise.withResolvers<void>(), failed: false };
    const releaseWorker = this.calls.acquireWorker();
    if (!releaseWorker) return Promise.reject(new BrokerStateRefused("broker_busy"));
    task.done.promise.catch(() => {}); this.tasks.set(permission.probeId, task);
    void this.run(task).then(() => { this.tasks.delete(permission.probeId); releaseWorker(); task.done.resolve(); }, () => { task.failed = true; task.done.reject(hold()); });
    return task.reserved.promise;
  }
  seal(scope: { jobId: string; generation: number }) {
    this.seals.seal(scope);
    const kills: Promise<unknown>[] = [];
    for (const task of this.tasks.values()) if (task.permission.original.jobId === scope.jobId && task.permission.original.generation <= scope.generation) {
      task.cancellation.abort(); task.child?.stdin.destroy(); task.child?.kill("SIGKILL");
      if (task.handle) kills.push(this.options.processes.terminate(task.handle));
    }
    // The SQL lookup may still be waiting. Local sealing and known-handle
    // termination do not join that lookup before making the scope safe.
    return Promise.allSettled([this.options.state.sealReads(scope), ...kills]).then(results => {
      if (results.some(result => result.status === "rejected")) throw hold();
    });
  }
  private isSealed(scope: { jobId: string; generation: number }) {
    return this.seals.isSealed(scope);
  }
  releaseSeal(scope: { jobId: string; generation: number }) {
    this.seals.release(scope);
  }
  stopAdmission() { this.closed = true; this.seals.close(); }
  cancelAll() { for (const task of this.tasks.values()) { task.cancellation.abort(); task.child?.stdin.destroy(); task.child?.kill("SIGKILL"); } }
  async settle(scope?: { jobId: string }, probeId?: string) {
    const results = await Promise.allSettled([...this.tasks.values()].filter(task => (!scope || task.permission.original.jobId === scope.jobId) &&
      (!probeId || task.permission.probeId === probeId)).map(task => task.done.promise));
    if (results.some(result => result.status === "rejected")) throw hold();
  }
  private active(task: Task) {
    if (!task.fence.allows({ kind: "read", target: pushReadPermissionTarget(task.permission) })) throw hold();
  }
  private async sync(task: Task) {
    this.active(task);
    const { state, starts } = this.options, registry = await state.snapshot(), permission = task.permission;
    const authority = registry.jobs.find(job => job.jobId === permission.original.jobId && job.generation === permission.original.generation);
    if (!authority) throw hold();
    const seal = await starts.readSeal({ scope: { jobId: permission.original.jobId, generation: permission.original.generation },
      identity: brokerRegistryIdentity.strip().parse(registry) });
    this.active(task); await state.syncReadSeal({ seal, revision: authority.readAdmission?.revision ?? 0 }); this.active(task);
  }
  private launch(task: Task, lease: z.infer<typeof brokerWorkspaceLease>) {
    return this.serial(async () => {
      this.active(task); const target = pushReadPermissionTarget(task.permission);
      await this.options.state.beginReadLaunch(target, task.fence); this.active(task);
      return launchBrokerNative({ task, attemptId: task.permission.probeId, jobId: task.permission.original.jobId,
        configuration: this.config, worker: this.config.readWorker, lease, mode: "read_only",
        recordExit: observed => this.options.state.recordReadExit(target, observed) });
    });
  }
  private async cleanup(target: z.infer<typeof pushReadTarget>) {
    const { state, processes, starts } = this.options;
    let probe = await state.readStatus(target);
    if (probe.phase.kind === "completed" || probe.phase.kind === "never_launched") return;
    if (probe.phase.kind !== "uncertain") probe = await state.markReadUncertain(target, "result_unproven");
    const phase = probe.phase; if (phase.kind !== "uncertain") throw hold();
    if (phase.launch.kind === "not_started") {
      if ((await processes.inventory()).some(scope => scope.attemptId === target.probeId)) throw hold();
      // SQL unavailability can defer logical settlement after physical safety.
      // The retained not_started phase cannot authorize any later fork.
      let withdrawn: Awaited<ReturnType<Options["starts"]["withdrawPushRead"]>>;
      try { withdrawn = await starts.withdrawPushRead(target); } catch { return; }
      if (withdrawn.kind !== "revoked") throw hold();
      const body = { version: probe.permission.version, permission: probe.permission, observedAt: new Date().toISOString() };
      await state.completeReadUnlaunched(target, { ...body, proofDigest: canonicalDigest(body) }, withdrawn); return;
    }
    if ("handle" in phase.launch) {
      const death = await processes.terminate(phase.launch.handle); if (!phase.death) await state.recordReadDeath(target, death); return;
    }
    let scope;
    if (phase.launch.kind === "scoped") scope = phase.launch.scope;
    else {
      const found = (await processes.inventory()).find(scope => scope.attemptId === target.probeId);
      if (!found || !found.populated || !found.pids.length) throw hold();
      scope = await processes.discoverScope({ attemptId: found.attemptId, cgroupInode: found.cgroupInode });
      await state.retainReadDiscoveredScope(target, scope);
    }
    const death = await processes.terminateDiscovered(scope); if (!phase.death) await state.recordReadDeath(target, death);
  }
  private async run(task: Task) {
    const { state, starts, workspaces, processes, credentials } = this.options, permission = task.permission;
    const target = pushReadPermissionTarget(permission), signal = task.cancellation.signal;
    let reserved = false, finished = false;
    let cleanupFailed = false;
    const failures: unknown[] = [];
    try {
      const replay = await state.lookupRead(permission);
      if (replay && brokerPushReadTerminal(replay)) { task.reserved.resolve(replay); finished = true; return; }
      const saved = await starts.inspectPushRead(target);
      if (saved.kind === "claimed" || saved.kind === "settled") {
        const probe = await state.readStatus(target); reserved = true; task.reserved.resolve(probe);
        if (brokerPushReadTerminal(probe)) { finished = true; return; }
        await this.cleanup(target); finished = true; return;
      }
      const retained = await state.reserveRead(permission, task.fence); reserved = true; task.reserved.resolve(retained.probe);
      if (!retained.fresh && brokerPushReadTerminal(retained.probe)) { finished = true; return; }
      if (!retained.fresh || saved.kind === "revoked") { await this.cleanup(target); finished = true; return; }
      this.active(task); await this.preflight(); this.active(task);
      const lease = await workspaces.inspectBroker(permission.original.jobId);
      if (canonicalDigest(lease) !== permission.workspaceLeaseDigest || lease.credentialUid !== this.config.credentialUid || lease.credentialGid !== this.config.credentialGid) throw hold();
      await this.sync(task);
      task.native = await this.launch(task, lease);
      task.handle = await processes.observeReady(await task.native.ready, { lease, mode: "read_only" });
      await state.retainReadHandle(target, task.handle); this.active(task);
      const decision = await starts.claimPushRead({ ...target, installationId: permission.installationId, instanceId: permission.instanceId, nonce: task.native.nonce });
      this.active(task); await state.spendReadGate(target, decision); this.active(task);
      let input: z.infer<typeof publicationReadWorkerInput>;
      if (permission.version === 1) {
        const material = await credentials.load({ kind: "push", plan: permission.plan }); this.active(task);
        input = publicationReadWorkerInput.parse({ version: 1, permission, credentials: material, programs: this.config.programs, maxBytes: lease.bytes });
      } else {
        const original = await state.status(permission.original), prepared = original.prepared; this.active(task);
        if (prepared.version !== 4 || prepared.kind === "read_publication_state") throw hold();
        const material = await credentials.load(prepared.recipe); this.active(task);
        input = publicationReadWorkerInput.parse({ version: 2, permission, recipe: prepared.recipe, credentials: material, programs: this.config.programs, maxBytes: lease.bytes });
      }
      await state.openReadGate(target, task.native.child.stdin); this.active(task);
      await pipeline(Readable.from(pushReadWorkerFrame(input)), task.native.child.stdin, { signal });
      const exit = await task.native.closed; if (exit.code !== 0 || exit.signal !== null) throw hold();
      const death = await processes.proveDeath(task.handle);
      const result = await readBrokerNativeOutput({ lease, attemptId: permission.probeId, maximumBytes: 65536, signal, cleanupFailed: () => { cleanupFailed = true; } });
      const output = publicationReadWorkerOutput.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes)));
      if (!publicationReadWorkerOutputMatches(input, output)) throw hold();
      await state.completeRead(target, publicationReadReceipt.parse({ version: permission.version, permission, handle: task.handle, start: decision.receipt,
        exit: { kind: "exit", code: 0 }, death, outputDigest: result.digest, observation: output.observation })); finished = true;
    } catch (error) {
      if (error instanceof BrokerProcessCleanupFailed) cleanupFailed = true;
      if (!reserved) task.reserved.reject(error instanceof BrokerStateRefused ? error : hold());
      if (reserved) try { await state.markReadUncertain(target, task.child ? "result_unproven" : "launch_unproven"); } catch (error) { failures.push(error); }
      process.stderr.write(JSON.stringify({ event: "crew.broker.read_unproven", jobId: permission.original.jobId, probeId: permission.probeId }) + "\n");
    } finally {
      task.cancellation.abort(); task.child?.stdin.destroy(); task.child?.kill("SIGKILL");
      if (!finished && task.handle) try { await processes.terminate(task.handle); } catch (error) { failures.push(error); }
      if (task.native) try { await task.native.closed; } catch (error) { failures.push(error); }
      if (reserved && !finished) try { await this.cleanup(target); } catch (error) { failures.push(error); }
      if (cleanupFailed) failures.push(hold());
      if (failures.length) throw new AggregateError(failures, "broker_read_cleanup_unproven");
    }
  }
}
