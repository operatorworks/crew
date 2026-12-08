import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { restoredAuthorityImport } from "./job-authority-import-contract.ts";
import { brokerRegistryIdentity } from "./job-broker-contract.ts";
import { brokerHistoryPolicy, brokerPrivateRegistry } from "./job-broker-history-contract.ts";
import { lookupBrokerArchive, collectBrokerHistoryFacts, validateBrokerHistoryFacts, findBrokerHistoryOriginal } from "./job-broker-history-lookup.ts";
import { runtimeRegistry } from "./job-runtime-contract.ts";
import { sourceOperationTarget, sourceOperationObservation, sourceOperationObservationMatches } from "./job-operation-observation-contract.ts";
import { restoredHistorySelector, restoredHistorySource, restoredOperationObservation, type JobHistory, type historyOperationResult } from "./job-restored-history-contract.ts";
import { RestoredHistoryFiles } from "./job-restored-history-files.ts";

const refuse = (): never => { throw new Error("restored_history_required"); };
type Restoration = z.infer<typeof restoredAuthorityImport>;

/** Original receipts are observations only. Imported floors select this reader;
 * source absence or corruption can never fall through to current execution. */
export class RestoredJobHistory implements JobHistory {
  private readonly restoration: Restoration | null;
  private readonly selector: z.infer<typeof restoredHistorySelector> | null;
  private tail = Promise.resolve();
  constructor(input: { currentBroker: z.infer<typeof brokerRegistryIdentity>; restoration: Restoration | null;
    selector: z.infer<typeof restoredHistorySelector> | null }) {
    this.restoration = input.restoration && restoredAuthorityImport.parse(input.restoration);
    this.selector = input.selector && restoredHistorySelector.parse(input.selector);
    if (this.restoration && canonicalDigest(this.restoration.targetBroker) !== canonicalDigest(brokerRegistryIdentity.parse(input.currentBroker)) ||
        this.selector && !this.restoration) return refuse();
  }
  operation(input: z.infer<typeof sourceOperationTarget>): Promise<z.infer<typeof historyOperationResult>> {
    const target = sourceOperationTarget.parse(input), restoration = this.restoration;
    const floor = restoration?.floors.find(floor => floor.jobId === target.input.jobId);
    if (!floor || target.input.generation > floor.generation) return Promise.resolve({ kind: "current" });
    const selector = this.selector;
    if (!restoration || !selector) return Promise.reject(new Error("restored_history_required"));
    // Bound memory for capture metadata independently of current launch queues.
    const result = this.tail.then(async () => {
      const files = await RestoredHistoryFiles.open({ restoration, selector });
      try {
        const marker = await files.read(selector.brokerRootId, ["broker-instance.json"], brokerHistoryPolicy.aliasBytes);
        const source = await files.read(selector.brokerRootId, ["broker.json"], brokerHistoryPolicy.activeBytes);
        if (marker.kind !== "found" || source.kind !== "found" ||
            canonicalDigest(brokerRegistryIdentity.parse(marker.value)) !== canonicalDigest(restoration.sourceBroker)) return refuse();
        const broker = brokerPrivateRegistry.parse(source.value);
        if (canonicalDigest(brokerRegistryIdentity.strip().parse(broker)) !== canonicalDigest(restoration.sourceBroker)) return refuse();
        let observation: z.infer<typeof sourceOperationObservation>;
        if (target.backend === "broker") {
          const lookup = (namespace: "operations" | "physical", id: string) => lookupBrokerArchive({ identity: restoration.sourceBroker, namespace, id,
            read: (namespace, id, maximum) => files.read(selector.brokerRootId, ["history", namespace, id.slice(0, 2), id + ".json"], maximum, 0o400) });
          const facts = await collectBrokerHistoryFacts({ kind: "original", target: target.input },
            { lookupOperation: id => lookup("operations", id), lookupPhysical: id => lookup("physical", id) });
          const attempt = findBrokerHistoryOriginal(target.input, broker, validateBrokerHistoryFacts(facts, broker));
          if (!attempt) return refuse();
          observation = sourceOperationObservation.parse({ backend: "broker", attempt });
        } else {
          const value = await files.read(selector.runtimeRootId, ["runtime.json"], 32 * 1024 ** 2);
          if (value.kind !== "found") return refuse();
          const runtime = runtimeRegistry.parse(value.value);
          if (runtime.installationId !== restoration.installationId || runtime.policyDigest !== restoration.sourceRuntimePolicyDigest) return refuse();
          const attempt = runtime.attempts.find(attempt => attempt.attemptId === target.input.attemptId);
          if (!attempt) return refuse();
          observation = sourceOperationObservation.parse({ backend: "runtime", attempt });
        }
        if (!sourceOperationObservationMatches(target, observation)) return refuse();
        return restoredOperationObservation.parse({ kind: "restored", source: restoredHistorySource.strip().parse(restoration), observation });
      } finally { await files.close(); }
    }).catch(() => refuse());
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}
