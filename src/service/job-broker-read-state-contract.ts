import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerDeath, brokerExit, brokerHandle } from "./job-broker-process-contract.ts";
import { pushReadbackPolicy, publicationReadPermission, publicationReadReceipt, publicationReadInterruptedReceipt,
  pushReadStartReceipt, pushReadHandleMatchesPermission, pushReadStartMatchesPermission, publicationReadNeverLaunchedReceipt } from "./job-publication-readback-contract.ts";
import { publicationReadTerminal, pushReadPermissionTarget } from "./job-publication-readback-contract.ts";
import { pushReadInterruptedReceipt, metadataReadbackPolicy } from "./job-publication-readback-contract.ts";
import { brokerReadRemoval, brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";

const closeObservation = { closeObservation: brokerExit.optional() };
const launched = z.strictObject({ handle: brokerHandle, start: pushReadStartReceipt });
const launch = z.union([pushReadInterruptedReceipt.shape.launch, z.strictObject({ kind: z.literal("intent") }),
  z.strictObject({ kind: z.literal("not_started") })]);
export const brokerPushReadPhase = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("intent") }),
  z.strictObject({ kind: z.literal("launching"), ...closeObservation }),
  z.strictObject({ kind: z.literal("gated"), handle: brokerHandle, ...closeObservation }),
  launched.extend({ kind: z.literal("gate_spent"), ...closeObservation }),
  launched.extend({ kind: z.literal("running"), ...closeObservation }),
  z.strictObject({ kind: z.literal("completed"), receipt: publicationReadReceipt }),
  z.strictObject({ kind: z.literal("never_launched"), receipt: publicationReadNeverLaunchedReceipt }),
  z.strictObject({ kind: z.literal("uncertain"), launch, death: brokerDeath.nullable(),
    reason: pushReadInterruptedReceipt.shape.reason, ...closeObservation }),
]);
export const brokerPushReadProbe = z.strictObject({ permission: publicationReadPermission, phase: brokerPushReadPhase, physical: brokerReadRemoval.optional() }).refine(value => {
  const { permission, phase } = value;
  if (Buffer.byteLength(JSON.stringify(value)) > pushReadbackPolicy.reserveBytes + (value.physical ? brokerReadRemovalPolicy.physicalBytes : 0)) return false;
  if (permission.version === 2) {
    const {physical: _physical,...retained}=value;
    if(Buffer.byteLength(JSON.stringify(retained))>metadataReadbackPolicy.probeBytes)return false;
  }
  if (value.physical) {
    const plan = value.physical.kind === "removing" ? value.physical.plan : value.physical.certificate.plan;
    const terminal = brokerPushReadTerminal(value);
    if (!terminal || terminal.kind === "never_launched" || canonicalDigest(terminal) !== plan.terminalDigest ||
      canonicalDigest(plan.target) !== canonicalDigest(pushReadPermissionTarget(permission)) ||
      plan.handle.workspaceLeaseDigest !== permission.workspaceLeaseDigest) return false;
    const handle = terminal.kind === "read" ? terminal.receipt.handle :
      "handle" in terminal.receipt.launch ? terminal.receipt.launch.handle : null;
    if (!handle || canonicalDigest(handle) !== canonicalDigest(plan.handle)) return false;
    if (plan.authority.kind === "acknowledged" && (terminal.kind !== "read" || terminal.receipt.observation.kind !== "verified")) return false;
  }
  if (phase.kind === "completed" || phase.kind === "never_launched") return canonicalDigest(permission) === canonicalDigest(phase.receipt.permission);
  const physical = phase.kind === "uncertain" ? phase.launch : phase;
  if (phase.kind === "uncertain" && phase.launch.kind === "not_started" && (phase.death || phase.closeObservation)) return false;
  if ("handle" in physical && !pushReadHandleMatchesPermission(permission, physical.handle)) return false;
  if ("start" in physical && (!pushReadStartMatchesPermission(permission, physical.start) || physical.start.nonce !== physical.handle.nonce)) return false;
  if ("scope" in physical && physical.scope.attemptId !== permission.probeId) return false;
  if (phase.kind === "uncertain" && phase.death) return publicationReadInterruptedReceipt.safeParse({ version: permission.version, permission,
    launch: physical, death: phase.death, exit: phase.closeObservation ?? { kind: "unobserved" }, reason: phase.reason }).success;
  return true;
});
export type BrokerPushReadProbe = z.infer<typeof brokerPushReadProbe>;

/** One terminal projection for the logical journal and physical retirement.
 * Missing actual exit remains unobserved; cleanup cannot manufacture success. */
export function brokerPushReadTerminal(probe: { permission: z.infer<typeof publicationReadPermission>; phase: z.infer<typeof brokerPushReadPhase> }): z.infer<typeof publicationReadTerminal> | null {
  const { permission, phase } = probe;
  if (phase.kind === "completed") return { kind: "read", receipt: phase.receipt };
  if (phase.kind === "never_launched") return { kind: "never_launched", receipt: phase.receipt };
  if (phase.kind !== "uncertain" || !phase.death || phase.launch.kind === "intent" || phase.launch.kind === "not_started") return null;
  const terminal = publicationReadTerminal.safeParse({ kind: "interrupted", receipt: { version: permission.version, permission,
    launch: phase.launch, death: phase.death, exit: phase.closeObservation ?? { kind: "unobserved" }, reason: phase.reason } });
  return terminal.success ? terminal.data : null;
}

/** Status and restart retain physical history without turning it into a new
 * gate or inferring a successful reader exit from a leftover result file. */
export function brokerPushReadLost(probe: BrokerPushReadProbe, reason: z.infer<typeof publicationReadInterruptedReceipt>["reason"]): BrokerPushReadProbe {
  const { phase } = probe;
  if (phase.kind === "completed" || phase.kind === "never_launched" || phase.kind === "uncertain") return probe;
  const launch = phase.kind === "intent" ? { kind: "not_started" } : phase.kind === "launching" ? { kind: "intent" } : phase.kind === "gated" ? { kind: "gated", handle: phase.handle } :
    { kind: "spent", handle: phase.handle, start: phase.start };
  return brokerPushReadProbe.parse({ ...probe, phase: { kind: "uncertain", launch, death: null, reason,
    ...("closeObservation" in phase && phase.closeObservation ? { closeObservation: phase.closeObservation } : {}) } });
}
export function brokerPushReadScope(probe: BrokerPushReadProbe) {
  if (probe.physical?.kind === "removed") return null;
  const { phase } = probe;
  if (phase.kind === "completed") return phase.receipt.handle;
  if (phase.kind === "never_launched") return null;
  const physical = phase.kind === "uncertain" ? phase.launch : phase;
  return "handle" in physical ? physical.handle : "scope" in physical ? physical.scope : null;
}
export function brokerPushReadUnproven(probe: BrokerPushReadProbe) {
  return probe.phase.kind !== "completed" && probe.phase.kind !== "never_launched" &&
    !(probe.phase.kind === "uncertain" && (probe.phase.death || probe.phase.launch.kind === "not_started"));
}
export const brokerPushReadCleanupPending = (probe: BrokerPushReadProbe) => probe.physical?.kind === "removing";
