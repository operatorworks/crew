import type { z } from "zod";
import type { MemberStore } from "./store.ts";
import type { JobEffects } from "./job-effects.ts";
import { JobOperations, type JobOperation } from "./job-operations.ts";
import { JobRecoveryResults } from "./job-recovery-results.ts";
import { JobRecovery } from "./job-recovery.ts";
import { pushReadPermissionTarget, pushReadTerminal, pushReadbackCompletion } from "./job-push-readback-contract.ts";
import type { BrokerPushReadProbe } from "./job-broker-read-state-contract.ts";

type Dependencies = { store: Pick<MemberStore, "transaction">; effects: Pick<JobEffects, "readDispatch" | "readStatus"> };

function terminal(probe: BrokerPushReadProbe): z.infer<typeof pushReadTerminal> | null {
  const { phase } = probe;
  if (phase.kind === "completed") return pushReadTerminal.parse({ kind: "read", receipt: phase.receipt });
  if (phase.kind === "never_launched") return pushReadTerminal.parse({ kind: "never_launched", receipt: phase.receipt });
  if (phase.kind !== "uncertain" || !phase.death || phase.launch.kind === "intent" || phase.launch.kind === "not_started") return null;
  return pushReadTerminal.parse({ kind: "interrupted", receipt: { version: 1, permission: probe.permission,
    launch: phase.launch, death: phase.death, exit: phase.closeObservation ?? { kind: "unobserved" }, reason: phase.reason } });
}

/** One bounded recovery step. SQL alone selects identities and due times;
 * repeated dispatch uses that same permission, never a replacement write. */
export class JobPushReconciliation {
  private readonly operations = new JobOperations();
  private readonly results = new JobRecoveryResults();
  private readonly dependencies: Dependencies;
  constructor(dependencies: Dependencies) { this.dependencies = dependencies; }
  async step(operation: JobOperation) {
    if (operation.kind !== "push_commit" || operation.backend !== "broker" || operation.prepared?.version !== 3 || operation.delivered ||
        operation.state.kind !== "dispatched" && operation.state.kind !== "uncertain") return;
    const { store, effects } = this.dependencies, key = { ownerId: operation.ownerId, jobId: operation.jobId, operationId: operation.operationId };
    const job = { ownerId: key.ownerId, jobId: key.jobId };
    if (await store.transaction(db => this.results.get(db, operation))) return;
    let journal = await store.transaction(db => this.operations.advancePushReadback(db, key));
    const pending = journal.probes.at(-1);
    if (pending && pending.kind !== "settled") {
      // Root inspects committed SQL first. Claimed/revoked/repeated IDs can
      // only join or clean up retained history; none grants another fork.
      await effects.readDispatch(pending.permission);
      const observed = await effects.readStatus(pushReadPermissionTarget(pending.permission));
      if (!observed.settled) return;
      const proof = terminal(observed.probe); if (!proof) return;
      journal = await store.transaction(db => this.operations.recordPushReadback(db, { ...key, terminal: proof }));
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
