import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { copyFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { brokerAttempt, brokerAttemptIds, brokerIntent, brokerTarget, brokerRegistry, brokerRetirement, brokerOwnedPhysicalScopes } from "../../src/service/job-broker-contract.ts";
import { brokerCoverage, brokerCoverageSettledFor, brokerCoverageHasNoWriters } from "../../src/service/job-broker-api-contract.ts";
import { brokerPushReadProbe, brokerPushReadTerminal } from "../../src/service/job-broker-read-state-contract.ts";
import { brokerArchiveAlias, brokerArchiveAliasMatchesReceipt, brokerNeverLaunchedAbsence, brokerPrivateRegistry } from "../../src/service/job-broker-history-contract.ts";
import { syntheticColdReceipt } from "./job-broker-history-fixture.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { pushReadPermission, pushReadPermissionTarget, pushReadReceipt, pushReconciledCompletion, pushReconciledRetirement, reconciledPushResult, verifiedPushReadReceipt } from "../../src/service/job-publication-readback-contract.ts";
import { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { brokerReadRemovalPlan, brokerReadRemovalCertificate } from "../../src/service/job-broker-read-removal-contract.ts";

const registryReply = z.union([z.strictObject({ result: z.unknown() }), z.strictObject({ code: z.string() })]);

/** Actual locked registry processes and SIGKILL/restart, using controlled
 * process metadata and pipe handoffs. No native reader or committed SQL grant. */
export async function exerciseRootPushReadState(input: { original: z.infer<typeof brokerAttempt>; receipt: z.infer<typeof pushReadReceipt> }) {
  // Rebind this controlled Root-only copy to a canonical lease. The source SQL
  // fixture's arbitrary digest has no lease preimage and cannot pin a remover.
  const prior = brokerAttempt.parse(input.original), supplied = pushReadReceipt.parse(input.receipt);
  if (prior.phase.kind !== "uncertain" || prior.phase.launch.kind !== "spent" || !prior.phase.death) assert.fail();
  const views = supplied.handle.views;
  const lease = brokerWorkspaceLease.parse({ jobId: prior.jobId, projectId: views.projectId, phase: "ready", policyDigest: "a".repeat(64),
    bytes: views.hardBytes, inodes: views.hardInodes, poolUuid: randomUUID(), device: views.device, root: "/var/lib/crew/controlled-root-state",
    rootInode: views.rootInode, credentialUid: supplied.handle.credentialUid, credentialGid: supplied.handle.credentialUid });
  const prepared = { ...prior.prepared, workspaceLeaseDigest: canonicalDigest(lease) };
  const reboundTarget = { ...brokerTarget.strip().parse(prior), preparedDigest: canonicalDigest(prepared) };
  const launch = { ...prior.phase.launch, handle: { ...prior.phase.launch.handle, workspaceLeaseDigest: canonicalDigest(lease) }, start: { ...prior.phase.launch.start, ...reboundTarget } };
  const original = brokerAttempt.parse({ ...prior, ...reboundTarget, prepared, phase: { ...prior.phase, launch } });
  const originalEvidence = { target: reboundTarget, handle: launch.handle, start: launch.start, death: prior.phase.death, exit: prior.phase.closeObservation ?? { kind: "unobserved" } };
  const permission = pushReadPermission.parse({ ...supplied.permission, original: reboundTarget, originalEvidenceDigest: canonicalDigest(originalEvidence), workspaceLeaseDigest: canonicalDigest(lease) });
  const receipt = pushReadReceipt.parse({ ...supplied, permission, handle: { ...supplied.handle, workspaceLeaseDigest: canonicalDigest(lease) },
    start: { ...supplied.start, ...pushReadPermissionTarget(permission) } });
  const scope = { jobId: original.jobId, generation: original.generation }, target = brokerTarget.strip().parse(original);
  assert.equal(original.phase.kind, "uncertain"); if (original.phase.kind !== "uncertain" || original.phase.launch.kind !== "spent" || !original.phase.death) assert.fail();
  const phase = original.phase; if (phase.launch.kind !== "spent") assert.fail();
  const originalLaunch = phase.launch; assert.ok(scope.generation <= 64);
  const directory = await mkdtemp(join(tmpdir(), "crew-read-registry-")), state = join(directory, "state");
  const config = { directory: state, installationId: permission.installationId, instanceId: permission.instanceId, policyDigest: "e".repeat(64), create: true };
  await mkdir(state, { mode: 0o700 }); await copyFile(await realpath(process.execPath), join(directory, "node")); await chmod(join(directory, "node"), 0o700);
  let source = await readFile(new URL("../fixtures/job-broker-state.mts", import.meta.url), "utf8");
  source = source.replaceAll(/"(\.\.\/\.\.\/src\/service\/[^"\n]+\.ts)"/g,
    (_specifier: string, relative: string) => JSON.stringify(new URL(relative, import.meta.url).href));
  source = source.replace('"zod"', JSON.stringify(new URL("../../node_modules/zod/index.js", import.meta.url).href));
  await writeFile(join(directory, "driver.mts"), source, { mode: 0o600 });
  async function connect() {
    await writeFile(join(directory, "config.json"), JSON.stringify(config), { mode: 0o600 });
    const child = spawn(new URL("../../.proof/bin/job-runtime-launch", import.meta.url).pathname,
      [state, join(directory, "node"), join(directory, "driver.mts"), join(directory, "config.json")], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume(); const closed = once(child, "close"), lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.deepEqual(await lines.next(), { value: '{"ready":true}', done: false });
    return { async call(action: string, value?: unknown, extra?: unknown): Promise<z.infer<typeof registryReply>> {
      child.stdin.write(JSON.stringify({ action, value, extra }) + "\n"); const line = await lines.next(); assert.equal(line.done, false);
      return registryReply.parse(JSON.parse(line.value));
    }, async kill() { child.kill("SIGKILL"); await closed; } };
  }
  let current: Awaited<ReturnType<typeof connect>> | null = null;
  const result = (value: z.infer<typeof registryReply>) => { assert.ok("result" in value, JSON.stringify(value)); return value.result; };
  try {
    current = await connect();
    for (let previousGeneration = 0; previousGeneration < scope.generation; previousGeneration++) {
      result(await current.call("adopt", { jobId: scope.jobId, previousGeneration, adoptionId: randomUUID() }));
      if (previousGeneration + 1 < scope.generation) {
        result(await current.call("seal", { ...scope, generation: previousGeneration + 1 }));
        result(await current.call("quiesce", { ...scope, generation: previousGeneration + 1 }));
      }
    }
    result(await current.call("reserve", brokerIntent.strip().parse(original)));
    result(await current.call("handle", target, originalLaunch.handle));
    result(await current.call("spend", target, { kind: "claimed", receipt: originalLaunch.start }));
    result(await current.call("running", target));
    if (phase.closeObservation) result(await current.call("exit", target, phase.closeObservation));
    result(await current.call("uncertain", target, "result_unproven")); result(await current.call("death", target, phase.death));
    result(await current.call("seal", scope)); result(await current.call("quiesce", scope));
    assert.deepEqual(result(await current.call("read-reserve", permission, "cancelled")), { fresh: true, probe: { permission, phase: { kind: "intent" } } });
    assert.deepEqual(await current.call("read-launching", pushReadPermissionTarget(permission)), { code: "broker_recovery_required" });
    const seal = { version: 1, scope, identity: { installationId: config.installationId, instanceId: config.instanceId, policyDigest: config.policyDigest }, sealedThrough: 0 };
    result(await current.call("read-sync", { seal, revision: 0 }));
    assert.deepEqual(await current.call("read-launching", pushReadPermissionTarget(permission), "cancelled"), { code: "broker_recovery_required" });
    const reserved = result(await current.call("read-reserve", permission));
    assert.deepEqual(reserved, { fresh: false, probe: { permission, phase: { kind: "intent" } } });
    assert.deepEqual(result(await current.call("read-reserve", permission)), { fresh: false, probe: { permission, phase: { kind: "intent" } } });
    const readTarget = pushReadPermissionTarget(permission);
    assert.deepEqual(await current.call("read-handle", readTarget, receipt.handle), { code: "broker_recovery_required" });
    result(await current.call("read-launching", readTarget));
    assert.deepEqual(await current.call("read-launching", readTarget), { code: "broker_recovery_required" });
    result(await current.call("read-handle", readTarget, receipt.handle));
    result(await current.call("read-spend", readTarget, { kind: "claimed", receipt: receipt.start }));
    result(await current.call("read-running", readTarget));
    const runningRegistry = brokerRegistry.parse(result(await current.call("snapshot")));
    const scopes = brokerOwnedPhysicalScopes(runningRegistry).flatMap(record => record.physical ? [{ attemptId: record.attemptId,
      cgroupInode: record.physical.cgroupInode, populated: false, pids: [] }] : []);
    const coverage = brokerCoverage.parse({ registry: runningRegistry, scopes, orphanedScopes: [], changedScopes: [], preparations: [], artifactReads: [], inflight: [] });
    assert.equal(brokerCoverageSettledFor(coverage, scope, true), false, "A quiesced mutation cannot hide its unproven reader");
    assert.equal(brokerCoverageHasNoWriters(coverage, scope), false, "Source guards must include the reader independently of its original writer");
    const changed = scopes.map(item => item.attemptId === permission.probeId ? { ...item, cgroupInode: "1001" } : item);
    assert.equal(brokerCoverage.safeParse({ ...coverage, scopes: changed }).success, false, "Reader inode changes cannot disappear from coverage");
    assert.deepEqual(await current.call("read-running", readTarget), { code: "broker_recovery_required" });
    assert.deepEqual(result(await current.call("gate-writes")), [originalLaunch.start.nonce + "\n", receipt.start.nonce + "\n"]);
    result(await current.call("read-exit", readTarget, receipt.exit));
    const completed = brokerPushReadProbe.parse(result(await current.call("read-complete", readTarget, receipt)));
    assert.equal(completed.phase.kind, "completed");
    assert.deepEqual(await current.call("ack", target, "0".repeat(64)), { code: "broker_conflict" }, "Reader success cannot fabricate an ordinary original completion");
    const beforeStatus = result(await current.call("snapshot")); assert.deepEqual(result(await current.call("read-status", readTarget)), completed);
    assert.deepEqual(result(await current.call("snapshot")), beforeStatus);
    const unstartedPermission = pushReadPermission.parse({ ...permission, ordinal: 2, probeId: randomUUID() }), unstartedTarget = pushReadPermissionTarget(unstartedPermission);
    result(await current.call("read-reserve", unstartedPermission)); result(await current.call("read-seal", scope));
    const unstarted = brokerPushReadProbe.parse(result(await current.call("read-status", unstartedTarget)));
    assert.equal(unstarted.phase.kind, "uncertain"); if (unstarted.phase.kind !== "uncertain") assert.fail();
    assert.equal(unstarted.phase.launch.kind, "not_started"); assert.equal(unstarted.phase.death, null);
    const cancelledRegistry = brokerRegistry.parse(result(await current.call("snapshot")));
    assert.ok(brokerAttemptIds(cancelledRegistry).includes(unstartedPermission.probeId));
    assert.equal(brokerOwnedPhysicalScopes(cancelledRegistry).some(record => record.attemptId === unstartedPermission.probeId), false);
    const phantom = { attemptId: unstartedPermission.probeId, cgroupInode: "2001", populated: false, pids: [] };
    assert.equal(brokerCoverage.safeParse({ ...coverage, registry: cancelledRegistry, scopes: [...scopes, phantom] }).success, false);
    result(await current.call("read-sync", { seal, revision: 1 }));
    assert.deepEqual(await current.call("read-launching", unstartedTarget), { code: "broker_recovery_required" });
    assert.deepEqual(await current.call("read-exit", unstartedTarget, { kind: "signal", signal: 9 }), { code: "broker_conflict" });
    const negative = { version: 1, permission: unstartedPermission, observedAt: new Date().toISOString() };
    const noLaunchReceipt = { ...negative, proofDigest: canonicalDigest(negative) };
    assert.deepEqual(await current.call("read-unlaunched", unstartedTarget, { receipt: noLaunchReceipt,
      withdrawn: { kind: "reserved", permission: unstartedPermission, start: null } }), { code: "broker_recovery_required" });
    const withdrawn = { kind: "revoked", permission: unstartedPermission, start: null, reason: "withdrawn", revokedAt: negative.observedAt };
    const neverLaunched = brokerPushReadProbe.parse(result(await current.call("read-unlaunched", unstartedTarget, { receipt: noLaunchReceipt, withdrawn })));
    assert.equal(neverLaunched.phase.kind, "never_launched");
    assert.deepEqual(result(await current.call("read-unlaunched", unstartedTarget, { receipt: noLaunchReceipt, withdrawn })), neverLaunched);
    const nextPermission = pushReadPermission.parse({ ...permission, ordinal: 3, probeId: randomUUID() }), nextTarget = pushReadPermissionTarget(nextPermission);
    const nextHandle = { ...receipt.handle, attemptId: nextPermission.probeId, nonce: "7".repeat(64) };
    const nextStart = { ...receipt.start, ...nextTarget, nonce: nextHandle.nonce };
    result(await current.call("read-reserve", nextPermission)); result(await current.call("read-launching", nextTarget)); result(await current.call("read-handle", nextTarget, nextHandle));
    result(await current.call("read-spend", nextTarget, { kind: "claimed", receipt: nextStart })); result(await current.call("read-running", nextTarget));
    result(await current.call("read-seal", scope));
    assert.deepEqual(await current.call("read-sync", { seal, revision: 1 }), { code: "broker_recovery_required" });
    result(await current.call("read-sync", { seal: { ...seal, sealedThrough: permission.readEpoch }, revision: 2 }));
    assert.deepEqual(await current.call("read-running", nextTarget), { code: "broker_recovery_required" });
    result(await current.call("read-exit", nextTarget, { kind: "signal", signal: 9 }));
    await current.kill(); current = null; config.create = false; current = await connect();
    const restored = brokerPushReadProbe.parse(result(await current.call("read-status", nextTarget)));
    assert.equal(restored.phase.kind, "uncertain"); if (restored.phase.kind !== "uncertain") assert.fail();
    assert.deepEqual(restored.phase.closeObservation, { kind: "signal", signal: 9 }); assert.equal(restored.phase.death, null);
    const snapshot = brokerRegistry.parse(result(await current.call("snapshot")));
    assert.deepEqual(snapshot.jobs.find(job => job.jobId === scope.jobId)?.readAdmission, { sealedThrough: permission.readEpoch, revision: 2, pending: true });
    assert.deepEqual(result(await current.call("read-status", unstartedTarget)), neverLaunched);
    assert.deepEqual(result(await current.call("read-status", readTarget)), completed);
    assert.deepEqual(brokerTarget.strip().parse(snapshot.attempts[0]), target);
    assert.equal(canonicalDigest(snapshot.attempts[0].prepared), target.preparedDigest);
    for (let index = 0; index < 4; index++) {
      const jobId = randomUUID(), operationId = randomUUID();
      result(await current.call("adopt", { jobId, previousGeneration: 0, adoptionId: randomUUID() }));
      const prepared = { version: 1, backend: "broker", kind: "fetch_repository", descriptorDigest: "a".repeat(64), bindingRevision: 1,
        authorizationDigest: "b".repeat(64), workspaceLeaseDigest: permission.workspaceLeaseDigest,
        recipe: { kind: "fetch", plan: { jobId, operationId, repository: permission.plan.repository, transport: permission.plan.transport,
          branch: "main", expected: permission.plan.target } } };
      const intent = brokerIntent.parse({ ownerId: original.ownerId, jobId, generation: 1, operationId, attemptId: randomUUID(), backend: "broker",
        inputDigest: "c".repeat(64), preparedDigest: canonicalDigest(prepared), prepared });
      if (index === 0) assert.deepEqual(await current.call("reserve", { ...intent, attemptId: unstartedPermission.probeId }),
        { code: "broker_conflict" }, "An unstarted reader's identifier cannot be recycled for another launch");
      const reservation: z.infer<typeof registryReply> = await current.call("reserve", intent);
      if (index < 3) assert.equal(z.object({ fresh: z.boolean() }).parse(result(reservation)).fresh, true);
      else assert.deepEqual(reservation, { code: "broker_busy" }, "Three writes plus one unresolved reader consume the shared four launches");
    }
    const read = verifiedPushReadReceipt.parse(receipt);
    const completion = pushReconciledCompletion.parse({ version: 3, kind: "completed", target,
      result: reconciledPushResult(read), evidence: { backend: "broker", kind: "push_readback", read,
        original: { target, handle: originalLaunch.handle, start: originalLaunch.start, exit: phase.closeObservation ?? { kind: "unobserved" }, death: phase.death } } });
    const acknowledgment = pushReconciledRetirement.parse({ version: 3, target, resultDigest: canonicalDigest(completion.result), completionDigest: canonicalDigest(completion),
      retired: { backend: "broker", receipt: { kind: "push_readback", completion } } });
    const pin = (inode: string) => ({ device: lease.device, inode });
    const planBody = { version: 1, target: readTarget, terminalDigest: canonicalDigest({ kind: "read", receipt }),
      authority: { kind: "acknowledged", completionDigest: canonicalDigest(completion), acknowledgmentDigest: canonicalDigest(acknowledgment) },
      lease, handle: receipt.handle, death: receipt.death, pins: { root: pin(lease.rootInode), work: pin(views.workInode),
        parents: { home: pin("101"), tmp: pin("102"), output: pin("103") }, children: { home: pin(views.homeInode), tmp: pin(views.tmpInode), output: pin(views.outputInode) },
        cgroupRoot: { device: "1", inode: "104" } } };
    const plan = brokerReadRemovalPlan.parse({ ...planBody, evidenceDigest: canonicalDigest(planBody) });
    const inspection = { kind: "acknowledged", target: readTarget, terminal: { kind: "read", receipt }, completion, acknowledgment };
    const certificateBody = { version: 1, plan, absent: { scope: true, home: true, tmp: true, output: true } };
    const certificate = brokerReadRemovalCertificate.parse({ ...certificateBody, evidenceDigest: canonicalDigest(certificateBody) });
    assert.deepEqual(await current.call("read-removing", { target: readTarget, inspection, plan }), { code: "broker_recovery_required" }, "Root requires its own full ACK before selected physical removal");
    assert.deepEqual(await current.call("read-removed", { target: readTarget, certificate }), { code: "broker_recovery_required" }, "Absence alone cannot create physical retirement");
    assert.deepEqual(await current.call("ack-reconciled", completion), { code: "broker_recovery_required" }, "A winning read cannot hide another unproven reader");
    const { evidenceDigest: _, ...deathBody } = receipt.death;
    const nextDeath = { ...deathBody, attemptId: nextPermission.probeId };
    result(await current.call("read-death", nextTarget, { ...nextDeath, evidenceDigest: canonicalDigest(nextDeath) }));
    let retired = brokerAttempt.parse(result(await current.call("ack-reconciled", completion)));
    assert.equal(retired.phase.kind, "retired"); if (retired.phase.kind !== "retired") assert.fail();
    assert.deepEqual(retired.phase.reconciliation?.retired.receipt.completion, completion);
    assert.deepEqual(await current.call("ack", target, retired.phase.resultDigest), { code: "broker_conflict" }, "A result digest alone cannot acknowledge the semantic completion");
    assert.deepEqual(retired.phase.reconciliation, acknowledgment);
    const removing = brokerPushReadProbe.parse(result(await current.call("read-removing", { target: readTarget, inspection, plan })));
    assert.equal(removing.physical?.kind, "removing"); assert.deepEqual(removing.phase, completed.phase);
    const pendingRegistry = brokerRegistry.parse(result(await current.call("snapshot")));
    const known = brokerOwnedPhysicalScopes(pendingRegistry).flatMap(record => record.physical ? [{ attemptId: record.attemptId, cgroupInode: record.physical.cgroupInode, populated: false, pids: [] }] : []);
    const pendingCoverage = brokerCoverage.parse({ ...coverage, registry: pendingRegistry, scopes: known });
    assert.equal(brokerCoverageHasNoWriters(pendingCoverage, scope), false, "Proven death cannot conceal pending physical removal");
    assert.deepEqual(await current.call("adopt", { jobId: scope.jobId, previousGeneration: scope.generation, adoptionId: randomUUID() }), { code: "broker_recovery_required" });
    await current.kill(); current = null; current = await connect();
    assert.deepEqual(result(await current.call("read-status", readTarget)), removing, "Crash preserves the exact durable removal intent");
    const removed = brokerPushReadProbe.parse(result(await current.call("read-removed", { target: readTarget, certificate })));
    assert.deepEqual(result(await current.call("read-removed", { target: readTarget, certificate })), removed);
    assert.deepEqual(removed.phase, completed.phase);
    const removedRegistry = brokerRegistry.parse(result(await current.call("snapshot")));
    assert.ok(brokerAttemptIds(removedRegistry).includes(permission.probeId));
    assert.equal(brokerOwnedPhysicalScopes(removedRegistry).some(record => record.attemptId === permission.probeId), false);
    assert.ok(brokerOwnedPhysicalScopes(removedRegistry).some(record => record.attemptId === target.attemptId), "Original source scope remains retained");
    const originalScopes = known.filter(record => record.attemptId !== permission.probeId), recreated = known.find(record => record.attemptId === permission.probeId); assert.ok(recreated);
    const removedCoverage = brokerCoverage.parse({ ...pendingCoverage, registry: removedRegistry, scopes: originalScopes });
    assert.equal(brokerCoverageHasNoWriters(removedCoverage, scope), true);
    const orphaned = brokerCoverage.parse({ ...removedCoverage, scopes: [...originalScopes, recreated], orphanedScopes: [recreated] });
    assert.equal(brokerCoverageHasNoWriters(orphaned, scope), false, "A recreated removed ID is an orphan even with its previous inode");
    retired = brokerAttempt.parse(result(await current.call("status", target)));
    result(await current.call("adopt", { jobId: scope.jobId, previousGeneration: scope.generation, adoptionId: randomUUID() }));
    assert.deepEqual(result(await current.call("ack-reconciled", completion)), retired, "The full original ACK remains repeatable after generation adoption");
    await current.kill(); current = null; current = await connect();
    assert.deepEqual(result(await current.call("ack-reconciled", completion)), retired, "Restart retains the full semantic ACK and original physical history");
    {
      // Controlled registry transitions and certificate metadata only. These
      // assertions do not qualify SQL eligibility or physical resource removal.
      const remaining = brokerPushReadProbe.parse(result(await current.call("read-status", nextTarget))), terminal = brokerPushReadTerminal(remaining);
      assert.ok(remaining.phase.kind === "uncertain" && remaining.phase.death && "handle" in remaining.phase.launch && terminal);
      const nextHandle = remaining.phase.launch.handle;
      const remainingBody = { ...planBody, target: nextTarget, terminalDigest: canonicalDigest(terminal), authority: { kind: "nonselected" },
        handle: nextHandle, death: remaining.phase.death, pins: { ...planBody.pins, children: {
          home: pin(nextHandle.views.homeInode), tmp: pin(nextHandle.views.tmpInode), output: pin(nextHandle.views.outputInode) } } };
      const remainingPlan = brokerReadRemovalPlan.parse({ ...remainingBody, evidenceDigest: canonicalDigest(remainingBody) });
      result(await current.call("read-removing", { target: nextTarget, inspection: { kind: "nonselected", target: nextTarget, terminal }, plan: remainingPlan }));
      const remainingCertificateBody = { version: 1, plan: remainingPlan, absent: certificate.absent };
      result(await current.call("read-removed", { target: nextTarget,
        certificate: { ...remainingCertificateBody, evidenceDigest: canonicalDigest(remainingCertificateBody) } }));
      const frozen = brokerRetirement.parse(result(await current.call("status", target)));
      const { children: _children, ...negativePins } = planBody.pins;
      const neverLaunched = (frozen.reads ?? []).flatMap(probe => {
        if (probe.phase.kind !== "never_launched") return [];
        const body = { version: 1, target: pushReadPermissionTarget(probe.permission), terminalDigest: canonicalDigest(brokerPushReadTerminal(probe)),
          lease, bootId: frozen.phase.death.bootId, observedAt: new Date().toISOString(), pins: negativePins, absent: certificate.absent };
        return [brokerNeverLaunchedAbsence.parse({ ...body, evidenceDigest: canonicalDigest(body) })];
      });
      assert.equal(neverLaunched.length, 1); assert.equal(frozen.reads?.filter(probe => probe.physical?.kind === "removed").length, 2);
      const cold = syntheticColdReceipt({ attempt: frozen, identity: seal.identity, authority: { kind: "acknowledged",
        completionDigest: canonicalDigest(completion), acknowledgmentDigest: canonicalDigest(acknowledgment) }, neverLaunched,
        resources: { lease, pins: { ...planBody.pins, children: { home: pin(frozen.phase.handle.views.homeInode),
          tmp: pin(frozen.phase.handle.views.tmpInode), output: pin(frozen.phase.handle.views.outputInode) } } } });
      assert.deepEqual(cold.attempt.phase.reconciliation, acknowledgment);
      const privateSnapshot = brokerPrivateRegistry.parse(result(await current.call("private-snapshot")));
      brokerPrivateRegistry.parse({ ...privateSnapshot, retiring: [{ target, phase: { kind: "publishing", certificate: cold.certificate,
        neverLaunched, archiveDigest: canonicalDigest(cold) } }] });
      const aliasBase = { version: 1, identity: cold.identity, original: target, archiveDigest: canonicalDigest(cold) };
      for (const member of [{ kind: "original", intentDigest: canonicalDigest(brokerIntent.strip().parse(frozen)) },
        ...(frozen.reads ?? []).map(probe => ({ kind: "read", target: pushReadPermissionTarget(probe.permission) }))]) {
        const alias = brokerArchiveAlias.parse({ ...aliasBase, member }); assert.equal(brokerArchiveAliasMatchesReceipt(alias, cold), true);
        if (alias.member.kind === "read") assert.equal(brokerArchiveAliasMatchesReceipt(brokerArchiveAlias.parse({ ...alias,
          member: { ...alias.member, target: { ...alias.member.target, probeId: randomUUID() } } }), cold), false);
      }
    }
  } finally { await current?.kill(); await rm(directory, { recursive: true, force: true }); }
}
