import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerAttempt, brokerRetirement, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { effectCompletion, effectRetirement } from "../../src/service/job-effect-contract.ts";
import { brokerOriginalRemovalCertificate, brokerOriginalRemovalPlan } from "../../src/service/job-broker-original-removal-contract.ts";
import { BrokerRemovalSession } from "../../src/service/job-broker-removal.ts";
import type { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import type { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { BrokerSettlement } from "../../src/service/job-broker-settlement.ts";
import type { gitObjectFormat } from "../../src/service/job-git-objects.ts";

export async function sharedWorkDigest(root: string) {
  const entries: object[] = [];
  async function visit(path: Buffer, relative: Buffer) {
    const info = await lstat(path, { bigint: true });
    const content = info.isFile() ? canonicalDigest((await readFile(path)).toString("base64")) :
      info.isSymbolicLink() ? (await readlink(path, { encoding: "buffer" })).toString("hex") : null;
    assert.ok(info.isFile() || info.isSymbolicLink() || info.isDirectory());
    entries.push({ name: relative.toString("hex"), mode: info.mode.toString(), uid: info.uid.toString(), gid: info.gid.toString(),
      inode: info.ino.toString(), device: info.dev.toString(), links: info.nlink.toString(), size: info.size.toString(), content });
    if (info.isDirectory()) for (const name of (await readdir(path, { encoding: "buffer" })).sort(Buffer.compare)) {
      await visit(Buffer.concat([path, Buffer.from("/"), name]), Buffer.concat([relative, Buffer.from("/"), name]));
    }
  }
  await visit(Buffer.from(root), Buffer.alloc(0)); return canonicalDigest(entries);
}
async function persistFixture(directory: string, name: string, value: unknown): Promise<unknown> {
  const file = await open(join(directory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); }
  finally { await file.close(); }
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await parent.sync(); } finally { await parent.close(); }
  const metadata = await lstat(join(directory, name)); assert.equal(metadata.uid, 0); assert.equal(metadata.mode & 0o7777, 0o600);
  return JSON.parse(await readFile(join(directory, name), "utf8"));
}

/** Actual original worker resources and kernel death; the terminal ACK below
 * is controlled metadata. Only owned fixture private objects are removed.
 * Production original retirement and SQL eligibility are not qualified here. */
export async function qualifyOriginalPreparation(input: { lease: z.infer<typeof brokerWorkspaceLease>; processes: BrokerProcesses; attempt: unknown;
  state: ConstructorParameters<typeof BrokerSettlement>[0]["state"]; format: z.infer<typeof gitObjectFormat> }) {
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
  const work = await sharedWorkDigest(join(input.lease.root, "work")), directory = await mkdtemp("/var/lib/crew-original-removal-");
  try {
    const plan = brokerOriginalRemovalPlan.parse(await persistFixture(directory, "plan.json", prepared.plan));
    const removal = await BrokerRemovalSession.resume({ cgroupRoot, plan });
    try { await removal.remove({ plan, processes: input.processes }); await removal.assertAbsent(); }
    finally { await removal.close(); }
    const body = { version: 1, plan, absent: { scope: true, home: true, tmp: true, output: true } };
    const closed = brokerOriginalRemovalCertificate.parse({ ...body, evidenceDigest: canonicalDigest(body) });
    const durable = brokerOriginalRemovalCertificate.parse(await persistFixture(directory, "certificate.json", closed));
    assert.deepEqual(await input.processes.proveOriginalRemoval(durable), closed);
    for (const path of paths) await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.equal((await readdir("/proc/self/fd")).length, fds);
    for (const path of paths) {
      await mkdir(path, { mode: 0o700 });
      const replacement = await lstat(path, { bigint: true });
      try {
        await assert.rejects(input.processes.proveOriginalRemoval(durable));
        assert.equal((await lstat(path, { bigint: true })).ino, replacement.ino);
      } finally { await rmdir(path); }
      assert.equal((await readdir("/proc/self/fd")).length, fds);
    }
    assert.deepEqual(await input.processes.proveOriginalRemoval(durable), closed);
    await assert.rejects(new BrokerSettlement({ state: input.state, processes: input.processes }).verify({ target, purpose: "source" }));
    assert.deepEqual(await input.state.privateSnapshot(), beforeSettlement);
    assert.equal(await sharedWorkDigest(join(input.lease.root, "work")), work);
    assert.equal((await readdir("/proc/self/fd")).length, fds);
  } finally { await rm(directory, { recursive: true, force: true }); }
  return { format: input.format, actualOriginalHandleAndWholeDeath: true, exactRetiredAckBinding: true, freshPlanDeath: true,
    existingPathsNotCertifiedAbsent: true, existingPathsPreservedBeforeRemoval: true, allDescriptorsClosed: true,
    selectorRetainedWholeDeath: true, actualOwnedOriginalPrivateRemoval: true, fixturePlanAndCertificateDurable: true,
    recreatedPrivateObjectsRefusedAndPreserved: true, entireSharedWorkAndGitRetained: true, retainedMetadataCannotReplaceAbsenceProof: true,
    sqlAndAcknowledgmentAuthority: "controlled", productionOriginalRemovalEnabled: false };
}
