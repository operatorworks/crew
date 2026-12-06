import { realpath } from "node:fs/promises";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerIntent, brokerTarget, brokerRecipeViewMode, type BrokerAttempt } from "./job-broker-contract.ts";
import { brokerWorkerInput, brokerWorkerOutput, brokerWorkerOutputMatches } from "./job-broker-worker-contract.ts";
import { brokerDispatchConfiguration } from "./job-broker-program-contract.ts";
import { brokerWorkerFrame } from "./job-broker-wire.ts";
import { BrokerState, BrokerStateRefused } from "./job-broker-state.ts";
import type { BrokerProcesses } from "./job-broker-processes.ts";
import type { JobPhysicalStarts } from "./job-physical-start.ts";
import type { JobWorkspaces } from "./job-workspace-client.ts";
import type { JobBrokerCredentials } from "./job-broker-credentials.ts";
import type { JobBrokerCandidates } from "./job-broker-candidates.ts";
import type { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { launchBrokerNative, requireProtectedBrokerProgram as protectedProgram } from "./job-broker-native-launch.ts";
import { readBrokerNativeOutput } from "./job-broker-native-output.ts";
import { BrokerLaunchSeals, type BrokerLaunchFence } from "./job-broker-launch-fence.ts";
import { BrokerSources, brokerDispatchSourceTargets } from "./job-broker-sources.ts";
import { BrokerCalls } from "./job-broker-calls.ts";
import { BrokerProcessCleanupFailed } from "./job-broker-processes.ts";

export type BrokerDispatchOptions = { state: BrokerState; processes: BrokerProcesses; starts: JobPhysicalStarts; workspaces: JobWorkspaces;
  credentials: JobBrokerCredentials; candidates: JobBrokerCandidates; configuration: z.infer<typeof brokerDispatchConfiguration> };

const hold = () => new BrokerStateRefused("broker_recovery_required");
type Intent = z.infer<typeof brokerIntent>;
type Lease = z.infer<typeof brokerWorkspaceLease>;
type Task = { intent: Intent; cancellation: AbortController; reserved: ReturnType<typeof Promise.withResolvers<BrokerAttempt>>;
  done: ReturnType<typeof Promise.withResolvers<void>>; child: ChildProcessWithoutNullStreams | null;
  handle: Awaited<ReturnType<BrokerProcesses["observeReady"]>> | null; fence: BrokerLaunchFence; failed: boolean; cleanupFailed: boolean };

/** Read output only after the caller has independently proved the whole
 * native scope dead. No pathname or metadata comes from worker output. */
async function output(lease: Lease, input: z.infer<typeof brokerWorkerInput>, signal: AbortSignal, cleanupFailed: () => void) {
  const { bytes, digest } = await readBrokerNativeOutput({ lease, attemptId: input.intent.attemptId, maximumBytes: 8 * 1024 ** 2, signal, cleanupFailed });
  const value = brokerWorkerOutput.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
  if (!brokerWorkerOutputMatches(input, value)) throw hold(); return { value, digest };
}

/** All dependencies are actual physical services. There is no injectable
 * launch callback, credential fallback, or alternative SQL permission path. */
export class BrokerDispatch {
  private readonly options: BrokerDispatchOptions;
  private readonly sources: BrokerSources;
  private readonly calls: BrokerCalls;
  private readonly config: z.infer<typeof brokerDispatchConfiguration>;
  private readonly tasks = new Map<string, Task>();
  private readonly seals = new BrokerLaunchSeals();
  private admission = Promise.resolve();
  private closed = false;
  constructor(options: BrokerDispatchOptions, sources: BrokerSources, calls: BrokerCalls) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    this.options = options; this.sources = sources; this.calls = calls; this.config = brokerDispatchConfiguration.parse(options.configuration);
  }
  private serial<T>(run: () => Promise<T>) {
    const result = this.admission.then(run); this.admission = result.then(() => {}, () => {}); return result;
  }
  async preflight() {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.versions.node !== "24.22.3" || await realpath(process.execPath) !== this.config.node) throw hold();
    for (const program of [this.config.launcher, this.config.node, this.config.programs.credentialHelper]) await protectedProgram(program, true);
    await protectedProgram(this.config.worker, false); await protectedProgram(this.config.programs.hooksDirectory, false, true);
    await protectedProgram(join(this.config.programs.hooksDirectory, "pre-push"), true);
  }
  inventory() { return [...this.tasks.values()].map(task => ({ target: brokerTarget.strip().parse(task.intent), cleanupFailed: task.failed })); }
  dispatch(input: unknown) {
    if (this.closed || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return Promise.reject(hold());
    const intent = brokerIntent.parse(input), prior = this.tasks.get(intent.attemptId);
    if (prior) {
      if (canonicalDigest(prior.intent) !== canonicalDigest(intent)) return Promise.reject(new BrokerStateRefused("broker_conflict"));
      return this.calls.run({ jobId: intent.jobId, generation: intent.generation }, () => prior.reserved.promise.then(async () => {
        const saved = await this.options.state.lookupIntent(intent); if (!saved) throw hold(); return saved;
      }));
    }
    const cancellation = new AbortController();
    const task: Task = { intent, cancellation, reserved: Promise.withResolvers<BrokerAttempt>(), done: Promise.withResolvers<void>(), child: null, handle: null,
      fence: this.seals.fence({ target: { kind: "original", target: brokerTarget.strip().parse(intent) }, signal: cancellation.signal }), failed: false, cleanupFailed: false };
    const releaseWorker = this.calls.acquireWorker();
    if (!releaseWorker) return Promise.reject(new BrokerStateRefused("broker_busy"));
    task.done.promise.catch(() => {}); this.tasks.set(intent.attemptId, task);
    void this.run(task).then(() => { this.tasks.delete(intent.attemptId); releaseWorker(); task.done.resolve(); }, () => { task.failed = true; task.done.reject(hold()); });
    return task.reserved.promise;
  }
  seal(scope: { jobId: string; generation: number }) {
    this.seals.seal(scope);
    const kills: Promise<unknown>[] = [];
    for (const task of this.tasks.values()) if (task.intent.jobId === scope.jobId && task.intent.generation <= scope.generation) {
      task.cancellation.abort(); task.child?.stdin.destroy(); task.child?.kill("SIGKILL");
      if (task.handle) kills.push(this.options.processes.terminate(task.handle));
    }
    return Promise.allSettled([this.options.state.beginTermination(scope), ...kills]).then(results => {
      if (results.some(result => result.status === "rejected")) throw hold();
    });
  }
  releaseSeal(scope: { jobId: string; generation: number }) { this.seals.release(scope); }
  stopAdmission() { this.closed = true; this.seals.close(); }
  cancelAll() { for (const task of this.tasks.values()) { task.cancellation.abort(); task.child?.stdin.destroy(); task.child?.kill("SIGKILL"); } }
  async settleAll() {
    const results = await Promise.allSettled([...this.tasks.values()].map(task => task.done.promise));
    if (results.some(result => result.status === "rejected")) throw hold();
  }
  async settle(scope: { jobId: string }, attemptId?: string) {
    const results = await Promise.allSettled([...this.tasks.values()].filter(task => task.intent.jobId === scope.jobId && (!attemptId || task.intent.attemptId === attemptId)).map(task => task.done.promise));
    if (results.some(result => result.status === "rejected")) throw hold();
  }
  private launch(task: Task, lease: Lease) {
    return this.serial(async () => {
      const { state } = this.options, intent = task.intent, target = brokerTarget.strip().parse(intent);
      await state.assertHotLaunch(target, task.fence);
      if (!task.fence.allows({ kind: "original", target })) throw hold();
      return launchBrokerNative({ task, attemptId: intent.attemptId, jobId: intent.jobId, configuration: this.config, worker: this.config.worker,
        lease, mode: brokerRecipeViewMode(intent.prepared.recipe), recordExit: observed => state.recordExit(target, observed) });
    });
  }
  private async run(task: Task) {
    const { state, processes, starts, workspaces, credentials, candidates } = this.options;
    const intent = task.intent, target = brokerTarget.strip().parse(intent), signal = task.cancellation.signal;
    let source: Awaited<ReturnType<JobBrokerCandidates["open"]>> | null = null;
    let launched: Awaited<ReturnType<BrokerDispatch["launch"]>> | null = null;
    let handle: Awaited<ReturnType<BrokerProcesses["observeReady"]>> | null = null;
    let ticket: ReturnType<BrokerSources["dispatch"]> | null = null;
    let reserved = false, finished = false, step = "reserve";
    const failures: unknown[] = [];
    try {
      if (this.closed) throw hold();
      const retained = await state.lookupIntent(intent);
      if (retained) { reserved = true; task.reserved.resolve(retained); return; }
      step="sql_inspection"; const inspection = await starts.inspect(target);
      signal.throwIfAborted(); if (inspection.kind !== "unclaimed") throw hold();
      step="source_admission";
      ticket = this.sources.dispatch({ scope: intent, originals: brokerDispatchSourceTargets(intent), signal });
      await ticket.ready;
      // Inspection prevents a missing or spent SQL identity from creating a
      // fresh physical attempt. Only the later claim of a real Ready handle
      // can authorize its gate. Reservation rechecks authority after the await.
      step="reserve";
      signal.throwIfAborted(); if (this.closed) throw hold();
      const saved = await state.reserve(intent, task.fence); reserved = true; task.reserved.resolve(saved.attempt);
      if (!saved.fresh) return;
      step="preflight"; await this.preflight(); signal.throwIfAborted();
      step="workspace"; const lease = await workspaces.allocateBroker(intent.jobId);
      if (canonicalDigest(lease) !== intent.prepared.workspaceLeaseDigest || lease.credentialUid !== this.config.credentialUid || lease.credentialGid !== this.config.credentialGid) throw hold();
      signal.throwIfAborted();
      if (intent.prepared.recipe.kind === "commit") source = await candidates.open(intent.prepared.recipe.candidate, signal);
      signal.throwIfAborted(); step="launch"; launched = await this.launch(task, lease);
      step="observe_handle"; handle = await processes.observeReady(await launched.ready, { lease, mode: brokerRecipeViewMode(intent.prepared.recipe) }); task.handle = handle;
      step="retain_handle"; await state.retainHandle(target, handle); signal.throwIfAborted();
      const registry = await state.snapshot();
      step="sql_claim"; const decision = await starts.claim({ ...target, installationId: registry.installationId, instanceId: registry.instanceId, nonce: launched.nonce });
      step="spend_gate"; await state.spendGate(target, decision); signal.throwIfAborted();
      step="credentials"; const material = await credentials.load(intent.prepared.recipe); signal.throwIfAborted();
      const common = { version: 1, intent, programs: this.config.programs, maxBytes: lease.bytes, credentials: material };
      step="worker_input"; const input = brokerWorkerInput.parse(source ? { ...common, kind: "candidate_commit", manifest: source.manifest } : { ...common, kind: "recipe" });
      step="open_gate"; await state.openGate(target, launched.child.stdin); signal.throwIfAborted();
      step="send_input"; await pipeline(Readable.from(brokerWorkerFrame(input, source ? source.blobs() : (async function* () {})())), launched.child.stdin, { signal });
      step="worker_exit"; const exit = await launched.closed; if (exit.code !== 0 || exit.signal) throw hold();
      step="scope_death"; const death = await processes.proveDeath(handle);
      step="output"; const result = await output(lease, input, signal, () => { task.cleanupFailed = true; });
      step="completion"; await state.complete(target, { result: result.value.result, exit: { kind: "exit", code: 0 }, death, outputDigest: result.digest, worker: { version: 1, recipeDigest: result.value.recipeDigest, factsDigest: canonicalDigest(result.value.facts), facts: result.value.facts } }); finished = true;
    } catch (error) {
      if (error instanceof BrokerProcessCleanupFailed) task.cleanupFailed = true;
      if (!reserved) task.reserved.reject(error instanceof BrokerStateRefused ? error : hold());
      process.stderr.write(JSON.stringify({ event: reserved ? "crew.broker.attempt_uncertain" : "crew.broker.dispatch_refused", jobId: intent.jobId, attemptId: intent.attemptId,
        phase: launched ? "result_unproven" : "launch_unproven", step, exitCode: launched?.child.exitCode ?? null, signal: launched?.child.signalCode ?? null }) + "\n");
      if (reserved) try { await state.markUncertain(target, launched ? "result_unproven" : "launch_unproven"); } catch (error) { failures.push(error); }
    } finally {
      task.cancellation.abort(); task.child?.stdin.destroy();
      if (launched) {
        launched.child.kill("SIGKILL");
        // State damage cannot prevent killing a handle already observed by
        // this manager. Persistence failures still keep cleanup unproven.
        if (!finished && handle) try { await processes.terminate(handle); } catch (error) { failures.push(error); }
        if (!finished) try {
          const current = await state.status(target), phase = current.phase;
          if (phase.kind !== "uncertain") throw hold();
          if ("handle" in phase.launch) await state.recordDeath(target, await processes.terminate(phase.launch.handle));
          else {
            let scope;
            if (phase.launch.kind === "scoped") scope = phase.launch.scope;
            else {
              const found = (await processes.inventory()).find(scope => scope.attemptId === intent.attemptId);
              if (!found || (!handle && (!found.populated || !found.pids.length))) throw hold();
              scope = await processes.discoverScope({ attemptId: found.attemptId, cgroupInode: found.cgroupInode }); await state.retainDiscoveredScope(target, scope);
            }
            await state.recordDeath(target, await processes.terminateDiscovered(scope));
          }
        } catch (error) { failures.push(error); }
        try { await launched.closed; } catch (error) { failures.push(error); }
      }
      if (source) try { await source.close(); } catch (error) { failures.push(error); }
      ticket?.finish(!task.cleanupFailed && failures.length === 0);
      if (task.cleanupFailed) failures.push(hold());
      if (failures.length) {
        process.stderr.write(JSON.stringify({ event: "crew.broker.cleanup_unproven", jobId: intent.jobId, attemptId: intent.attemptId, failures: failures.length }) + "\n");
        throw new AggregateError(failures, "broker_cleanup_unproven");
      }
    }
  }
}
