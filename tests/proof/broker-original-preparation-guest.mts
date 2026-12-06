import assert from "node:assert/strict";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerAttempt, brokerRetirement, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { effectCompletion, effectRetirement } from "../../src/service/job-effect-contract.ts";
import { brokerOriginalRemovalCertificate } from "../../src/service/job-broker-original-removal-contract.ts";
import { BrokerRemovalSession } from "../../src/service/job-broker-removal.ts";
import type { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import type { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { BrokerSettlement } from "../../src/service/job-broker-settlement.ts";

/** Actual original worker resources and kernel death; the terminal ACK below
 * is controlled metadata. This does not qualify SQL eligibility or delete an
 * original's private objects. Production original retirement remains unwired. */
export async function qualifyOriginalPreparation(input: { lease: z.infer<typeof brokerWorkspaceLease>; processes: BrokerProcesses; attempt: unknown;
  state: ConstructorParameters<typeof BrokerSettlement>[0]["state"] }) {
  assert.equal(process.getuid?.(), 0);
  const attempt = brokerAttempt.parse(input.attempt), phase = attempt.phase;
  if (phase.kind !== "completed") assert.fail();
  const target = brokerTarget.strip().parse(attempt), cgroupRoot = "/sys/fs/cgroup/crew-broker-fixture";
  const beforeSettlement = await input.state.privateSnapshot();
  const verified = await new BrokerSettlement({ state: input.state, processes: input.processes }).verify({ target, purpose: "source" });
  assert.equal(verified.kind, "retained_death"); assert.deepEqual(verified.attempt, attempt);
  assert.deepEqual(await input.state.privateSnapshot(), beforeSettlement);
  const retired = brokerRetirement.parse({ ...attempt, phase: { kind: "retired", handle: phase.handle, start: phase.start,
    resultDigest: canonicalDigest(phase.result), evidenceDigest: canonicalDigest(phase), death: phase.death } });
  const { kind: _kind, result, ...evidence } = phase;
  const completion = effectCompletion.parse({ version: 2, kind: "completed", target, result, evidence: { backend: "broker", ...evidence } });
  const acknowledgment = effectRetirement.parse({ version: 2, target, resultDigest: canonicalDigest(result), completionDigest: canonicalDigest(completion),
    retired: { backend: "broker", receipt: retired } });
  const authority = { kind: "acknowledged", completionDigest: canonicalDigest(completion), acknowledgmentDigest: canonicalDigest(acknowledgment) } satisfies
    Parameters<typeof BrokerRemovalSession.prepareOriginal>[0]["authority"];
  const selected = { ...input, cgroupRoot, attempt: retired, authority };
  const paths = ["home", "tmp", "output"].map(slot => join(input.lease.root, slot, attempt.attemptId));
  paths.push(join(cgroupRoot, "crew-attempt-" + attempt.attemptId));
  const pins = await Promise.all(paths.map(async path => (await lstat(path, { bigint: true })).ino));
  const fds = (await readdir("/proc/self/fd")).length;
  await assert.rejects(BrokerRemovalSession.prepareOriginal({ ...selected, authority: { ...authority, acknowledgmentDigest: "0".repeat(64) } }));
  assert.equal((await readdir("/proc/self/fd")).length, fds);
  const prepared = await BrokerRemovalSession.prepareOriginal(selected);
  assert.deepEqual(prepared.plan.target, target);
  assert.deepEqual(prepared.plan.handle, phase.handle);
  assert.equal(prepared.plan.terminalDigest, canonicalDigest(retired));
  assert.notDeepEqual(prepared.plan.death, phase.death);
  await prepared.session.close();
  assert.equal((await readdir("/proc/self/fd")).length, fds);
  const resumed = await BrokerRemovalSession.resume({ cgroupRoot, plan: prepared.plan });
  try { await assert.rejects(resumed.assertAbsent()); } finally { await resumed.close(); }
  const body = { version: 1, plan: prepared.plan, absent: { scope: true, home: true, tmp: true, output: true } };
  const certificate = brokerOriginalRemovalCertificate.parse({ ...body, evidenceDigest: canonicalDigest(body) });
  await assert.rejects(input.processes.proveOriginalRemoval(certificate));
  assert.equal((await readdir("/proc/self/fd")).length, fds);
  assert.deepEqual(await Promise.all(paths.map(async path => (await lstat(path, { bigint: true })).ino)), pins);
  return { actualOriginalHandleAndWholeDeath: true, exactRetiredAckBinding: true, freshPlanDeath: true,
    existingPathsNotCertifiedAbsent: true, pathsAndCgroupRetained: true, allDescriptorsClosed: true,
    selectorRetainedWholeDeath: true, sqlAndAcknowledgmentAuthority: "controlled", originalRemovalEnabled: false };
}
