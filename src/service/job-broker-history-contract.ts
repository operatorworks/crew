import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerIntent, brokerRetirement, brokerTarget, brokerRegistryIdentity, brokerRegistry, brokerRegistryMembersMatch, brokerOwnedPhysicalScopes } from "./job-broker-contract.ts";
import { brokerOriginalRemovalPlan, brokerOriginalRemovalCertificate } from "./job-broker-original-removal-contract.ts";
import { brokerRemovalResources, brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";
import { brokerPushReadTerminal } from "./job-broker-read-state-contract.ts";
import { pushReadPermissionTarget, pushReadTarget, pushReadbackPolicy, metadataReadbackPolicy } from "./job-publication-readback-contract.ts";
import { effectRetirement } from "./job-effect-contract.ts";
import { brokerWorkerFactsBytes } from "./job-broker-facts.ts";
import { publicationBounds } from "./job-publication-bounds.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const brokerHistoryPolicy = Object.freeze({ neverAbsenceBytes: brokerReadRemovalPolicy.planBytes,
  coldReceiptBytes: 32 * 1024 ** 2 + 512 * 1024, aliasBytes: 8 * 1024,
  activeBytes: 32 * 1024 ** 2, gcSlots: 4, gcSlotBytes: 512 * 1024 });
const absent = brokerOriginalRemovalCertificate.shape.absent;
const negativePins = brokerRemovalResources.shape.pins.pick({ root: true, work: true, parents: true, cgroupRoot: true });

/** Private negative observation, never a fabricated native handle. The owner
 * must also retain the exact SQL-terminal never-launched receipt and prove
 * current named absence; the wire probe itself remains unchanged. */
export const brokerNeverLaunchedAbsence = z.strictObject({ version: z.literal(1), target: pushReadTarget, terminalDigest: digest,
  lease: brokerRemovalResources.shape.lease, bootId: z.uuid().overwrite(value => value.toLowerCase()), observedAt: z.iso.datetime(),
  pins: negativePins, absent, evidenceDigest: digest,
}).refine(({ evidenceDigest, ...value }) => {
  const { lease, pins, target } = value, directories = [pins.root, pins.work, ...Object.values(pins.parents)];
  return evidenceDigest === canonicalDigest(value) && Buffer.byteLength(JSON.stringify({ ...value, evidenceDigest })) <= brokerHistoryPolicy.neverAbsenceBytes &&
    lease.jobId === target.original.jobId && pins.root.inode === lease.rootInode && directories.every(pin => pin.device === lease.device) &&
    new Set(directories.map(pin => pin.inode)).size === directories.length;
});

export function brokerOriginalPlanMatchesAttempt(attempt: z.infer<typeof brokerRetirement>, plan: z.infer<typeof brokerOriginalRemovalPlan>) {
  const { phase } = attempt;
  if (canonicalDigest(plan.target) !== canonicalDigest(brokerTarget.strip().parse(attempt)) || plan.terminalDigest !== canonicalDigest(attempt) ||
      canonicalDigest(plan.handle) !== canonicalDigest(phase.handle)) return false;
  if (phase.reconciliation) return plan.authority.completionDigest === canonicalDigest(phase.reconciliation.retired.receipt.completion) &&
    plan.authority.acknowledgmentDigest === canonicalDigest(phase.reconciliation);
  const acknowledgment = { version: 2, target: plan.target, resultDigest: phase.resultDigest, completionDigest: plan.authority.completionDigest,
    retired: { backend: "broker", receipt: attempt } };
  const parsed = effectRetirement.safeParse(acknowledgment);
  return parsed.success && plan.authority.acknowledgmentDigest === canonicalDigest(parsed.data);
}

export const brokerColdReceipt = z.strictObject({ version: z.literal(1), identity: brokerRegistryIdentity, attempt: brokerRetirement,
  certificate: brokerOriginalRemovalCertificate, neverLaunched: z.array(brokerNeverLaunchedAbsence).max(pushReadbackPolicy.maximumProbes), evidenceDigest: digest,
}).refine(({ evidenceDigest, ...value }) => {
  const { attempt, certificate, identity, neverLaunched } = value, probes = attempt.reads ?? [], plan = certificate.plan;
  if (evidenceDigest !== canonicalDigest(value) || Buffer.byteLength(JSON.stringify({ ...value, evidenceDigest })) > brokerHistoryPolicy.coldReceiptBytes ||
      identity.installationId !== attempt.phase.start.installationId || identity.instanceId !== attempt.phase.start.instanceId ||
      !brokerOriginalPlanMatchesAttempt(attempt, certificate.plan) || new Set(neverLaunched.map(proof => proof.target.probeId)).size !== neverLaunched.length) return false;
  if (neverLaunched.length !== probes.filter(probe => probe.phase.kind === "never_launched").length) return false;
  return probes.every(probe => {
    if (probe.phase.kind !== "never_launched") return probe.physical?.kind === "removed";
    const proof = neverLaunched.find(proof => proof.target.probeId === probe.permission.probeId);
    if (!proof || probe.physical || canonicalDigest(proof.target) !== canonicalDigest(pushReadPermissionTarget(probe.permission)) ||
        proof.terminalDigest !== canonicalDigest(brokerPushReadTerminal(probe)) || canonicalDigest(proof.lease) !== canonicalDigest(plan.lease) ||
        canonicalDigest(proof.pins.root) !== canonicalDigest(plan.pins.root) || canonicalDigest(proof.pins.work) !== canonicalDigest(plan.pins.work) ||
        canonicalDigest(proof.pins.parents) !== canonicalDigest(plan.pins.parents)) return false;
    return proof.bootId !== plan.death.bootId || canonicalDigest(proof.pins.cgroupRoot) === canonicalDigest(plan.pins.cgroupRoot);
  });
});

/** Operation and physical UUIDs use separate filesystem namespaces. This
 * record binds either namespace member to one full immutable receipt. */
export const brokerArchiveAlias = z.strictObject({ version: z.literal(1), identity: brokerRegistryIdentity, original: brokerTarget, archiveDigest: digest,
  member: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("original"), intentDigest: digest }),
    z.strictObject({ kind: z.literal("read"), target: pushReadTarget })]),
}).refine(value => Buffer.byteLength(JSON.stringify(value)) <= brokerHistoryPolicy.aliasBytes &&
  (value.member.kind === "original" || canonicalDigest(value.member.target.original) === canonicalDigest(value.original)));

export function brokerArchiveAliasMatchesReceipt(alias: z.infer<typeof brokerArchiveAlias>, receipt: z.infer<typeof brokerColdReceipt>) {
  if (canonicalDigest(alias.identity) !== canonicalDigest(receipt.identity) || alias.archiveDigest !== canonicalDigest(receipt) ||
      canonicalDigest(alias.original) !== canonicalDigest(brokerTarget.strip().parse(receipt.attempt))) return false;
  if (alias.member.kind === "original") return alias.member.intentDigest === canonicalDigest(brokerIntent.strip().parse(receipt.attempt));
  const target = alias.member.target;
  return (receipt.attempt.reads ?? []).some(probe => canonicalDigest(pushReadPermissionTarget(probe.permission)) === canonicalDigest(target));
}

export const brokerOriginalGcSlot = z.strictObject({ target: brokerTarget, phase: z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("removing"), plan: brokerOriginalRemovalPlan }),
  z.strictObject({ kind: z.literal("absent"), certificate: brokerOriginalRemovalCertificate }),
  z.strictObject({ kind: z.literal("publishing"), certificate: brokerOriginalRemovalCertificate,
    neverLaunched: z.array(brokerNeverLaunchedAbsence).max(pushReadbackPolicy.maximumProbes), archiveDigest: digest }),
]) }).refine(value => {
  const plan = value.phase.kind === "removing" ? value.phase.plan : value.phase.certificate.plan;
  return canonicalDigest(plan.target) === canonicalDigest(value.target) && Buffer.byteLength(JSON.stringify(value)) <= brokerHistoryPolicy.gcSlotBytes;
});
type GrowthInput = Pick<z.infer<typeof brokerRegistry>, "attempts"> & { revision: number; retiring: z.infer<typeof brokerOriginalGcSlot>[] };

/** Occupied slots retain their remaining growth reserve. A half-written plan
 * cannot let a later admission spend its certificate/publication headroom. */
export function brokerHistoryMaintenanceReserve(value: Pick<GrowthInput, "revision" | "retiring">) {
  const maximumArrayBytes = brokerHistoryPolicy.gcSlots * brokerHistoryPolicy.gcSlotBytes + brokerHistoryPolicy.gcSlots + 1;
  return Math.max(0, maximumArrayBytes - Buffer.byteLength(JSON.stringify(value.retiring))) +
    Math.max(0, String(Number.MAX_SAFE_INTEGER).length - String(value.revision).length);
}

export function brokerRegistryGrowthBytes(value: GrowthInput) {
  const original = brokerOwnedPhysicalScopes(value).filter(record => record.kind === "original" && record.unproven).length * (brokerWorkerFactsBytes + 256 * 1024);
  const acknowledgment = value.attempts.filter(attempt => attempt.prepared.version === 3 && attempt.phase.kind === "uncertain" &&
    attempt.phase.launch.kind === "spent" && attempt.phase.death).length * (4 * pushReadbackPolicy.receiptBytes + 1024);
  const metadata = value.attempts.filter(attempt => attempt.prepared.version === 4 && attempt.phase.kind !== "completed" && attempt.phase.kind !== "retired")
    .reduce((bytes,attempt)=>bytes + publicationBounds.futureReconciliationBytes -
      (attempt.reads?.length ?? 0) * (metadataReadbackPolicy.probeBytes + brokerReadRemovalPolicy.physicalBytes),0);
  const readers = value.attempts.flatMap(attempt => attempt.reads ?? []).reduce((bytes, probe) => {
    if (probe.physical?.kind === "removed" || probe.phase.kind === "never_launched") return bytes;
    if (probe.physical?.kind === "removing") return bytes + 1024;
    if (probe.phase.kind === "completed" || probe.phase.kind === "uncertain" && probe.phase.death && "handle" in probe.phase.launch) return bytes + brokerReadRemovalPolicy.physicalBytes;
    if (probe.phase.kind === "uncertain" && probe.phase.death) return bytes;
    return bytes + (probe.permission.version === 2 ? Math.max(0,metadataReadbackPolicy.probeBytes-Buffer.byteLength(JSON.stringify(probe))) : pushReadbackPolicy.reserveBytes)
      + brokerReadRemovalPolicy.physicalBytes;
  }, 0);
  return original + acknowledgment + metadata + readers + brokerHistoryMaintenanceReserve(value);
}

export function brokerPublicRegistry(value: Pick<z.infer<typeof brokerRegistry>, "installationId" | "instanceId" | "policyDigest" | "jobs" | "attempts">): z.infer<typeof brokerRegistry> {
  return { version: 1, installationId: value.installationId, instanceId: value.instanceId, policyDigest: value.policyDigest, jobs: value.jobs, attempts: value.attempts };
}

export const brokerPrivateRegistry = z.strictObject({ ...brokerRegistry.shape, version: z.literal(2), revision: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  retiring: z.array(brokerOriginalGcSlot).max(brokerHistoryPolicy.gcSlots),
}).refine(value => {
  if (!brokerRegistryMembersMatch(value) || Buffer.byteLength(JSON.stringify(value)) + brokerRegistryGrowthBytes(value) > brokerHistoryPolicy.activeBytes ||
      new Set(value.retiring.map(slot => slot.target.attemptId)).size !== value.retiring.length) return false;
  return value.retiring.every(slot => {
    const attempt = brokerRetirement.safeParse(value.attempts.find(attempt => attempt.attemptId === slot.target.attemptId));
    const phase = slot.phase, plan = phase.kind === "removing" ? phase.plan : phase.certificate.plan;
    if (!attempt.success || !brokerOriginalPlanMatchesAttempt(attempt.data, plan) ||
        attempt.data.reads?.some(probe => probe.phase.kind !== "never_launched" && probe.physical?.kind !== "removed")) return false;
    if (phase.kind !== "publishing") return true;
    const body = { version: 1, identity: brokerRegistryIdentity.strip().parse(value), attempt: attempt.data,
      certificate: phase.certificate, neverLaunched: phase.neverLaunched };
    const receipt = brokerColdReceipt.safeParse({ ...body, evidenceDigest: canonicalDigest(body) });
    return receipt.success && canonicalDigest(receipt.data) === phase.archiveDigest;
  });
});
