import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerHandle, brokerDeath } from "../../src/service/job-broker-process-contract.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { pushOriginalEvidence, pushReadPermission, pushReadPermissionTarget, verifiedPushReadReceipt,
  pushReconciledCompletion, reconciledPushResult } from "../../src/service/job-publication-readback-contract.ts";

/** Controlled receipt metadata for contract/SQL tests, never physical proof. */
export function syntheticPushReadback(input: { exit?: z.infer<typeof pushOriginalEvidence>["exit"]; maximal?: boolean; noop?: boolean; leaseRoot?: string } = {}) {
  const at = Date.now(), time = (offset: number) => new Date(at + offset).toISOString();
  const bootId = randomUUID(), installationId = randomUUID(), instanceId = randomUUID();
  const target = { ownerId: input.maximal ? "\u0001".repeat(256) : "owner", jobId: randomUUID(), generation: Number.MAX_SAFE_INTEGER,
    operationId: randomUUID(), attemptId: randomUUID(), backend: "broker", inputDigest: "a".repeat(64), preparedDigest: "b".repeat(64) };
  const lease = brokerWorkspaceLease.parse({ jobId: target.jobId, projectId: 2147483647, phase: "ready", policyDigest: "e".repeat(64),
    bytes: 5 * 1024 ** 3, inodes: 1000000, poolUuid: randomUUID(), device: "7".repeat(20), root: input.leaseRoot ?? "/var/lib/crew/fixture/broker",
    rootInode: "6".repeat(20), credentialUid: 60000, credentialGid: 60000 });
  function handle(attemptId: string, nonce: string, read: boolean, pid: number) {
    return brokerHandle.parse({ version: 1, attemptId, nonce, resourcePolicyDigest: canonicalDigest(brokerResourcePolicy),
      workspaceLeaseDigest: input.leaseRoot === undefined ? "c".repeat(64) : canonicalDigest(lease), deadlineNs: "9".repeat(20), cgroupInode: "8".repeat(20), credentialUid: 60000,
      views: { layout: "private_quota_v1", mode: read ? "read_only" : "mutation", device: "7".repeat(20), projectId: 2147483647,
        hardBytes: 5 * 1024 ** 3, hardInodes: 1000000, rootInode: "6".repeat(20), workInode: "5".repeat(20), homeInode: "4".repeat(20),
        tmpInode: "3".repeat(20), outputInode: "2".repeat(20) },
      supervisor: { bootId, pid, birth: "1".repeat(20) }, worker: { bootId, pid: pid + 1, birth: "2".repeat(20) } });
  }
  function death(handle: z.infer<typeof brokerHandle>, offset: number) {
    const observedProcesses = [handle.supervisor, handle.worker];
    if (input.maximal) for (let n = 2; n < brokerResourcePolicy.pids; n++) {
      observedProcesses.push({ bootId, pid: handle.worker.pid + n, birth: "9".repeat(20) });
    }
    const value = { version: 1, attemptId: handle.attemptId, bootId, cgroupInode: handle.cgroupInode,
      observedBy: { bootId, pid: 4194304, birth: "8".repeat(20) }, observedAt: time(offset), procsEmpty: true,
      populated: false, observedProcesses, observedProcessesGone: true };
    return brokerDeath.parse({ ...value, evidenceDigest: canonicalDigest(value) });
  }
  const originalHandle = handle(target.attemptId, "d".repeat(64), false, 4000000);
  const original = pushOriginalEvidence.parse({ target, handle: originalHandle,
    start: { ...target, version: 1, installationId, instanceId, nonce: originalHandle.nonce, catalogDigest: "e".repeat(64), claimedAt: time(-3000) },
    exit: input.exit ?? { kind: "unobserved" }, death: death(originalHandle, -2000) });
  const oid = { format: "sha256", hex: "f".repeat(64) };
  const permission = pushReadPermission.parse({ version: 1, kind: "push_readback", probeId: randomUUID(), ordinal: 1,
    original: original.target, originalEvidenceDigest: canonicalDigest(original),
    plan: { jobId: target.jobId, operationId: target.operationId, repository: { host: "github.com", owner: "o".repeat(39), name: "n".repeat(100) },
      transport: "ssh", expectedOld: input.noop ? oid : { ...oid, hex: "0".repeat(64) }, target: oid }, bindingRevision: Number.MAX_SAFE_INTEGER,
    authorizationDigest: "1".repeat(64), workspaceLeaseDigest: originalHandle.workspaceLeaseDigest, installationId, instanceId,
    readEpoch: Number.MAX_SAFE_INTEGER, installationReadEpoch: Number.MAX_SAFE_INTEGER,
    reservedAt: time(0), claimBy: time(150000), windowDeadline: time(600000) });
  const readHandle = handle(permission.probeId, "2".repeat(64), true, 4100000);
  const read = verifiedPushReadReceipt.parse({ version: 1, permission, handle: readHandle,
    start: { ...pushReadPermissionTarget(permission), version: 1, installationId, instanceId, nonce: readHandle.nonce,
      readEpoch: permission.readEpoch, installationReadEpoch: permission.installationReadEpoch, claimedAt: time(1000) },
    exit: { kind: "exit", code: 0 }, death: death(readHandle, 2000), outputDigest: "3".repeat(64),
    observation: { kind: "verified", target: oid, ref: `refs/heads/codex/crew-${target.jobId}` } });
  const completion = pushReconciledCompletion.parse({ kind: "completed", version: 3, target: original.target,
    result: reconciledPushResult(read), evidence: { backend: "broker", kind: "push_readback", original, read } });
  return { original, permission, read, completion, lease };
}
