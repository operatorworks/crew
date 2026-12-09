import type { z } from "zod";
import type { brokerTarget } from "./job-broker-contract.ts";
import type { pushReadTarget } from "./job-publication-readback-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";

type Scope = Pick<z.infer<typeof brokerTarget>, "jobId" | "generation">;
export type BrokerLaunchTarget = { kind: "original"; target: z.infer<typeof brokerTarget> } |
  { kind: "read"; target: z.infer<typeof pushReadTarget> };

/** Local task cancellation/seal ordering only. This is never a SQL start fact,
 * native handle, gate credential or value accepted across IPC. */
export class BrokerLaunchFence {
  private readonly digest: string;
  private readonly scope: Scope;
  private readonly owner: BrokerLaunchSeals;
  private readonly signal: AbortSignal;
  constructor(input: { owner: BrokerLaunchSeals; target: BrokerLaunchTarget; signal: AbortSignal }) {
    this.owner = input.owner; this.signal = input.signal; this.digest = canonicalDigest(input.target);
    const scope = input.target.kind === "original" ? input.target.target : input.target.target.original;
    this.scope = { jobId: scope.jobId, generation: scope.generation };
  }
  allows(target: BrokerLaunchTarget) {
    return !this.signal.aborted && !this.owner.closed && !this.owner.isSealed(this.scope) && this.binds(target);
  }
  binds(target: BrokerLaunchTarget) { return canonicalDigest(target) === this.digest; }
}

/** Owns only synchronous in-process seals. Dispatch still owns task registration,
 * and State independently verifies current durable authority and every gate. */
export class BrokerLaunchSeals {
  private readonly scopes = new Map<string, Map<number, number>>();
  private closing = false;
  get closed() { return this.closing; }
  close() { this.closing = true; }
  fence(input: { target: BrokerLaunchTarget; signal: AbortSignal }) { return new BrokerLaunchFence({ ...input, owner: this }); }
  seal(scope: Scope) {
    const generations = this.scopes.get(scope.jobId) ?? new Map<number, number>();
    const count = (generations.get(scope.generation) ?? 0) + 1;
    if (!Number.isSafeInteger(count)) throw new Error("broker_launch_seal_unproven");
    generations.set(scope.generation, count); this.scopes.set(scope.jobId, generations);
  }
  isSealed(scope: Scope) { return [...this.scopes.get(scope.jobId)?.keys() ?? []].some(generation => generation >= scope.generation); }
  release(scope: Scope) {
    const generations = this.scopes.get(scope.jobId), count = generations?.get(scope.generation);
    if (this.closing || !generations || !count) return;
    if (count > 1) generations.set(scope.generation, count - 1); else generations.delete(scope.generation);
    if (!generations.size) this.scopes.delete(scope.jobId);
  }
}
