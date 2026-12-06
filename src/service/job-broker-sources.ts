import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerTarget, type brokerIntent } from "./job-broker-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";

type Target = z.infer<typeof brokerTarget>;
type Scope = z.infer<typeof effectScope>;
type Lane = "external" | "dispatch";
type Entry = { readId: string; scope: Scope; originals: Target[]; lane: Lane; stage: "waiting" | "active" | "failed";
  ready: ReturnType<typeof Promise.withResolvers<void>>; done: ReturnType<typeof Promise.withResolvers<void>>;
  signal: AbortSignal; abort(): void };
export const brokerSourcePolicy = Object.freeze({ external: 32, dispatch: 4, originals: 5, fences: 4 });
const hold = () => new BrokerStateRefused("broker_recovery_required");

/** The consumer plus the fixed producer references in the qualified recipe.
 * Allocator candidates and runtime reports are not broker original identities. */
export function brokerDispatchSourceTargets(intent: z.infer<typeof brokerIntent>) {
  const targets = [brokerTarget.strip().parse(intent)], prepared = intent.prepared;
  if (prepared.version === 2) targets.push(prepared.parent.producer);
  if (prepared.version === 3) {
    targets.push(prepared.source.commit.producer, prepared.source.baseline.tree.producer, prepared.source.remoteBase.producer);
    if (prepared.source.baseline.kind === "push") targets.push(prepared.source.baseline.publication.producer);
  }
  return uniqueTargets(targets);
}
function uniqueTargets(input: readonly Target[]) {
  if (input.length > brokerSourcePolicy.originals) throw hold();
  const targets = new Map<string, Target>();
  for (const value of input) {
    const target = brokerTarget.parse(value), prior = targets.get(target.attemptId);
    if (prior && canonicalDigest(prior) !== canonicalDigest(target)) throw new BrokerStateRefused("broker_conflict");
    targets.set(target.attemptId, target);
  }
  return [...targets.values()];
}

/** Privilege-free lifetime bookkeeping. A ticket grants no SQL, filesystem,
 * native or gate authority. Dispatch waiters own no source FDs until ready. */
export class BrokerSources {
  private readonly entries = new Map<string, Entry>();
  private readonly fences = new Map<string, { target: Target; count: number }>();
  private revision = 0;
  private broken = false;
  private check() { if (this.broken) throw hold(); }
  private changed() { if (this.broken || !Number.isSafeInteger(this.revision + 1)) { this.broken = true; throw hold(); } this.revision++; }
  private blocked(originals: readonly Target[]) { return originals.some(target => this.fences.has(canonicalDigest(target))); }
  private register(input: { lane: Lane; scope: Scope; originals: readonly Target[]; signal: AbortSignal }) {
    this.check();
    const originals = uniqueTargets(input.originals);
    if (input.signal.aborted) throw hold();
    if ([...this.entries.values()].filter(entry => entry.lane === input.lane).length >= brokerSourcePolicy[input.lane]) throw new BrokerStateRefused("broker_busy");
    if (input.lane !== "dispatch" && this.blocked(originals)) throw hold();
    const entry: Entry = { readId: randomUUID(), scope: effectScope.strip().parse(input.scope), originals, lane: input.lane, stage: "waiting",
      signal: input.signal, ready: Promise.withResolvers<void>(), done: Promise.withResolvers<void>(), abort: () => {} };
    entry.ready.promise.catch(() => {});
    entry.abort = () => {
      if (entry.stage !== "waiting" || this.entries.get(entry.readId) !== entry) return;
      this.entries.delete(entry.readId); input.signal.removeEventListener("abort", entry.abort);
      entry.ready.reject(hold()); entry.done.resolve(); this.changed();
    };
    this.entries.set(entry.readId, entry); input.signal.addEventListener("abort", entry.abort, { once: true }); this.changed(); this.activate(entry);
    return { readId: entry.readId, ready: entry.ready.promise, finish: (closed: boolean) => {
      if (this.entries.get(entry.readId) !== entry) return;
      input.signal.removeEventListener("abort", entry.abort);
      if (entry.stage === "waiting") entry.ready.reject(hold());
      if (closed) this.entries.delete(entry.readId); else entry.stage = "failed";
      entry.done.resolve(); this.changed();
    } };
  }
  private activate(entry: Entry) {
    if (entry.stage !== "waiting" || this.blocked(entry.originals)) return;
    if (entry.signal.aborted) { entry.abort(); return; }
    entry.stage = "active"; entry.signal.removeEventListener("abort", entry.abort); entry.ready.resolve(); this.changed();
  }
  external(input: { scope: Scope; originals: readonly Target[]; signal: AbortSignal }) { return this.register({ ...input, lane: "external" }); }
  dispatch(input: { scope: Scope; originals: readonly Target[]; signal: AbortSignal }) {
    if (!input.originals.length) throw hold(); return this.register({ ...input, lane: "dispatch" });
  }
  fence(input: unknown) {
    this.check();
    const target = brokerTarget.parse(input), identity = canonicalDigest(target), count = (this.fences.get(identity)?.count ?? 0) + 1;
    if (!this.fences.has(identity) && this.fences.size >= brokerSourcePolicy.fences) throw new BrokerStateRefused("broker_busy");
    if (!Number.isSafeInteger(count)) throw hold(); this.fences.set(identity, { target, count }); this.changed();
    let released = false, joined = false;
    return { join: async () => {
      this.check(); if (released) throw hold();
      const matching = [...this.entries.values()].filter(entry => entry.stage !== "waiting" && entry.originals.some(target => canonicalDigest(target) === identity));
      await Promise.all(matching.map(entry => entry.done.promise));
      this.check();
      if ([...this.entries.values()].some(entry => entry.stage === "failed" && entry.originals.some(target => canonicalDigest(target) === identity))) throw hold();
      joined = true;
    }, release: () => {
      if (released) return; if (!joined) throw hold(); released = true;
      const remaining = this.fences.get(identity); if (!remaining) throw hold();
      if (remaining.count === 1) this.fences.delete(identity); else this.fences.set(identity, { target: remaining.target, count: remaining.count - 1 });
      this.changed(); for (const entry of this.entries.values()) this.activate(entry);
    } };
  }
  snapshot() { this.check(); return { revision: this.revision, fences: structuredClone([...this.fences.values()]), entries: [...this.entries.values()].map(entry => ({ readId: entry.readId, scope: structuredClone(entry.scope),
    originals: structuredClone(entry.originals), lane: entry.lane, stage: entry.stage, cleanupFailed: entry.stage === "failed" })) }; }
}
