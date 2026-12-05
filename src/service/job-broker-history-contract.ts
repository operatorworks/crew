import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerIntent, brokerRetirement, brokerTarget, brokerRegistryIdentity } from "./job-broker-contract.ts";
import { brokerOriginalRemovalCertificate } from "./job-broker-original-removal-contract.ts";
import { brokerRemovalResources, brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";
import { brokerPushReadTerminal } from "./job-broker-read-state-contract.ts";
import { pushReadPermissionTarget, pushReadTarget, pushReadbackPolicy } from "./job-push-readback-contract.ts";
import { effectRetirement } from "./job-effect-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const brokerHistoryPolicy = Object.freeze({ neverAbsenceBytes: brokerReadRemovalPolicy.planBytes,
  coldReceiptBytes: 32 * 1024 ** 2 + 512 * 1024, aliasBytes: 8 * 1024 });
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

function acknowledgedAttemptMatches(attempt: z.infer<typeof brokerRetirement>, certificate: z.infer<typeof brokerOriginalRemovalCertificate>) {
  const { plan } = certificate, { phase } = attempt;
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
      !acknowledgedAttemptMatches(attempt, certificate) || new Set(neverLaunched.map(proof => proof.target.probeId)).size !== neverLaunched.length) return false;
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
