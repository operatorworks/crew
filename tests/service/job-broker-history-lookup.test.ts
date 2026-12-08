import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerIntent, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { brokerPrivateRegistry, brokerHistoryPolicy } from "../../src/service/job-broker-history-contract.ts";
import { collectBrokerHistoryFacts, lookupBrokerArchive, validateBrokerHistoryFacts,
  type BrokerArchiveNamespace } from "../../src/service/job-broker-history-lookup.ts";
import { syntheticBrokerHistory } from "./job-broker-history-fixture.ts";

function fixture() {
  const { receipt } = syntheticBrokerHistory(), target = brokerTarget.strip().parse(receipt.attempt);
  const alias = { version: 1, identity: receipt.identity, original: target, archiveDigest: canonicalDigest(receipt),
    member: { kind: "original", intentDigest: canonicalDigest(brokerIntent.strip().parse(receipt.attempt)) } };
  const entries = new Map<string, unknown>([[`operations:${target.operationId}`, alias], [`physical:${target.attemptId}`, alias],
    [`receipts:${target.operationId}`, receipt]]);
  const reads: Array<{ namespace: BrokerArchiveNamespace; id: string; maximum: number }> = [];
  const lookup = (namespace: "operations" | "physical", id: string) => lookupBrokerArchive({ identity: receipt.identity, namespace, id,
    async read(namespace, id, maximum) {
      reads.push({ namespace, id, maximum });
      return entries.has(`${namespace}:${id}`) ? { kind: "found", value: entries.get(`${namespace}:${id}`) } : { kind: "absent" };
    } });
  const archive = { lookupOperation: (id: string) => lookup("operations", id), lookupPhysical: (id: string) => lookup("physical", id) };
  return { receipt, target, alias, entries, reads, archive };
}

test("read-only history resolves exact original aliases using bounded keyed reads", async () => {
  const f = fixture();
  const facts = await collectBrokerHistoryFacts({ kind: "original", target: f.target }, f.archive);
  assert.deepEqual(validateBrokerHistoryFacts(facts, { attempts: [], retiring: [] }), [f.receipt]);
  assert.equal(f.reads.length, 4);
  assert.ok(f.reads.every(read => read.id === (read.namespace === "physical" ? f.target.attemptId : f.target.operationId)));
  assert.ok(f.reads.every(read => read.maximum === (read.namespace === "receipts" ? brokerHistoryPolicy.coldReceiptBytes : brokerHistoryPolicy.aliasBytes)));
  const unrelated = randomUUID();
  assert.equal(await f.archive.lookupOperation(unrelated), null);
  assert.deepEqual(f.reads.at(-1), { namespace: "operations", id: unrelated, maximum: brokerHistoryPolicy.aliasBytes });
});

test("a present alias never treats a missing or differently bound receipt as absence", async () => {
  const f = fixture(), name = `receipts:${f.target.operationId}`;
  f.entries.delete(name);
  await assert.rejects(f.archive.lookupOperation(f.target.operationId));
  f.entries.set(name, f.receipt);
  f.entries.set(`operations:${f.target.operationId}`, { ...f.alias, identity: { ...f.receipt.identity, instanceId: randomUUID() } });
  await assert.rejects(f.archive.lookupOperation(f.target.operationId));
  f.entries.set(`operations:${f.target.operationId}`, { ...f.alias, archiveDigest: "0".repeat(64) });
  await assert.rejects(f.archive.lookupOperation(f.target.operationId));
});

test("incomplete cold closure is accepted only during its exact retained publication", async () => {
  const f = fixture();
  f.entries.delete(`physical:${f.target.attemptId}`);
  const facts = await collectBrokerHistoryFacts({ kind: "original", target: f.target }, f.archive);
  assert.throws(() => validateBrokerHistoryFacts(facts, { attempts: [], retiring: [] }));
  const registry = brokerPrivateRegistry.parse({ ...f.receipt.identity, version: 2, revision: 0,
    jobs: [{ jobId: f.target.jobId, generation: f.target.generation, adoptionId: randomUUID(), phase: "quiesced" }],
    attempts: [f.receipt.attempt], retiring: [{ target: f.target, phase: { kind: "publishing", certificate: f.receipt.certificate,
      neverLaunched: f.receipt.neverLaunched, archiveDigest: canonicalDigest(f.receipt) } }] });
  assert.deepEqual(validateBrokerHistoryFacts(facts, registry), [f.receipt]);
  assert.throws(() => validateBrokerHistoryFacts(facts, { ...registry, retiring: [] }));
  const changed = { ...f.receipt.attempt, operationId: randomUUID() };
  assert.throws(() => validateBrokerHistoryFacts(facts, { attempts: [changed], retiring: registry.retiring }));
});
