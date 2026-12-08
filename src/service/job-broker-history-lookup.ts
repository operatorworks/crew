import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerAttemptIds, brokerRegistryIdentity, brokerTarget } from "./job-broker-contract.ts";
import { brokerArchiveAlias, brokerArchiveAliasMatchesReceipt, brokerColdReceipt, brokerHistoryPolicy, brokerPrivateRegistry } from "./job-broker-history-contract.ts";
import { pushReadTarget } from "./job-publication-readback-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase());
const same = (left: unknown, right: unknown) => canonicalDigest(left) === canonicalDigest(right);
const hold = (): never => { throw new Error("broker_history_unproven"); };
export type BrokerArchiveNamespace = "operations" | "physical" | "receipts";
export type BrokerArchiveRead = (namespace: BrokerArchiveNamespace, id: string, maximum: number) =>
  Promise<{ kind: "found"; value: unknown } | { kind: "absent" }>;

/** The lookup owns alias-to-receipt binding; the caller owns read-only IO and
 * namespace protection. A present alias with no receipt is never a cache miss. */
export async function lookupBrokerArchive(input: { identity: z.infer<typeof brokerRegistryIdentity>;
  namespace: "operations" | "physical"; id: string; read: BrokerArchiveRead }) {
  const id = uuid.parse(input.id), found = await input.read(input.namespace, id, brokerHistoryPolicy.aliasBytes);
  if (found.kind === "absent") return null;
  const alias = brokerArchiveAlias.parse(found.value), key = alias.member.kind === "original" ?
    (input.namespace === "operations" ? alias.original.operationId : alias.original.attemptId) : alias.member.target.probeId;
  if (uuid.parse(key) !== id || input.namespace === "operations" && alias.member.kind !== "original" || !same(alias.identity, input.identity)) return hold();
  const value = await input.read("receipts", uuid.parse(alias.original.operationId), brokerHistoryPolicy.coldReceiptBytes);
  if (value.kind === "absent") return hold();
  const receipt = brokerColdReceipt.parse(value.value);
  if (!brokerArchiveAliasMatchesReceipt(alias, receipt)) return hold();
  return { alias, receipt };
}
export type BrokerArchiveLookup = { lookupOperation(id: string): ReturnType<typeof lookupBrokerArchive>;
  lookupPhysical(id: string): ReturnType<typeof lookupBrokerArchive> };
export type BrokerHistoryQuery = { kind: "original"; target: z.infer<typeof brokerTarget> } |
  { kind: "read"; target: z.infer<typeof pushReadTarget> };
type Key = { kind: "operation" | "physical"; id: string };
export type BrokerHistoryFact = { key: Key; value: Awaited<ReturnType<typeof lookupBrokerArchive>> };
type Receipt = z.infer<typeof brokerColdReceipt>;
export const brokerHistoryKeyIdentity = (key: Key) => `${key.kind}:${key.id}`;
export const brokerHistoryReceiptKeys = (receipt: Receipt): Key[] => [{ kind: "operation", id: receipt.attempt.operationId },
  ...brokerAttemptIds({ attempts: [receipt.attempt] }).map(id => ({ kind: "physical", id } satisfies Key))];

export async function collectBrokerHistoryFacts(query: BrokerHistoryQuery, archive: BrokerArchiveLookup) {
  const target = query.kind === "original" ? query.target : query.target.original;
  const keys: Key[] = [{ kind: "operation", id: target.operationId }, { kind: "physical", id: target.attemptId },
    ...query.kind === "read" ? [{ kind: "physical", id: query.target.probeId } satisfies Key] : []];
  const facts = new Map<string, BrokerHistoryFact>();
  const read = async (key: Key) => {
    const name = brokerHistoryKeyIdentity(key), prior = facts.get(name); if (prior) return prior;
    const value = key.kind === "operation" ? await archive.lookupOperation(key.id) : await archive.lookupPhysical(key.id);
    const fact = { key, value }; facts.set(name, fact); return fact;
  };
  const roots: Receipt[] = [];
  for (const key of keys) { const found = await read(key); if (found.value) roots.push(found.value.receipt); }
  // Follow only query roots and their bounded members, never an archive scan.
  for (const receipt of roots) for (const key of brokerHistoryReceiptKeys(receipt)) {
    const fact = await read(key); if (fact.value && !same(fact.value.receipt, receipt)) return hold();
  }
  return [...facts.values()];
}

export function validateBrokerHistoryFacts(facts: BrokerHistoryFact[], registry: Pick<z.infer<typeof brokerPrivateRegistry>, "attempts" | "retiring">) {
  const receipts = new Map<string, Receipt>();
  for (const fact of facts) if (fact.value) receipts.set(canonicalDigest(fact.value.receipt), fact.value.receipt);
  for (const [digest, receipt] of receipts) {
    const physical = brokerAttemptIds({ attempts: [receipt.attempt] });
    if (new Set(physical).size !== physical.length) return hold();
    const overlapping = registry.attempts.filter(attempt => attempt.operationId === receipt.attempt.operationId ||
      brokerAttemptIds({ attempts: [attempt] }).some(id => physical.includes(id)));
    const hot = overlapping[0], slot = hot && registry.retiring.find(slot => slot.target.attemptId === hot.attemptId);
    const publishing = overlapping.length === 1 && same(hot, receipt.attempt) && slot?.phase.kind === "publishing" && slot.phase.archiveDigest === digest;
    if (overlapping.length && !publishing) return hold();
    for (const key of brokerHistoryReceiptKeys(receipt)) {
      const fact = facts.find(fact => brokerHistoryKeyIdentity(fact.key) === brokerHistoryKeyIdentity(key));
      if (!fact || !fact.value && !publishing || fact.value && canonicalDigest(fact.value.receipt) !== digest) return hold();
    }
  }
  return [...receipts.values()];
}

export function findBrokerHistoryOriginal(target: z.infer<typeof brokerTarget>, registry: Pick<z.infer<typeof brokerPrivateRegistry>, "attempts">,
  receipts: z.infer<typeof brokerColdReceipt>[]) {
  const matches = (attempt: z.infer<typeof brokerPrivateRegistry>["attempts"][number]) => attempt.operationId === target.operationId ||
    brokerAttemptIds({ attempts: [attempt] }).includes(target.attemptId);
  const attempt = registry.attempts.find(matches) ?? receipts.find(receipt => matches(receipt.attempt))?.attempt;
  return attempt && same(brokerTarget.strip().parse(attempt), target) ? attempt : null;
}
