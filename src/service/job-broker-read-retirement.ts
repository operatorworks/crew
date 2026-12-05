import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { BrokerStateRefused, type BrokerState } from "./job-broker-state.ts";
import type { BrokerProcesses } from "./job-broker-processes.ts";
import type { JobPhysicalStarts } from "./job-physical-start.ts";
import type { JobWorkspaces } from "./job-workspace-client.ts";
import type { BrokerReadDispatch } from "./job-broker-read-dispatch.ts";
import { BrokerReadRemovalSession, BrokerReadRemovalFailure } from "./job-broker-read-removal.ts";
import { brokerReadRemovalPlan, brokerReadRemovalCertificate, brokerReadRetirementResult } from "./job-broker-read-removal-contract.ts";
import { brokerPushReadTerminal } from "./job-broker-read-state-contract.ts";
import { pushReadTarget, pushReadPermissionTarget } from "./job-push-readback-contract.ts";

type Target = z.infer<typeof pushReadTarget>;
type Result = z.infer<typeof brokerReadRetirementResult>;
type Options = { state: BrokerState; starts: JobPhysicalStarts; processes: BrokerProcesses;
  workspaces: JobWorkspaces; dispatch: BrokerReadDispatch; cgroupRoot: string };
type Task = { target: Target; session: BrokerReadRemovalSession | null; failed: boolean;
  retainFailure: boolean;
  done: ReturnType<typeof Promise.withResolvers<Result>> };
const hold = () => new BrokerStateRefused("broker_recovery_required");

/** One Root owner for committed eligibility, durable physical intent, removal
 * and retries. Callers provide only an existing exact permission target. */
export class BrokerReadRetirement {
  private readonly options: Options;
  private readonly tasks = new Map<string, Task>();
  private readonly controls = new Map<string, Promise<void>>();
  private readonly awaitingAcknowledgment = new Set<string>();
  private readonly verifiedUnlaunched = new Set<string>();
  private stopping = false;
  private maintenance: ReturnType<typeof setTimeout> | null = null;
  private maintenanceStopped = false;
  private cursor = 0;
  constructor(options: Options) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    this.options = options;
  }
  control<T>(jobId: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.controls.get(jobId) ?? Promise.resolve(), result = prior.then(operation);
    const settled = result.then(() => {}, () => {}); this.controls.set(jobId, settled);
    void settled.then(() => { if (this.controls.get(jobId) === settled) this.controls.delete(jobId); });
    return result;
  }
  inventory() { return [...this.tasks.values()].map(task => ({ target: task.target, cleanupFailed: task.failed })); }
  pending(input: unknown) {
    const target = pushReadTarget.parse(input), task = this.tasks.get(target.probeId);
    if (task && canonicalDigest(task.target) !== canonicalDigest(target)) throw new BrokerStateRefused("broker_conflict");
    return task?.done.promise ?? null;
  }
  retire(input: unknown): Promise<Result> {
    const target = pushReadTarget.parse(input), prior = this.tasks.get(target.probeId);
    if (this.stopping) return Promise.reject(hold());
    if (prior && canonicalDigest(prior.target) !== canonicalDigest(target)) return Promise.reject(new BrokerStateRefused("broker_conflict"));
    if (prior && !prior.failed) return prior.done.promise;
    if (!prior && this.tasks.size >= 4) return Promise.reject(new BrokerStateRefused("broker_busy"));
    const task: Task = { target, session: null, failed: false, retainFailure: false, done: Promise.withResolvers<Result>() };
    void task.done.promise.catch(() => {}); this.tasks.set(target.probeId, task);
    void this.control(target.original.jobId, async () => {
      if (prior?.session) { task.session = prior.session; await prior.session.close(); task.session = null; }
      return this.run(task);
    }).then(result => { this.tasks.delete(target.probeId); task.done.resolve(result); }, (error: unknown) => {
      if (error instanceof BrokerReadRemovalFailure) task.session = error.session;
      task.failed = true;
      if (!task.retainFailure && !task.session) this.tasks.delete(target.probeId);
      task.done.reject(hold());
    });
    return task.done.promise;
  }
  private async run(task: Task): Promise<Result> {
    const { state, starts, processes, dispatch, workspaces, cgroupRoot } = this.options, { target } = task;
    await dispatch.settle(target.original, target.probeId);
    const probe = await state.readStatus(target);
    task.retainFailure = !!probe.physical;
    if (probe.physical?.kind === "removed") {
      task.session = await BrokerReadRemovalSession.resume({ cgroupRoot, plan: probe.physical.certificate.plan });
      try { await task.session.assertAbsent(); } finally { await task.session.close(); }
      return { kind: "removed", target, certificateDigest: canonicalDigest(probe.physical.certificate) };
    }
    let plan: z.infer<typeof brokerReadRemovalPlan>;
    if (probe.physical?.kind === "removing") {
      plan = probe.physical.plan;
      task.session = await BrokerReadRemovalSession.resume({ cgroupRoot, plan });
    } else {
      const inspection = await starts.inspectPushReadRetirement(target);
      if (inspection.kind === "held") return { kind: "held", target, reason: "not_terminal" };
      const terminal = brokerPushReadTerminal(probe);
      if (!terminal || canonicalDigest(terminal) !== canonicalDigest(inspection.terminal)) throw hold();
      if (inspection.kind === "selected") { this.awaitingAcknowledgment.add(target.probeId); return { kind: "held", target, reason: "selected_unacknowledged" }; }
      if (terminal.kind === "never_launched") {
        const lease = await workspaces.inspectBroker(target.original.jobId);
        task.session = await BrokerReadRemovalSession.neverLaunched({ cgroupRoot, lease, terminal });
        await task.session.close(); this.verifiedUnlaunched.add(target.probeId);
        return { kind: "never_launched", target, proofDigest: terminal.receipt.proofDigest };
      }
      if (terminal.kind === "interrupted" && !("handle" in terminal.receipt.launch)) {
        return { kind: "held", target, reason: "views_unproven" };
      }
      const lease = await workspaces.inspectBroker(target.original.jobId);
      const prepared = await BrokerReadRemovalSession.prepare({ cgroupRoot, processes, lease, terminal,
        authority: inspection.kind === "nonselected" ? { kind: "nonselected" } : { kind: "acknowledged",
          completionDigest: canonicalDigest(inspection.completion), acknowledgmentDigest: canonicalDigest(inspection.acknowledgment) } });
      task.session = prepared.session; plan = prepared.plan;
      try { await state.beginReadRemoval({ target, inspection, plan }); }
      catch (error) { await task.session.close(); throw error; }
    }
    try { await task.session.remove({ plan, processes }); } finally { await task.session.close(); }
    const body = { version: 1, plan, absent: { scope: true, home: true, tmp: true, output: true } };
    const certificate = brokerReadRemovalCertificate.parse({ ...body, evidenceDigest: canonicalDigest(body) });
    await state.finishReadRemoval({ target, certificate });
    this.awaitingAcknowledgment.delete(target.probeId);
    return { kind: "removed", target, certificateDigest: canonicalDigest(certificate) };
  }
  async resumeExisting(scope?: { jobId: string }) {
    const registry = await this.options.state.snapshot();
    for (const attempt of registry.attempts) if (!scope || attempt.jobId === scope.jobId) {
      for (const probe of attempt.reads ?? []) if (probe.physical?.kind === "removing") await this.retire(pushReadPermissionTarget(probe.permission));
    }
  }
  async drainBefore(input: unknown) {
    const target = pushReadTarget.parse(input), attempt = await this.options.state.status(target.original);
    for (const probe of attempt.reads ?? []) {
      if (probe.permission.probeId === target.probeId || probe.physical?.kind === "removed") continue;
      if (!brokerPushReadTerminal(probe)) throw hold();
      const result = await this.retire(pushReadPermissionTarget(probe.permission));
      if (result.kind === "held") throw hold();
    }
  }
  startMaintenance() {
    if (this.maintenance || this.stopping || this.maintenanceStopped) return;
    const tick = async () => {
      this.maintenance = null;
      if (this.stopping || this.maintenanceStopped) return;
      try {
        const registry = await this.options.state.snapshot();
        const candidates = registry.attempts.flatMap(attempt => (attempt.reads ?? []).filter(probe => {
          if (probe.physical?.kind === "removed") return false;
          if (this.verifiedUnlaunched.has(probe.permission.probeId)) return false;
          if (this.awaitingAcknowledgment.has(probe.permission.probeId) &&
            (attempt.phase.kind !== "retired" || !attempt.phase.reconciliation)) return false;
          const terminal = brokerPushReadTerminal(probe);
          return terminal && !(terminal.kind === "interrupted" && !("handle" in terminal.receipt.launch));
        }));
        if (candidates.length) {
          const failed = this.inventory().find(task => task.cleanupFailed);
          const probe = candidates.find(probe => probe.physical?.kind === "removing" || probe.permission.probeId === failed?.target.probeId) ?? candidates[this.cursor++ % candidates.length];
          if (probe && !this.stopping && !this.maintenanceStopped) await this.retire(pushReadPermissionTarget(probe.permission));
        }
      } catch { process.stderr.write('{"event":"crew.broker.read_cleanup_deferred"}\n'); }
      if (!this.stopping && !this.maintenanceStopped) { this.maintenance = setTimeout(() => { void tick(); }, 5000); this.maintenance.unref(); }
    };
    this.maintenance = setTimeout(() => { void tick(); }, 5000); this.maintenance.unref();
  }
  stopMaintenance() { if (this.maintenance) clearTimeout(this.maintenance); this.maintenance = null; this.maintenanceStopped = true; }
  async settle(scope?: { jobId: string }) {
    const results = await Promise.allSettled([...this.tasks.values()].filter(task => !scope || task.target.original.jobId === scope.jobId).map(task => task.done.promise));
    if (results.some(result => result.status === "rejected")) throw hold();
  }
  async shutdown() { this.stopMaintenance(); this.stopping = true; await this.settle(); }
}
