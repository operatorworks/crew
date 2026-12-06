import assert from "node:assert/strict";
import { lstat, mkdir, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerAttempt, brokerIntent, brokerRegistryIdentity, brokerRetirement, brokerTarget, brokerWorkspaceScope } from "../../src/service/job-broker-contract.ts";
import { brokerEffectCompletion } from "../../src/service/job-broker-completion-contract.ts";
import { effectRetirement } from "../../src/service/job-effect-contract.ts";
import { brokerArtifactRead, brokerArtifactSelection, brokerArtifactMatchesAttempt } from "../../src/service/job-broker-artifact-contract.ts";
import { brokerArtifactBytes } from "../../src/service/job-broker-artifacts.ts";
import { BrokerRemovalSession } from "../../src/service/job-broker-removal.ts";
import { brokerOriginalRemovalCertificate } from "../../src/service/job-broker-original-removal-contract.ts";
import { BrokerSettlement } from "../../src/service/job-broker-settlement.ts";
import type { BrokerState } from "../../src/service/job-broker-state.ts";
import type { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import type { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import type { gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { sharedWorkDigest } from "./broker-original-preparation-guest.mts";

/** Actual Root State/archive, kernel/private removal and historical source
 * bytes. The logical SQL inspection/ACK is controlled metadata; this does not
 * qualify the production retirement owner or its concurrency/SQL admission. */
export async function qualifyArchivedOriginalSource(input: { state: BrokerState; processes: BrokerProcesses;
  lease: z.infer<typeof brokerWorkspaceLease>; attempt: unknown; format: z.infer<typeof gitObjectFormat> }) {
  assert.equal(process.getuid?.(), 0);
  const { state, processes, lease } = input, attempt = brokerAttempt.parse(input.attempt), phase = attempt.phase;
  if (phase.kind !== "completed" || phase.worker?.facts.kind !== "fetch") assert.fail("Expected the actual completed fetch");
  const target = brokerTarget.strip().parse(attempt), { kind: _kind, result, ...evidence } = phase;
  const completion = brokerEffectCompletion.parse({ version: 2, kind: "completed", target, result, evidence: { backend: "broker", ...evidence } });
  const expected = brokerRetirement.parse({ ...attempt, phase: { kind: "retired", handle: phase.handle, start: phase.start,
    resultDigest: canonicalDigest(result), evidenceDigest: canonicalDigest(phase), death: phase.death } });
  assert.deepEqual(await state.acknowledge(target, canonicalDigest(result)), expected);
  const acknowledgment = effectRetirement.parse({ version: 2, target, resultDigest: canonicalDigest(result), completionDigest: canonicalDigest(completion),
    retired: { backend: "broker", receipt: expected } });
  const authority = { kind: "acknowledged", completionDigest: canonicalDigest(completion), acknowledgmentDigest: canonicalDigest(acknowledgment) } satisfies
    Parameters<typeof BrokerRemovalSession.prepareOriginal>[0]["authority"];
  const cgroupRoot = "/sys/fs/cgroup/crew-broker-fixture", settlement = new BrokerSettlement({ state, processes });
  const purposes = ["source", "control", "replay"] satisfies Parameters<BrokerSettlement["verify"]>[0]["purpose"][];
  const work = await sharedWorkDigest(join(lease.root, "work")), fds = (await readdir("/proc/self/fd")).length;
  const prepared = await BrokerRemovalSession.prepareOriginal({ cgroupRoot, lease, processes, attempt: expected, authority });
  try {
    await state.beginOriginalRemoval({ target, inspection: { kind: "acknowledged", target, completion, acknowledgment }, plan: prepared.plan });
    assert.equal((await state.lookupTarget(target)).kind, "removing");
    for (const purpose of purposes) await assert.rejects(settlement.verify({ target, purpose }));
    await prepared.session.remove({ plan: prepared.plan, processes }); await prepared.session.assertAbsent();
  } finally { await prepared.session.close(); }
  const body = { version: 1, plan: prepared.plan, absent: { scope: true, home: true, tmp: true, output: true } };
  const certificate = brokerOriginalRemovalCertificate.parse({ ...body, evidenceDigest: canonicalDigest(body) });
  await state.finishOriginalRemoval({ target, certificate });
  assert.equal((await state.lookupTarget(target)).kind, "absent");
  for (const purpose of purposes.filter(value => value !== "replay")) await assert.rejects(settlement.verify({ target, purpose }));
  assert.equal((await settlement.verify({ target, purpose: "replay" })).kind, "certified_absence");
  const receipt = await state.publishOriginal({ target, neverLaunched: [] });
  assert.deepEqual(receipt.attempt, expected); assert.deepEqual(receipt.certificate, certificate);
  assert.equal((await state.lookupTarget(target)).kind, "archived");
  const frozen = await state.privateSnapshot();
  assert.equal(frozen.attempts.some(value => value.attemptId === target.attemptId), false);
  assert.equal(frozen.retiring.some(value => value.target.attemptId === target.attemptId), false);
  for (const purpose of purposes) {
    const verified = await settlement.verify({ target, purpose });
    assert.equal(verified.kind, "certified_absence"); assert.deepEqual(verified.attempt, expected);
  }
  const paths = ["home", "tmp", "output"].map(slot => join(lease.root, slot, target.attemptId));
  paths.push(join(cgroupRoot, "crew-attempt-" + target.attemptId));
  for (const path of paths) {
    await assert.rejects(lstat(path), { code: "ENOENT" }); await mkdir(path, { mode: 0o700 });
    const replacement = await lstat(path, { bigint: true });
    try {
      for (const purpose of purposes) await assert.rejects(settlement.verify({ target, purpose }));
      assert.equal((await lstat(path, { bigint: true })).ino, replacement.ino);
    } finally { await rmdir(path); }
  }
  const snapshot = await state.snapshot(), job = snapshot.jobs.find(value => value.jobId === target.jobId);
  assert.ok(job); assert.equal(job.phase, "active");
  const read = brokerArtifactRead.parse({ version: 1, expectedIdentity: brokerRegistryIdentity.strip().parse(snapshot),
    scope: brokerWorkspaceScope.strip().parse(job), completion, artifact: "source" });
  const descriptor = brokerArtifactSelection(read); assert.ok(descriptor.bytes < 8 * 1024 ** 2);
  const current = async () => {
    const now = await state.snapshot(), authority = now.jobs.find(value => value.jobId === read.scope.jobId);
    assert.ok(authority); assert.equal(authority.phase, "active");
    assert.deepEqual(brokerRegistryIdentity.strip().parse(now), read.expectedIdentity);
    assert.deepEqual(brokerWorkspaceScope.strip().parse(authority), read.scope);
    const verified = await settlement.verify({ target, purpose: "source" });
    assert.ok(brokerArtifactMatchesAttempt(read, verified.attempt));
    assert.equal(canonicalDigest(lease), verified.attempt.prepared.workspaceLeaseDigest);
    assert.equal(lease.credentialUid, phase.handle.credentialUid);
  };
  await current();
  let ready = 0, verified = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of brokerArtifactBytes({ lease, descriptor, signal: AbortSignal.timeout(10000), verifyAuthority: current,
    ready() { ready++; }, verified() { verified++; }, cleanupFailed() { assert.fail("Actual source descriptors did not close"); } })) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).byteLength, descriptor.bytes); assert.equal(ready, 1); assert.equal(verified, 1);
  assert.deepEqual(await state.status(target), expected);
  assert.deepEqual(await state.acknowledge(target, expected.phase.resultDigest), expected);
  assert.deepEqual(await state.lookupIntent(brokerIntent.strip().parse(attempt)), expected);
  assert.deepEqual(await state.privateSnapshot(), frozen);
  assert.equal(await sharedWorkDigest(join(lease.root, "work")), work);
  assert.equal((await readdir("/proc/self/fd")).length, fds);
  return { format: input.format, target, actualRootArchiveAndPrivateRemoval: true, durableRemovingBeforeUnlink: true,
    unpublishedAbsenceHeldForSourceAndControl: true, archivedSelectorFreshAbsenceAllPurposes: true,
    recreatedPrivateObjectsRefusedAndPreserved: true, actualHistoricalSourceBytesAfterRemoval: true,
    exactReplayReadOnly: true, entireSharedWorkAndGitRetained: true, allDescriptorsClosed: true,
    sqlAndAcknowledgmentAuthority: "controlled", productionRetirementOwnerQualified: false };
}
