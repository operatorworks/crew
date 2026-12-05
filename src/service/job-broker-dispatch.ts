import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { constants as osConstants } from "node:os";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerIntent, brokerTarget, brokerRecipeViewMode, type BrokerAttempt } from "./job-broker-contract.ts";
import { brokerLaunchReceipt } from "./job-broker-launch-contract.ts";
import { brokerWorkerDiagnostic, brokerWorkerInput, brokerWorkerOutput, brokerWorkerOutputMatches } from "./job-broker-worker-contract.ts";
import { brokerDispatchConfiguration } from "./job-broker-program-contract.ts";
import { brokerWorkerFrame } from "./job-broker-wire.ts";
import { BrokerState, BrokerStateRefused } from "./job-broker-state.ts";
import type { BrokerProcesses } from "./job-broker-processes.ts";
import type { JobPhysicalStarts } from "./job-physical-start.ts";
import type { JobWorkspaces } from "./job-workspace-client.ts";
import type { JobBrokerCredentials } from "./job-broker-credentials.ts";
import type { JobBrokerCandidates } from "./job-broker-candidates.ts";
import type { brokerWorkspaceLease } from "./job-workspace-contract.ts";

export type BrokerDispatchOptions = { state: BrokerState; processes: BrokerProcesses; starts: JobPhysicalStarts; workspaces: JobWorkspaces;
  credentials: JobBrokerCredentials; candidates: JobBrokerCandidates; configuration: z.infer<typeof brokerDispatchConfiguration> };
const hold = () => new BrokerStateRefused("broker_recovery_required");
type Intent = z.infer<typeof brokerIntent>;
type Lease = z.infer<typeof brokerWorkspaceLease>;
type Task = { intent: Intent; cancellation: AbortController; reserved: ReturnType<typeof Promise.withResolvers<BrokerAttempt>>;
  done: ReturnType<typeof Promise.withResolvers<void>>; child: ChildProcessWithoutNullStreams | null; failed: boolean };

async function protectedProgram(path: string, executable: boolean, directory = false) {
  if (await realpath(path) !== path) throw hold();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = await lstat(parent); if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw hold();
    if (parent === "/") break;
  }
  const info = await lstat(path);
  if (info.uid !== 0 || (info.mode & 0o022) || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || (executable && !(info.mode & 0o111)))) throw hold();
}

/** Read output only after the caller has independently proved the whole
 * native scope dead. No pathname or metadata comes from worker output. */
async function output(lease: Lease, input: z.infer<typeof brokerWorkerInput>, signal: AbortSignal) {
  const handles: FileHandle[] = [];
  try {
    const root = await open(lease.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(root);
    const info = await root.stat({ bigint: true });
    if (info.uid !== 0n || (info.mode & 0o7777n) !== 0o700n || info.dev.toString() !== lease.device || info.ino.toString() !== lease.rootInode) throw hold();
    let parent = root;
    for (const name of ["output", input.intent.attemptId]) {
      const child = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(child);
      const metadata = await child.stat({ bigint: true });
      if (metadata.uid !== BigInt(lease.credentialUid) || metadata.gid !== BigInt(lease.credentialGid) || metadata.dev.toString() !== lease.device || (metadata.mode & 0o7777n) !== 0o700n) throw hold();
      parent = child;
    }
    const file = await open(`/proc/self/fd/${parent.fd}/result.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); handles.push(file);
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(lease.credentialUid) || before.gid !== BigInt(lease.credentialGid) || before.nlink !== 1n ||
      (before.mode & 0o7777n) !== 0o400n || before.dev.toString() !== lease.device || before.size < 1n || before.size > 8n * 1024n ** 2n) throw hold();
    const chunks: Buffer[] = []; let size = 0;
    for (;;) {
      signal.throwIfAborted(); const buffer = Buffer.alloc(65536), next = await file.read(buffer, 0, buffer.length, null);
      if (!next.bytesRead) break; size += next.bytesRead; if (size > Number(before.size)) throw hold(); chunks.push(buffer.subarray(0, next.bytesRead));
    }
    const after = await file.stat({ bigint: true });
    if (size !== Number(before.size) || after.nlink !== 1n || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.size !== before.size) throw hold();
    const bytes = Buffer.concat(chunks), value = brokerWorkerOutput.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
    if (!brokerWorkerOutputMatches(input, value)) throw hold();
    return { value, digest: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    const results = await Promise.allSettled(handles.map(file => file.close()));
    if (results.some(result => result.status === "rejected")) throw hold();
  }
}

/** All dependencies are actual physical services. There is no injectable
 * launch callback, credential fallback, or alternative SQL permission path. */
export class BrokerDispatch {
  private readonly options: BrokerDispatchOptions;
  private readonly config: z.infer<typeof brokerDispatchConfiguration>;
  private readonly tasks = new Map<string, Task>();
  private admission = Promise.resolve();
  private closed = false;
  constructor(options: BrokerDispatchOptions) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    this.options = options; this.config = brokerDispatchConfiguration.parse(options.configuration);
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
    if (prior) return this.options.state.reserve(intent).then(saved => saved.attempt);
    const task: Task = { intent, cancellation: new AbortController(), reserved: Promise.withResolvers<BrokerAttempt>(), done: Promise.withResolvers<void>(), child: null, failed: false };
    task.done.promise.catch(() => {}); this.tasks.set(intent.attemptId, task);
    void this.run(task).then(() => { this.tasks.delete(intent.attemptId); task.done.resolve(); }, () => { task.failed = true; task.done.reject(hold()); });
    return task.reserved.promise;
  }
  seal(scope: { jobId: string; generation: number }) {
    return this.serial(async () => {
      try { await this.options.state.beginTermination(scope); }
      finally { for (const task of this.tasks.values()) if (task.intent.jobId === scope.jobId) { task.cancellation.abort(); task.child?.stdin.destroy(); } }
    });
  }
  stopAdmission() { this.closed = true; }
  cancelAll() { for (const task of this.tasks.values()) { task.cancellation.abort(); task.child?.stdin.destroy(); } }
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
      const { state } = this.options, intent = task.intent;
      const saved = await state.status(brokerTarget.strip().parse(intent)), registry = await state.snapshot();
      if (saved.phase.kind !== "intent" || !registry.jobs.some(job => job.jobId === intent.jobId && job.generation === intent.generation && job.phase === "active")) throw hold();
      task.cancellation.signal.throwIfAborted(); if (this.closed) throw hold();
      const nonce = randomBytes(32).toString("hex"), config = this.config;
      const child = spawn(config.launcher, [config.cgroupRoot, intent.attemptId, String(config.credentialUid), String(config.credentialGid), config.node, config.worker,
        nonce, lease.root, String(lease.projectId), lease.rootInode, brokerRecipeViewMode(intent.prepared.recipe), String(process.pid)], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
      task.child = child;
      const ready = Promise.withResolvers<z.infer<typeof brokerLaunchReceipt>>(), closed = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
      let pending = Buffer.alloc(0), received = false, diagnostics = 0;
      const fail = () => { clearTimeout(timer); ready.reject(hold()); task.cancellation.abort(); child.stdin.destroy(); child.kill("SIGKILL"); };
      const timer = setTimeout(fail, 10000);
      child.stdin.on("error", () => {});
      child.once("error", fail);
      let diagnosticBytes=Buffer.alloc(0);
      child.stderr.on("data", bytes => {
        diagnostics += bytes.length;if(diagnostics>16384){fail();return;}
        diagnosticBytes=Buffer.concat([diagnosticBytes,bytes]);
        for(let newline=diagnosticBytes.indexOf(10);newline>=0;newline=diagnosticBytes.indexOf(10)) {
          const line=diagnosticBytes.subarray(0,newline);diagnosticBytes=diagnosticBytes.subarray(newline+1);
          try {const diagnostic=brokerWorkerDiagnostic.safeParse(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(line)));
            if(diagnostic.success)process.stderr.write(JSON.stringify({...diagnostic.data,jobId:intent.jobId,attemptId:intent.attemptId})+"\n");
          } catch {}
        }
      });
      child.stdout.on("data", bytes => {
        if (received || pending.length + bytes.length > 16384) { fail(); return; }
        pending = Buffer.concat([pending, bytes]); const newline = pending.indexOf(10); if (newline < 0) return;
        try {
          if (newline !== pending.length - 1) throw hold();
          const value = brokerLaunchReceipt.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pending.subarray(0, newline))));
          if (value.attemptId !== intent.attemptId || value.nonce !== nonce || value.pid !== child.pid) throw hold();
          received = true; clearTimeout(timer); ready.resolve(value);
        } catch { fail(); }
      });
      const cancel = () => fail(); task.cancellation.signal.addEventListener("abort", cancel, { once: true });
      child.once("close", (code, signal) => {
        clearTimeout(timer); task.cancellation.signal.removeEventListener("abort", cancel); ready.reject(hold());
        const observed = code !== null && signal === null ? { kind: "exit", code } :
          code === null && signal !== null ? { kind: "signal", signal: osConstants.signals[signal] } : null;
        void Promise.resolve().then(() => state.recordExit(brokerTarget.strip().parse(intent), observed)).then(
          () => closed.resolve({ code, signal }), () => closed.reject(hold()));
      });
      ready.promise.catch(() => {}); closed.promise.catch(() => {});
      return { child, ready: ready.promise, closed: closed.promise, nonce };
    });
  }
  private async run(task: Task) {
    const { state, processes, starts, workspaces, credentials, candidates } = this.options;
    const intent = task.intent, target = brokerTarget.strip().parse(intent), signal = task.cancellation.signal;
    let source: Awaited<ReturnType<JobBrokerCandidates["open"]>> | null = null;
    let launched: Awaited<ReturnType<BrokerDispatch["launch"]>> | null = null;
    let handle: Awaited<ReturnType<BrokerProcesses["observeReady"]>> | null = null;
    let reserved = false, finished = false, step = "reserve";
    const failures: unknown[] = [];
    try {
      const saved = await this.serial(() => { if (this.closed) throw hold(); return state.reserve(intent); }); reserved = true; task.reserved.resolve(saved.attempt);
      if (!saved.fresh) return;
      step="preflight"; await this.preflight(); signal.throwIfAborted();
      step="workspace"; const lease = await workspaces.allocateBroker(intent.jobId);
      if (canonicalDigest(lease) !== intent.prepared.workspaceLeaseDigest || lease.credentialUid !== this.config.credentialUid || lease.credentialGid !== this.config.credentialGid) throw hold();
      signal.throwIfAborted();
      if (intent.prepared.recipe.kind === "commit") source = await candidates.open(intent.prepared.recipe.candidate, signal);
      signal.throwIfAborted(); step="launch"; launched = await this.launch(task, lease);
      step="observe_handle"; handle = await processes.observeReady(await launched.ready, { lease, mode: brokerRecipeViewMode(intent.prepared.recipe) });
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
      step="output"; const result = await output(lease, input, signal);
      step="completion"; await state.complete(target, { result: result.value.result, exit: { kind: "exit", code: 0 }, death, outputDigest: result.digest, worker: { version: 1, recipeDigest: result.value.recipeDigest, factsDigest: canonicalDigest(result.value.facts), facts: result.value.facts } }); finished = true;
    } catch (error) {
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
      if (failures.length) {
        process.stderr.write(JSON.stringify({ event: "crew.broker.cleanup_unproven", jobId: intent.jobId, attemptId: intent.attemptId, failures: failures.length }) + "\n");
        throw new AggregateError(failures, "broker_cleanup_unproven");
      }
    }
  }
}
