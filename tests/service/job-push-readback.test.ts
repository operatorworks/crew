import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { pushReadObservationMatches, pushReadPermission, pushReadPermissionTarget, pushReadReceipt, verifiedPushReadReceipt,
  pushReconciledCompletion, pushReconciledRetirement, pushReadbackPolicy, pushReadTerminal,
  pushReadbackJournal, pushReadbackProgress } from "../../src/service/job-push-readback-contract.ts";
import { syntheticPushReadback } from "./job-push-readback-fixture.ts";
import { maximumPushReadWorkerInputBytes, pushReadWorkerInput, pushReadWorkerOutput, pushReadWorkerOutputMatches } from "../../src/service/job-push-read-worker-contract.ts";
import { BrokerWireReader, BrokerWireRefused, pushReadWorkerFrame } from "../../src/service/job-broker-wire.ts";
import { brokerPushReadProbe, brokerPushReadLost, brokerPushReadScope, brokerPushReadUnproven, brokerPushReadCleanupPending, brokerPushReadTerminal } from "../../src/service/job-broker-read-state-contract.ts";
import { brokerReadRemovalPlan, brokerReadRemovalCertificate, brokerReadRemovalPolicy } from "../../src/service/job-broker-read-removal-contract.ts";

test("Root read restart preserves each physical stage and actual close without inferring completion", () => {
  const { permission, read } = syntheticPushReadback();
  for (const phase of [{ kind: "intent" }, { kind: "launching" }, { kind: "gated", handle: read.handle },
    { kind: "gate_spent", handle: read.handle, start: read.start }, { kind: "running", handle: read.handle, start: read.start }]) {
    const observed = { kind: "signal", signal: 9 };
    const saved = brokerPushReadProbe.parse({ permission, phase: phase.kind === "intent" ? phase : { ...phase, closeObservation: observed } });
    const lost = brokerPushReadLost(saved, "service_restarted"); assert.equal(lost.phase.kind, "uncertain");
    if (lost.phase.kind !== "uncertain") assert.fail();
    assert.deepEqual(lost.phase.closeObservation, phase.kind === "intent" ? undefined : observed); assert.equal(lost.phase.death, null);
    assert.equal(brokerPushReadUnproven(lost), phase.kind !== "intent");
    if (phase.kind === "intent" || phase.kind === "launching") assert.equal(lost.phase.launch.kind, phase.kind === "intent" ? "not_started" : "intent");
    assert.deepEqual(brokerPushReadLost(lost, "cancelled"), lost); assert.equal("receipt" in lost.phase, false);
    const scope = brokerPushReadScope(lost); assert.equal(scope?.attemptId ?? null, phase.kind === "intent" || phase.kind === "launching" ? null : permission.probeId);
    const terminal = { ...lost, phase: { ...lost.phase, death: read.death } };
    if (phase.kind === "intent" || phase.kind === "launching") assert.equal(brokerPushReadProbe.safeParse(terminal).success, false);
    else assert.equal(brokerPushReadUnproven(brokerPushReadProbe.parse(terminal)), false);
  }
  const completed = brokerPushReadProbe.parse({ permission, phase: { kind: "completed", receipt: read } });
  assert.deepEqual(brokerPushReadLost(completed, "service_restarted"), completed);
  assert.equal(brokerPushReadUnproven(completed), false); assert.deepEqual(brokerPushReadScope(completed), read.handle);
});

test("Root read physical history refuses a substituted gate, mutation view or another probe's completion", () => {
  const { permission, read } = syntheticPushReadback();
  for (const phase of [
    { kind: "gated", handle: { ...read.handle, attemptId: permission.original.attemptId } },
    { kind: "gated", handle: { ...read.handle, views: { ...read.handle.views, mode: "mutation" } } },
    { kind: "running", handle: read.handle, start: { ...read.start, nonce: "0".repeat(64) } },
    { kind: "running", handle: read.handle, start: { ...read.start, readEpoch: read.start.readEpoch - 1 } },
    { kind: "completed", receipt: { ...read, permission: { ...permission, probeId: randomUUID() } } },
  ]) assert.equal(brokerPushReadProbe.safeParse({ permission, phase }).success, false);
});

test("the separate reader accepts only a bounded exact permission and no mutation recipe or blob input", async () => {
  const { permission, read } = syntheticPushReadback();
  const input = pushReadWorkerInput.parse({ version: 1, permission, maxBytes: 1048576,
    programs: { credentialHelper: "/usr/libexec/crew/git-credential", hooksDirectory: "/usr/libexec/crew/hooks" },
    credentials: { kind: "ssh", privateKey: "synthetic metadata only", knownHosts: "github.com ssh-ed25519 AAAA\n" } });
  async function* chunks(bytes: Buffer) { for (const byte of bytes) yield Buffer.from([byte]); }
  const parts: Buffer[] = []; for await (const part of pushReadWorkerFrame(input)) parts.push(part);
  const packet = Buffer.concat(parts), reader = new BrokerWireReader(chunks(packet));
  assert.deepEqual(pushReadWorkerInput.parse(await reader.jsonHeader(maximumPushReadWorkerInputBytes)), input); await reader.end();
  const extra = new BrokerWireReader(chunks(Buffer.concat([packet, Buffer.from([0])])));
  await extra.jsonHeader(maximumPushReadWorkerInputBytes); await assert.rejects(extra.end(), BrokerWireRefused);
  const oversized = Buffer.from((maximumPushReadWorkerInputBytes + 1).toString(16).padStart(8, "0") + "\n");
  await assert.rejects(new BrokerWireReader(chunks(oversized)).jsonHeader(maximumPushReadWorkerInputBytes), BrokerWireRefused);
  await assert.rejects(new BrokerWireReader(chunks(packet)).header());
  assert.equal(pushReadWorkerInput.safeParse({ ...input, recipe: { kind: "push", plan: permission.plan } }).success, false);
  assert.equal(pushReadWorkerInput.safeParse({ ...input, credentials: { kind: "https", token: "synthetic-token-0000000000" } }).success, false);
  const output = pushReadWorkerOutput.parse({ version: 1, target: pushReadPermissionTarget(permission), observation: read.observation });
  assert.equal(pushReadWorkerOutputMatches(input, output), true);
  assert.equal(pushReadWorkerOutputMatches(input, { ...output, target: { ...output.target, probeId: randomUUID() } }), false);
  assert.equal(pushReadWorkerOutputMatches(input, { ...output, observation: { kind: "verified", ref: read.observation.ref,
    target: { ...permission.plan.target, hex: "0".repeat(permission.plan.target.hex.length) } } }), false);
});

test("reconciled push preserves actual or unobserved original exits separately from the successful reader", () => {
  const exits = [{ kind: "unobserved" }, { kind: "exit", code: 0 }, { kind: "exit", code: 23 }, { kind: "signal", signal: 9 }] satisfies Array<NonNullable<Parameters<typeof syntheticPushReadback>[0]>["exit"]>;
  for (const exit of exits) {
    const { original, read, completion } = syntheticPushReadback({ exit });
    const parsed = pushReconciledCompletion.parse(JSON.parse(JSON.stringify(completion)));
    assert.deepEqual(parsed.evidence.original.exit, exit);
    assert.deepEqual(parsed.evidence.read.exit, { kind: "exit", code: 0 });
    assert.notEqual(original.handle.attemptId, read.handle.attemptId);
    assert.equal(parsed.result.isError, false);
    const retirement = pushReconciledRetirement.parse({ version: 3, target: parsed.target, resultDigest: canonicalDigest(parsed.result),
      completionDigest: canonicalDigest(parsed), retired: { backend: "broker", receipt: { kind: "push_readback", completion: parsed } } });
    assert.deepEqual(pushReconciledRetirement.parse(JSON.parse(JSON.stringify(retirement))), retirement);
    assert.equal(pushReconciledRetirement.safeParse({ ...retirement, completionDigest: "0".repeat(64) }).success, false);
  }
});

test("readback permissions and receipts reject swapped scope, gate, exit, target and original proof", () => {
  const { original, permission, read, completion } = syntheticPushReadback();
  for (const changed of [{ ...permission, probeId: original.target.attemptId },
    { ...permission, claimBy: permission.windowDeadline }, { ...permission, plan: { ...permission.plan, operationId: randomUUID() } }]) {
    assert.equal(pushReadPermission.safeParse(changed).success, false);
  }
  for (const changed of [
    { ...read, start: { ...read.start, nonce: "0".repeat(64) } },
    { ...read, start: { ...read.start, instanceId: randomUUID() } },
    { ...read, start: { ...read.start, readEpoch: read.start.readEpoch - 1 } },
    { ...read, start: { ...read.start, claimedAt: permission.claimBy } },
    { ...read, handle: { ...read.handle, views: { ...read.handle.views, mode: "mutation" } } },
    { ...read, handle: { ...read.handle, attemptId: original.target.attemptId } },
    { ...read, handle: { ...read.handle, workspaceLeaseDigest: "0".repeat(64) } },
    { ...read, death: original.death }, { ...read, exit: { kind: "signal", signal: 9 } },
    { ...read, observation: { ...read.observation, target: { ...read.observation.target, hex: "0".repeat(64) } } },
  ]) assert.equal(pushReadReceipt.safeParse(changed).success, false);
  assert.equal(pushReconciledCompletion.safeParse({ ...completion, result: { ...completion.result, isError: true } }).success, false);
  assert.equal(pushReconciledCompletion.safeParse({ ...completion, evidence: { ...completion.evidence,
    original: { ...original, exit: { kind: "exit", code: 0 } } } }).success, false);
});

test("inconclusive reads remain observations without an eligible semantic push result", () => {
  const { read, completion } = syntheticPushReadback(), ref = read.observation.ref;
  for (const observation of [{ kind: "absent", ref }, { kind: "unavailable", ref, reason: "transport_unproven" },
    { kind: "unchanged", ref, observed: read.permission.plan.expectedOld },
    { kind: "conflict", ref, observed: { format: "sha256", hex: "1".repeat(64) } }]) {
    const parsed = pushReadReceipt.parse({ ...read, observation });
    assert.equal(verifiedPushReadReceipt.safeParse(parsed).success, false);
    assert.equal(pushReconciledCompletion.safeParse({ ...completion, evidence: { ...completion.evidence, read: parsed } }).success, false);
  }
  const noop = syntheticPushReadback({ noop: true }).read;
  assert.equal(pushReadObservationMatches(noop.permission.plan, noop.observation), true);
  assert.equal(pushReadObservationMatches(noop.permission.plan, { kind: "unchanged", ref: noop.observation.ref, observed: noop.permission.plan.target }), false);
});

test("bounded full actor inventories fit the reserved readback receipt and retirement bytes", () => {
  const { read, completion } = syntheticPushReadback({ maximal: true });
  const retirement = pushReconciledRetirement.parse({ version: 3, target: completion.target, resultDigest: canonicalDigest(completion.result),
    completionDigest: canonicalDigest(completion), retired: { backend: "broker", receipt: { kind: "push_readback", completion } } });
  assert.ok(Buffer.byteLength(JSON.stringify(read)) <= pushReadbackPolicy.receiptBytes);
  assert.ok(Buffer.byteLength(JSON.stringify({ read, retirement })) < pushReadbackPolicy.reserveBytes);
  const excess = { ...read.death, observedProcesses: [...read.death.observedProcesses, { ...read.handle.worker, pid: 123 }] };
  const { evidenceDigest: _, ...facts } = excess;
  assert.equal(pushReadReceipt.safeParse({ ...read, death: { ...facts, evidenceDigest: canonicalDigest(facts) } }).success, false);
});

test("Stop closes admission while preserving an exact observation accepted before its seal", () => {
  const { original, permission, read } = syntheticPushReadback();
  const initial = pushReadbackJournal.parse({ version: 1, revision: 1, openedAt: permission.reservedAt, deadline: permission.windowDeadline,
    original, readEpoch: permission.readEpoch, installationReadEpoch: permission.installationReadEpoch, probes: [], closure: null, verified: null });
  assert.deepEqual(pushReadbackProgress(initial), { kind: "waiting", nextDueAt: permission.reservedAt });
  const reserved = pushReadbackJournal.parse({ ...initial, revision: 2, probes: [{ kind: "reserved", permission, start: null }] });
  assert.deepEqual(pushReadbackProgress(reserved), { kind: "probing", probeId: permission.probeId });
  const acceptedAt = read.death.observedAt;
  const settled = { kind: "settled", permission, start: read.start, recordedAt: acceptedAt, terminal: { kind: "read", receipt: read } };
  const selected = { probeId: permission.probeId, acceptedAt };
  const verified = pushReadbackJournal.parse({ ...reserved, revision: 3, probes: [settled], verified: selected });
  assert.deepEqual(pushReadbackProgress(verified), { kind: "verified", ...selected });
  const closure = { reason: "stopped", closedAt: new Date(Date.parse(acceptedAt) + 1000).toISOString() };
  const stopped = pushReadbackJournal.parse({ ...verified, revision: 4, closure });
  assert.deepEqual(stopped.verified, verified.verified);
  assert.deepEqual(pushReadbackProgress(stopped), { kind: "closed", ...closure });
  const earlyClosure = { ...closure, closedAt: permission.reservedAt };
  assert.equal(pushReadbackJournal.safeParse({ ...stopped, closure: earlyClosure }).success, false);
  assert.equal(pushReadbackJournal.safeParse({ ...stopped, closure: earlyClosure, verified: null }).success, true,
    "A late exact observation is retained diagnostically without promotion");
});

test("an interrupted reader retains its real gate and death without acquiring a remote fact", () => {
  const { permission, read } = syntheticPushReadback();
  const terminal = pushReadTerminal.parse({ kind: "interrupted", receipt: { version: 1, permission,
    launch: { kind: "spent", handle: read.handle, start: read.start }, exit: { kind: "signal", signal: 9 }, death: read.death, reason: "cancelled" } });
  assert.equal(pushReadReceipt.safeParse(terminal.receipt).success, false);
  assert.equal(pushReadTerminal.safeParse({ kind: "interrupted", receipt: { ...terminal.receipt, observation: read.observation } }).success, false);
  const scoped = pushReadTerminal.parse({ kind: "interrupted", receipt: { version: 1, permission,
    launch: { kind: "scoped", scope: { attemptId: permission.probeId, bootId: read.death.bootId,
      cgroupInode: read.death.cgroupInode, credentialUid: read.handle.credentialUid } }, exit: { kind: "unobserved" }, death: read.death, reason: "service_restarted" } });
  assert.equal(scoped.kind, "interrupted");
});

test("physical retirement preserves immutable read evidence while separately tracking unfinished cleanup", () => {
  const { read, permission, lease } = syntheticPushReadback({ maximal: true, leaseRoot: "/" + "\u0001".repeat(4095) });
  const terminal = { kind: "read", receipt: read } as const;
  const directory = (inode: string) => ({ device: lease.device, inode });
  const body = { version: 1, target: pushReadPermissionTarget(permission), terminalDigest: canonicalDigest(terminal), authority: { kind: "nonselected" },
    lease, handle: read.handle, death: read.death, pins: { root: directory(lease.rootInode), work: directory(read.handle.views.workInode),
      parents: { home: directory("10"), tmp: directory("11"), output: directory("12") },
      children: { home: directory(read.handle.views.homeInode), tmp: directory(read.handle.views.tmpInode), output: directory(read.handle.views.outputInode) },
      cgroupRoot: { device: "1", inode: "100" } } };
  const plan = brokerReadRemovalPlan.parse({ ...body, evidenceDigest: canonicalDigest(body) });
  const completed = { permission, phase: { kind: "completed", receipt: read } };
  const removing = brokerPushReadProbe.parse({ ...completed, physical: { kind: "removing", plan } });
  assert.equal(brokerPushReadUnproven(removing), false); assert.equal(brokerPushReadCleanupPending(removing), true);
  assert.deepEqual(brokerPushReadTerminal(removing), terminal); assert.deepEqual(brokerPushReadLost(removing, "service_restarted"), removing);
  const certificateBody = { version: 1, plan, absent: { scope: true, home: true, tmp: true, output: true } };
  const certificate = brokerReadRemovalCertificate.parse({ ...certificateBody, evidenceDigest: canonicalDigest(certificateBody) });
  const removed = brokerPushReadProbe.parse({ ...completed, physical: { kind: "removed", certificate } });
  assert.equal(brokerPushReadScope(removed), null); assert.equal(brokerPushReadCleanupPending(removed), false);
  assert.deepEqual(brokerPushReadTerminal(removed), terminal);
  assert.ok(Buffer.byteLength(JSON.stringify(plan)) <= brokerReadRemovalPolicy.planBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(removed)) <= pushReadbackPolicy.reserveBytes + brokerReadRemovalPolicy.physicalBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(removed)) - Buffer.byteLength(JSON.stringify(removing)) < 1024);
  assert.equal(brokerPushReadProbe.safeParse({ ...removed, phase: { kind: "running", handle: read.handle, start: read.start } }).success, false);
  assert.equal(brokerPushReadProbe.safeParse({ ...removed, permission: { ...permission, probeId: randomUUID() } }).success, false);
  const changed = { ...body, handle: { ...body.handle, views: { ...body.handle.views, mode: "mutation" } } };
  assert.equal(brokerReadRemovalPlan.safeParse({ ...changed, evidenceDigest: canonicalDigest(changed) }).success, false);
});
