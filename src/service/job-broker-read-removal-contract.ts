import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerDeath, brokerHandle } from "./job-broker-process-contract.ts";
import { brokerResourcePolicy } from "./job-broker-launch-contract.ts";
import { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { pushReadTarget, pushReadbackPolicy } from "./job-publication-readback-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/), inode = z.string().regex(/^[1-9][0-9]{0,19}$/);
const device = z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/);
export const brokerReadRemovalPolicy = Object.freeze({ planBytes: pushReadbackPolicy.receiptBytes,
  physicalBytes: pushReadbackPolicy.receiptBytes + 1024, maximumDepth: 64, maximumEntries: 65536, directoryBufferEntries: 32 });
export const brokerRemovalDirectory = z.strictObject({ device, inode });
const privateDirectories = z.strictObject({ home: brokerRemovalDirectory, tmp: brokerRemovalDirectory, output: brokerRemovalDirectory });
const boundedDeath = brokerDeath.safeExtend({ observedProcesses: z.array(brokerDeath.shape.observedProcesses.element).max(brokerResourcePolicy.pids) });
export const brokerRemovalResources = z.strictObject({
  lease: brokerWorkspaceLease.safeExtend({ root: brokerWorkspaceLease.shape.root.refine(value => Buffer.byteLength(value) <= 4096) }),
  handle: brokerHandle, death: boundedDeath,
  pins: z.strictObject({ root: brokerRemovalDirectory, work: brokerRemovalDirectory, parents: privateDirectories,
    children: privateDirectories, cgroupRoot: brokerRemovalDirectory }),
});
export function brokerRemovalResourcesMatch({ lease, handle, death, pins }: z.infer<typeof brokerRemovalResources>) {
  return handle.workspaceLeaseDigest === canonicalDigest(lease) && handle.credentialUid === lease.credentialUid &&
    handle.views.device === lease.device && handle.views.rootInode === lease.rootInode && handle.views.projectId === lease.projectId &&
    handle.views.hardBytes === lease.bytes && handle.views.hardInodes === lease.inodes &&
    pins.root.device === lease.device && pins.root.inode === lease.rootInode && pins.work.device === lease.device && pins.work.inode === handle.views.workInode &&
    (["home", "tmp", "output"] as const).every(name => pins.parents[name].device === lease.device && pins.children[name].device === lease.device &&
      pins.children[name].inode === handle.views[`${name}Inode`]) &&
    death.attemptId === handle.attemptId && death.bootId === handle.supervisor.bootId && death.cgroupInode === handle.cgroupInode &&
    [handle.supervisor, handle.worker].every(actor => death.observedProcesses.some(observed => canonicalDigest(observed) === canonicalDigest(actor)));
}

/** All pins and whole-scope death precede the durable permission to unlink.
 * A replay may accept planned absence only from this retained physical record. */
export const brokerReadRemovalPlan = z.strictObject({ version: z.literal(1), target: pushReadTarget, terminalDigest: digest,
  authority: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("nonselected") }),
    z.strictObject({ kind: z.literal("acknowledged"), completionDigest: digest, acknowledgmentDigest: digest })]),
  lease: brokerRemovalResources.shape.lease, handle: brokerRemovalResources.shape.handle, death: brokerRemovalResources.shape.death,
  pins: brokerRemovalResources.shape.pins, evidenceDigest: digest,
}).refine(({ evidenceDigest, ...value }) => {
  const { target, handle, lease } = value;
  return evidenceDigest === canonicalDigest(value) && Buffer.byteLength(JSON.stringify({ ...value, evidenceDigest })) <= brokerReadRemovalPolicy.planBytes &&
    handle.attemptId === target.probeId && handle.views.mode === "read_only" && lease.jobId === target.original.jobId &&
    brokerRemovalResourcesMatch(value);
});

export const brokerReadRemovalCertificate = z.strictObject({ version: z.literal(1), plan: brokerReadRemovalPlan,
  absent: z.strictObject({ scope: z.literal(true), home: z.literal(true), tmp: z.literal(true), output: z.literal(true) }), evidenceDigest: digest })
  .refine(({ evidenceDigest, ...value }) => evidenceDigest === canonicalDigest(value));
export const brokerReadRemoval = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("removing"), plan: brokerReadRemovalPlan }),
  z.strictObject({ kind: z.literal("removed"), certificate: brokerReadRemovalCertificate }),
]).refine(value => Buffer.byteLength(JSON.stringify(value)) <= brokerReadRemovalPolicy.physicalBytes);

export const brokerReadRetirementResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("held"), target: pushReadTarget,
    reason: z.enum(["not_terminal", "selected_unacknowledged", "views_unproven"]) }),
  z.strictObject({ kind: z.literal("removed"), target: pushReadTarget, certificateDigest: digest }),
  z.strictObject({ kind: z.literal("never_launched"), target: pushReadTarget, proofDigest: digest }),
]);
