import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerDeath, brokerExit, brokerHandle } from "./job-broker-process-contract.ts";
import { pushReadbackPolicy, pushReadPermission, pushReadReceipt, pushReadInterruptedReceipt,
  pushReadStartReceipt, pushReadHandleMatchesPermission, pushReadStartMatchesPermission } from "./job-push-readback-contract.ts";

const closeObservation = { closeObservation: brokerExit.optional() };
const launched = z.strictObject({ handle: brokerHandle, start: pushReadStartReceipt });
const launch = z.union([pushReadInterruptedReceipt.shape.launch, z.strictObject({ kind: z.literal("intent") })]);
export const brokerPushReadPhase = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("intent"), ...closeObservation }),
  z.strictObject({ kind: z.literal("gated"), handle: brokerHandle, ...closeObservation }),
  launched.extend({ kind: z.literal("gate_spent"), ...closeObservation }),
  launched.extend({ kind: z.literal("running"), ...closeObservation }),
  z.strictObject({ kind: z.literal("completed"), receipt: pushReadReceipt }),
  z.strictObject({ kind: z.literal("uncertain"), launch, death: brokerDeath.nullable(),
    reason: pushReadInterruptedReceipt.shape.reason, ...closeObservation }),
]);
export const brokerPushReadProbe = z.strictObject({ permission: pushReadPermission, phase: brokerPushReadPhase }).refine(value => {
  const { permission, phase } = value;
  if (Buffer.byteLength(JSON.stringify(value)) > pushReadbackPolicy.reserveBytes) return false;
  if (phase.kind === "completed") return canonicalDigest(permission) === canonicalDigest(phase.receipt.permission);
  const physical = phase.kind === "uncertain" ? phase.launch : phase;
  if ("handle" in physical && !pushReadHandleMatchesPermission(permission, physical.handle)) return false;
  if ("start" in physical && (!pushReadStartMatchesPermission(permission, physical.start) || physical.start.nonce !== physical.handle.nonce)) return false;
  if ("scope" in physical && physical.scope.attemptId !== permission.probeId) return false;
  if (phase.kind === "uncertain" && phase.death) return pushReadInterruptedReceipt.safeParse({ version: 1, permission,
    launch: physical, death: phase.death, exit: phase.closeObservation ?? { kind: "unobserved" }, reason: phase.reason }).success;
  return true;
});
export type BrokerPushReadProbe = z.infer<typeof brokerPushReadProbe>;

/** Status and restart retain physical history without turning it into a new
 * gate or inferring a successful reader exit from a leftover result file. */
export function brokerPushReadLost(probe: BrokerPushReadProbe, reason: z.infer<typeof pushReadInterruptedReceipt>["reason"]): BrokerPushReadProbe {
  const { phase } = probe;
  if (phase.kind === "completed" || phase.kind === "uncertain") return probe;
  const launch = phase.kind === "intent" ? { kind: "intent" } : phase.kind === "gated" ? { kind: "gated", handle: phase.handle } :
    { kind: "spent", handle: phase.handle, start: phase.start };
  return brokerPushReadProbe.parse({ ...probe, phase: { kind: "uncertain", launch, death: null, reason,
    ...(phase.closeObservation ? { closeObservation: phase.closeObservation } : {}) } });
}
export function brokerPushReadScope(probe: BrokerPushReadProbe) {
  const { phase } = probe;
  if (phase.kind === "completed") return phase.receipt.handle;
  const physical = phase.kind === "uncertain" ? phase.launch : phase;
  return "handle" in physical ? physical.handle : "scope" in physical ? physical.scope : null;
}
export function brokerPushReadUnproven(probe: BrokerPushReadProbe) {
  return probe.phase.kind !== "completed" && !(probe.phase.kind === "uncertain" && probe.phase.death);
}
