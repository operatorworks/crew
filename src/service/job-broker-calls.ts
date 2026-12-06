import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { effectScope } from "./job-operation-contract.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";
import type { brokerWatchCallScope } from "./job-watch-broker-contract.ts";

export const brokerCallPolicy = Object.freeze({ ordinary: 32, workers: 4 });
type Scope = z.infer<typeof effectScope>|z.infer<typeof brokerWatchCallScope>;

/** Owns ordinary continuations and the shared original/reconciliation workers. */
export class BrokerCalls {
  private readonly calls = new Map<string, Scope | null>();
  private readonly workers = new Set<symbol>();
  private revision = 0;
  private closed = false;
  private readonly drained = Promise.withResolvers<void>();
  private advance() {
    if (this.revision >= Number.MAX_SAFE_INTEGER) { this.closed = true; throw new BrokerStateRefused("broker_recovery_required"); }
    this.revision++;
  }
  acquireWorker() {
    if (this.closed || this.workers.size >= brokerCallPolicy.workers) return null;
    const id = Symbol(); this.workers.add(id);
    // Dispatch retains this slot on failed cleanup, just as it retains its task.
    return () => { this.workers.delete(id); };
  }
  run<T>(scope: Scope | null, operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new BrokerStateRefused("broker_recovery_required"));
    if (this.calls.size >= brokerCallPolicy.ordinary) return Promise.reject(new BrokerStateRefused("broker_busy"));
    this.advance(); const id = randomUUID(); this.calls.set(id, scope ? { ...scope } : null);
    return Promise.resolve().then(operation).finally(() => {
      this.advance(); this.calls.delete(id);
      if (this.closed && !this.calls.size) this.drained.resolve();
    });
  }
  snapshot() { return { revision: this.revision, calls: [...this.calls].map(([id, scope]) => ({ id, scope: scope ? { ...scope } : null })) }; }
  close() {
    this.closed = true;
    if (!this.calls.size) this.drained.resolve();
    return this.drained.promise;
  }
}
