import type { MemberStore } from "./store.ts";
import type { JobEffects } from "./job-effects.ts";
import { JobOperations, type JobOperation } from "./job-operations.ts";
import { JobRecoveryResults } from "./job-recovery-results.ts";
import { JobRecovery } from "./job-recovery.ts";
import { pushReadPermissionTarget, pushReadbackCompletion } from "./job-push-readback-contract.ts";
import { brokerPushReadTerminal } from "./job-broker-read-state-contract.ts";

type Dependencies = { store: Pick<MemberStore, "transaction">; effects: Pick<JobEffects, "readDispatch" | "readStatus" | "readRetire"> };

/** One bounded recovery step. SQL alone selects identities and due times;
 * repeated dispatch uses that same permission, never a replacement write. */
export class JobPushReconciliation {
  private readonly operations = new JobOperations();
  private readonly results = new JobRecoveryResults();
  private readonly dependencies: Dependencies;
  constructor(dependencies: Dependencies) { this.dependencies = dependencies; }
  async step(operation: JobOperation) {
    if (operation.kind !== "push_commit" || operation.backend !== "broker" || operation.prepared?.version !== 3) return;
    const { store, effects } = this.dependencies, key = { ownerId: operation.ownerId, jobId: operation.jobId, operationId: operation.operationId };
    const job = { ownerId: key.ownerId, jobId: key.jobId };
    const saved = await store.transaction(db => this.operations.pushReadback(db, key));
    for (const probe of saved?.probes ?? []) if (probe.kind === "settled" && probe.permission.probeId !== saved?.verified?.probeId) {
      const result = await effects.readRetire(pushReadPermissionTarget(probe.permission));
      if (result.kind === "held") return;
    }
    if (operation.delivered || operation.state.kind !== "dispatched" && operation.state.kind !== "uncertain") return;
    if (await store.transaction(db => this.results.get(db, operation))) return;
    let journal = await store.transaction(db => this.operations.advancePushReadback(db, key));
    const pending = journal.probes.at(-1);
    if (pending && pending.kind !== "settled") {
      // Root inspects committed SQL first. Claimed/revoked/repeated IDs can
      // only join or clean up retained history; none grants another fork.
      await effects.readDispatch(pending.permission);
      const observed = await effects.readStatus(pushReadPermissionTarget(pending.permission));
      if (!observed.settled) return;
      const proof = brokerPushReadTerminal(observed.probe); if (!proof) return;
      journal = await store.transaction(db => this.operations.recordPushReadback(db, { ...key, terminal: proof }));
      if (journal.verified?.probeId !== pending.permission.probeId) {
        const result = await effects.readRetire(pushReadPermissionTarget(pending.permission));
        if (result.kind === "held") return;
      }
    }
    if (!journal.verified) return;
    const selected = journal.probes.find(probe => probe.permission.probeId === journal.verified?.probeId);
    if (!selected) return;
    const observed = await effects.readStatus(pushReadPermissionTarget(selected.permission));
    if (!observed.settled || observed.probe.phase.kind !== "completed") return;
    const completion = pushReadbackCompletion(journal, observed.probe.phase.receipt); if (!completion) return;
    await store.transaction(async db => {
      await this.results.record(db, { ...job, observation: completion });
      await new JobRecovery().open(db, job);
    });
  }
}
