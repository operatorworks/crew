import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerIntent, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { brokerColdReceipt, brokerArchiveAlias, brokerArchiveAliasMatchesReceipt, brokerNeverLaunchedAbsence, brokerPrivateRegistry,
  brokerPublicRegistry, brokerOriginalGcSlot, brokerHistoryMaintenanceReserve } from "../../src/service/job-broker-history-contract.ts";
import { syntheticBrokerHistory as fixture } from "./job-broker-history-fixture.ts";

const signed = <T extends object>(value: T) => ({ ...value, evidenceDigest: canonicalDigest(value) });


test("cold receipts preserve the complete original ACK while binding a separate fresh death/absence certificate", () => {
  const { receipt } = fixture();
  assert.notDeepEqual(receipt.certificate.plan.death, receipt.attempt.phase.death);
  const { evidenceDigest: _receiptDigest, ...body } = receipt;
  const { evidenceDigest: _certificateDigest, ...certificate } = receipt.certificate;
  const { evidenceDigest: _planDigest, ...plan } = certificate.plan;
  for (const invalid of [
    { ...body, identity: { ...body.identity, instanceId: randomUUID() } },
    { ...body, attempt: { ...body.attempt, phase: { ...body.attempt.phase, resultDigest: "0".repeat(64) } } },
    { ...body, certificate: signed({ ...certificate, plan: signed({ ...plan, terminalDigest: "0".repeat(64) }) }) },
    { ...body, certificate: signed({ ...certificate, plan: signed({ ...plan, authority: { ...plan.authority, acknowledgmentDigest: "0".repeat(64) } }) }) },
    { ...body, certificate: signed({ ...certificate, plan: signed({ ...plan, handle: { ...plan.handle, nonce: "0".repeat(64) } }) }) },
    { ...body, attempt: { ...body.attempt, physical: { kind: "removed" } } },
  ]) assert.equal(brokerColdReceipt.safeParse(signed(invalid)).success, false);
});

test("negative never-launched proofs cannot introduce handles, unknown paths, incomplete absence or another lease", () => {
  const { receipt, negative } = fixture(), { evidenceDigest: _digest, ...body } = negative;
  for (const invalid of [
    { ...body, handle: receipt.attempt.phase.handle },
    { ...body, paths: ["/caller-selected/path"] },
    { ...body, absent: { ...body.absent, scope: false } },
    { ...body, lease: { ...body.lease, jobId: randomUUID() } },
    { ...body, pins: { ...body.pins, work: { ...body.pins.work, device: "0" } } },
    { ...body, pins: { ...body.pins, work: body.pins.root } },
  ]) assert.equal(brokerNeverLaunchedAbsence.safeParse(signed(invalid)).success, false);
  const { evidenceDigest: _coldDigest, ...cold } = receipt;
  assert.equal(brokerColdReceipt.safeParse(signed({ ...cold, neverLaunched: [negative] })).success, false,
    "An unrelated negative observation cannot substitute for an actual retained probe");
});

test("archive aliases bind the full identity, immutable receipt and exact member intent", () => {
  const { receipt } = fixture(), original = brokerTarget.strip().parse(receipt.attempt);
  const value = { version: 1, identity: receipt.identity, original, archiveDigest: canonicalDigest(receipt),
    member: { kind: "original", intentDigest: canonicalDigest(brokerIntent.strip().parse(receipt.attempt)) } };
  assert.equal(brokerArchiveAliasMatchesReceipt(brokerArchiveAlias.parse(value), receipt), true);
  for (const changed of [
    { ...value, archiveDigest: "0".repeat(64) },
    { ...value, identity: { ...value.identity, instanceId: randomUUID() } },
    { ...value, original: { ...original, attemptId: randomUUID() } },
    { ...value, member: { kind: "original", intentDigest: "0".repeat(64) } },
    { ...value, member: { kind: "read", target: { original, probeId: randomUUID(), permissionDigest: "8".repeat(64) } } },
  ]) assert.equal(brokerArchiveAliasMatchesReceipt(brokerArchiveAlias.parse(changed), receipt), false);
});

test("private registry progress cannot leak into public snapshots or rewrite the ordinary full ACK", () => {
  const { receipt } = fixture(), target = brokerTarget.strip().parse(receipt.attempt);
  const value = brokerPrivateRegistry.parse({ ...receipt.identity, version: 2, revision: 0,
    jobs: [{ jobId: target.jobId, generation: target.generation, adoptionId: randomUUID(), phase: "quiesced" }], attempts: [receipt.attempt], retiring: [] });
  const slot = brokerOriginalGcSlot.parse({ target, phase: { kind: "removing", plan: receipt.certificate.plan } });
  const pending = brokerPrivateRegistry.parse({ ...value, revision: 1, retiring: [slot] });
  assert.deepEqual(brokerPublicRegistry(pending), brokerPublicRegistry(value));
  assert.equal("revision" in brokerPublicRegistry(pending), false); assert.equal("retiring" in brokerPublicRegistry(pending), false);
  assert.equal(canonicalDigest(pending.attempts[0]), canonicalDigest(receipt.attempt));
  assert.equal(brokerPrivateRegistry.safeParse({ ...value, version: 1 }).success, false);
  assert.equal(brokerPrivateRegistry.safeParse({ ...pending, retiring: [slot, slot] }).success, false);
  assert.equal(brokerPrivateRegistry.safeParse({ ...pending, retiring: Array.from({ length: 5 }, () => slot) }).success, false);
  assert.equal(brokerPrivateRegistry.safeParse({ ...pending, attempts: [] }).success, false);
});

test("publication intent is bound to the exact immutable receipt and retains all remaining slot headroom", () => {
  const { receipt } = fixture(), target = brokerTarget.strip().parse(receipt.attempt);
  const value = brokerPrivateRegistry.parse({ ...receipt.identity, version: 2, revision: 0,
    jobs: [{ jobId: target.jobId, generation: target.generation, adoptionId: randomUUID(), phase: "quiesced" }], attempts: [receipt.attempt], retiring: [] });
  const removing = brokerOriginalGcSlot.parse({ target, phase: { kind: "removing", plan: receipt.certificate.plan } });
  const absent = brokerOriginalGcSlot.parse({ target, phase: { kind: "absent", certificate: receipt.certificate } });
  const publishing = brokerOriginalGcSlot.parse({ target, phase: { kind: "publishing", certificate: receipt.certificate,
    neverLaunched: [], archiveDigest: canonicalDigest(receipt) } });
  const cost = (input: typeof value) => Buffer.byteLength(JSON.stringify(input)) + brokerHistoryMaintenanceReserve(input);
  for (const slot of [removing, absent, publishing]) {
    const pending = brokerPrivateRegistry.parse({ ...value, retiring: [slot] });
    assert.equal(cost(pending), cost(value));
    assert.ok(brokerHistoryMaintenanceReserve(pending) > 0);
  }
  assert.equal(cost({ ...value, revision: Number.MAX_SAFE_INTEGER, retiring: Array.from({ length: 4 }, () => publishing) }), cost(value));
  assert.equal(brokerPrivateRegistry.safeParse({ ...value, retiring: [{ ...publishing, phase: { ...publishing.phase, archiveDigest: "0".repeat(64) } }] }).success, false);
});
