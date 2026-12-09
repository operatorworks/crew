import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerActor, brokerHandle, brokerScope, brokerDeath, brokerExit } from "./job-broker-process-contract.ts";
import { brokerResourcePolicy } from "./job-broker-launch-contract.ts";
import { physicalStartReceipt, physicalStartTarget } from "./job-physical-start-contract.ts";
import { gitObjectId } from "./job-git-objects.ts";
import { gitPushPlan, gitPushRef } from "./job-git-network.ts";
import { operationResult } from "./job-operation-contract.ts";
import { brokerWorkerResult } from "./job-broker-facts.ts";
import { githubCompactPull, githubCompactComment } from "./job-github-contract.ts";
import { githubPublicationDraftPlan, githubPublicationReplyPlan } from "./job-github-publication-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.iso.datetime().length(24);
const originalTarget = physicalStartTarget.extend({ backend: z.literal("broker") });
const same = (left: unknown, right: unknown) => canonicalDigest(left) === canonicalDigest(right);
export const pushReadbackPolicy = Object.freeze({ version: 1, maximumProbes: 4, windowSeconds: 600,
  backoffSeconds: Object.freeze([10, 30, 60]), receiptBytes: 64 * 1024, reserveBytes: 128 * 1024 });
const death = brokerDeath.safeExtend({ observedAt: timestamp, observedProcesses: z.array(brokerActor).max(brokerResourcePolicy.pids) });
function deathMatches(handle: z.infer<typeof brokerHandle>, value: z.infer<typeof death>) {
  return value.attemptId === handle.attemptId && value.bootId === handle.supervisor.bootId && value.cgroupInode === handle.cgroupInode &&
    [handle.supervisor, handle.worker].every(actor => value.observedProcesses.some(observed => same(actor, observed)));
}

/** Actual close, or an explicitly unobserved exit after manager loss. Neither
 * remote state nor a requested termination signal supplies an observed exit. */
export const pushOriginalEvidence = z.strictObject({ target: originalTarget, handle: brokerHandle, start: physicalStartReceipt.extend({ claimedAt: timestamp }),
  exit: z.union([brokerExit, z.strictObject({ kind: z.literal("unobserved") })]), death })
  .refine(value => same(physicalStartTarget.strip().parse(value.start), value.target) &&
    value.handle.attemptId === value.target.attemptId && value.handle.nonce === value.start.nonce && value.handle.views.mode === "mutation" &&
    deathMatches(value.handle, value.death));

/** SQL derives this immutable permission from the original sealed intent.
 * Root compares it with its retained intent before claiming a separate gate. */
export const pushReadPermission = z.strictObject({ version: z.literal(1), kind: z.literal("push_readback"), probeId: uuid,
  ordinal: z.int().min(1).max(pushReadbackPolicy.maximumProbes), original: originalTarget, originalEvidenceDigest: digest,
  plan: gitPushPlan, bindingRevision: integer, authorizationDigest: digest, workspaceLeaseDigest: digest,
  installationId: uuid, instanceId: uuid, readEpoch: integer, installationReadEpoch: integer,
  reservedAt: timestamp, claimBy: timestamp, windowDeadline: timestamp })
  .refine(value => value.probeId !== value.original.attemptId && value.plan.jobId === value.original.jobId &&
    value.plan.operationId === value.original.operationId && Date.parse(value.reservedAt) < Date.parse(value.claimBy) &&
    Date.parse(value.claimBy) + brokerResourcePolicy.lifetimeSeconds * 1000 <= Date.parse(value.windowDeadline));
export const pushReadTarget = z.strictObject({ original: originalTarget, probeId: uuid, permissionDigest: digest });
export const pushReadStartRequest = pushReadTarget.extend({ installationId: uuid, instanceId: uuid, nonce: digest });
export const pushReadStartReceipt = pushReadStartRequest.extend({ version: z.literal(1), claimedAt: timestamp,
  readEpoch: integer, installationReadEpoch: integer });
export const pushReadStartDecision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("claimed"), receipt: pushReadStartReceipt }),
  z.strictObject({ kind: z.literal("spent"), receipt: pushReadStartReceipt }),
]);
export function pushReadPermissionTarget(permission: z.infer<typeof publicationReadPermission>) {
  return pushReadTarget.parse({ original: permission.original, probeId: permission.probeId, permissionDigest: canonicalDigest(permission) });
}
export function pushReadStartMatchesPermission(permission: z.infer<typeof publicationReadPermission>, start: z.infer<typeof pushReadStartReceipt>) {
  return same(pushReadTarget.strip().parse(start), pushReadPermissionTarget(permission)) &&
    start.installationId === permission.installationId && start.instanceId === permission.instanceId &&
    start.readEpoch === permission.readEpoch && start.installationReadEpoch === permission.installationReadEpoch &&
    Date.parse(start.claimedAt) >= Date.parse(permission.reservedAt) && Date.parse(start.claimedAt) < Date.parse(permission.claimBy);
}
export function pushReadHandleMatchesPermission(permission: z.infer<typeof publicationReadPermission>, handle: z.infer<typeof brokerHandle>) {
  return handle.attemptId === permission.probeId && handle.views.mode === "read_only" && handle.workspaceLeaseDigest === permission.workspaceLeaseDigest;
}

const reference = z.string().min(1).max(512);
const verified = z.strictObject({ kind: z.literal("verified"), target: gitObjectId, ref: reference });
export const pushReadObservation = z.discriminatedUnion("kind", [
  verified,
  z.strictObject({ kind: z.literal("absent"), ref: reference }),
  z.strictObject({ kind: z.literal("unchanged"), observed: gitObjectId, ref: reference }),
  z.strictObject({ kind: z.literal("conflict"), observed: gitObjectId, ref: reference }),
  z.strictObject({ kind: z.literal("unavailable"), ref: reference,
    reason: z.enum(["transport_unproven", "authentication_unproven", "workspace_unavailable", "malformed_response"]) }),
]);
export function pushReadObservationMatches(plan: z.infer<typeof gitPushPlan>, observation: z.infer<typeof pushReadObservation>) {
  if (observation.ref !== gitPushRef(plan)) return false;
  switch (observation.kind) {
    case "verified": return same(observation.target, plan.target);
    case "absent": case "unavailable": return true;
    case "unchanged": return plan.expectedOld !== null && same(observation.observed, plan.expectedOld) && !same(observation.observed, plan.target);
    case "conflict": return observation.observed.format === plan.target.format && !same(observation.observed, plan.target) &&
      (plan.expectedOld === null || !same(observation.observed, plan.expectedOld));
    default: { const exhaustive: never = observation; return exhaustive; }
  }
}

const readReceipt = z.strictObject({ version: z.literal(1), permission: pushReadPermission, handle: brokerHandle, start: pushReadStartReceipt,
  exit: z.strictObject({ kind: z.literal("exit"), code: z.literal(0) }), death, outputDigest: digest, observation: pushReadObservation });
function physicalReadMatches(value: Pick<z.infer<typeof readReceipt>,"handle"|"start"|"death"> & {permission:z.infer<typeof publicationReadPermission>}) {
  const { permission, handle, start } = value;
  return pushReadStartMatchesPermission(permission, start) &&
    pushReadHandleMatchesPermission(permission, handle) && handle.nonce === start.nonce && deathMatches(handle, value.death);
}
function readReceiptMatches(value: z.infer<typeof readReceipt>) {
  return physicalReadMatches(value) &&
    pushReadObservationMatches(value.permission.plan, value.observation) && Buffer.byteLength(JSON.stringify(value)) <= pushReadbackPolicy.receiptBytes;
}
export const pushReadReceipt = readReceipt.refine(readReceiptMatches);
export const verifiedPushReadReceipt = readReceipt.extend({ observation: verified }).refine(readReceiptMatches);
const readLaunch = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("scoped"), scope: brokerScope }),
  z.strictObject({ kind: z.literal("gated"), handle: brokerHandle }),
  z.strictObject({ kind: z.literal("spent"), handle: brokerHandle, start: pushReadStartReceipt }),
]);
export const pushReadInterruptedReceipt = z.strictObject({ version: z.literal(1), permission: pushReadPermission, launch: readLaunch,
  exit: pushOriginalEvidence.shape.exit, death, reason: z.enum(["launch_unproven", "result_unproven", "cancelled", "service_restarted"]) })
  .refine(value => {
    const { permission, launch, death } = value;
    if (death.attemptId !== permission.probeId || Buffer.byteLength(JSON.stringify(value)) > pushReadbackPolicy.receiptBytes) return false;
    if (launch.kind === "scoped") return launch.scope.attemptId === permission.probeId && launch.scope.bootId === death.bootId &&
      launch.scope.cgroupInode === death.cgroupInode;
    return pushReadHandleMatchesPermission(permission, launch.handle) && deathMatches(launch.handle, death) &&
      (launch.kind === "gated" || pushReadStartMatchesPermission(permission, launch.start) && launch.start.nonce === launch.handle.nonce);
  });
export const pushReadNeverLaunchedReceipt = z.strictObject({ version: z.literal(1), permission: pushReadPermission,
  observedAt: timestamp, proofDigest: digest }).refine(({ proofDigest, ...value }) => proofDigest === canonicalDigest(value));
/** A lost or interrupted reader supplies no remote fact. Negative launch proof
 * requires a durably revoked SQL gate and Root's serialized scope inventory. */
export const pushReadTerminal = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), receipt: pushReadReceipt }),
  z.strictObject({ kind: z.literal("interrupted"), receipt: pushReadInterruptedReceipt }),
  z.strictObject({ kind: z.literal("never_launched"), receipt: pushReadNeverLaunchedReceipt }),
]);
export const pushReadJournalProbe = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reserved"), permission: pushReadPermission, start: z.null() }),
  z.strictObject({ kind: z.literal("revoked"), permission: pushReadPermission, start: z.null(), revokedAt: timestamp,
    reason: z.enum(["expired", "control", "withdrawn"]) }),
  z.strictObject({ kind: z.literal("claimed"), permission: pushReadPermission, start: pushReadStartReceipt }),
  z.strictObject({ kind: z.literal("settled"), permission: pushReadPermission, start: pushReadStartReceipt.nullable(),
    recordedAt: timestamp, terminal: pushReadTerminal }),
]).refine(value => {
  if (value.start && !pushReadStartMatchesPermission(value.permission, value.start)) return false;
  if (value.kind === "revoked" && Date.parse(value.revokedAt) < Date.parse(value.permission.reservedAt)) return false;
  if (value.kind !== "settled") return true;
  if (Date.parse(value.recordedAt) < Date.parse(value.permission.reservedAt) ||
    value.start && Date.parse(value.recordedAt) < Date.parse(value.start.claimedAt)) return false;
  if (!same(value.terminal.receipt.permission, value.permission)) return false;
  switch (value.terminal.kind) {
    case "read": return same(value.start, value.terminal.receipt.start);
    case "never_launched": return value.start === null;
    case "interrupted": {
      const { launch } = value.terminal.receipt;
      switch (launch.kind) {
        case "scoped": return value.start === null;
        case "gated": return value.start === null || value.start.nonce === launch.handle.nonce;
        case "spent": return same(value.start, launch.start);
        default: { const exhaustive: never = launch; return exhaustive; }
      }
    }
    default: { const exhaustive: never = value.terminal; return exhaustive; }
  }
});
export const pushReadCloseReason = z.enum(["exhausted", "deadline", "conflict", "paused", "stopped", "binding_changed", "installation_changed", "authority_changed"]);
export const pushReadbackJournal = z.strictObject({ version: z.literal(1), revision: integer, openedAt: timestamp, deadline: timestamp,
  original: pushOriginalEvidence, readEpoch: integer, installationReadEpoch: integer,
  probes: z.array(pushReadJournalProbe).max(pushReadbackPolicy.maximumProbes),
  closure: z.strictObject({ reason: pushReadCloseReason, closedAt: timestamp }).nullable(),
  verified: z.strictObject({ probeId: uuid, acceptedAt: timestamp }).nullable(),
}).refine(value => {
  if (Date.parse(value.deadline) !== Date.parse(value.openedAt) + pushReadbackPolicy.windowSeconds * 1000 ||
    Buffer.byteLength(JSON.stringify(value)) > 8 * pushReadbackPolicy.receiptBytes ||
    new Set(value.probes.map(probe => probe.permission.probeId)).size !== value.probes.length) return false;
  if (value.probes.some((probe, index) => probe.permission.ordinal !== index + 1 || !same(probe.permission.original, value.original.target) ||
    probe.permission.originalEvidenceDigest !== canonicalDigest(value.original) || probe.permission.readEpoch !== value.readEpoch ||
    probe.permission.installationReadEpoch !== value.installationReadEpoch || probe.permission.windowDeadline !== value.deadline ||
    Date.parse(probe.permission.reservedAt) < Date.parse(value.openedAt))) return false;
  const pending = value.probes.filter(probe => probe.kind !== "settled");
  if (pending.length > 1 || pending.some(probe => probe !== value.probes.at(-1))) return false;
  if (value.closure && Date.parse(value.closure.closedAt) < Date.parse(value.openedAt)) return false;
  if (!value.verified) return true;
  const selected = value.verified;
  const probe = value.probes.find(probe => probe.permission.probeId === selected.probeId);
  return !pending.length && probe?.kind === "settled" && probe.terminal.kind === "read" && probe.terminal.receipt.observation.kind === "verified" &&
    selected.acceptedAt === probe.recordedAt && Date.parse(selected.acceptedAt) < Date.parse(value.deadline) &&
    (value.closure === null || Date.parse(selected.acceptedAt) <= Date.parse(value.closure.closedAt));
});
/** Eligibility and admission are distinct: Stop may close a window whose
 * previously accepted exact observation remains available for owner adoption. */
export function pushReadbackProgress(value: z.infer<typeof publicationReadbackJournal>) {
  if (value.closure) return { kind: "closed", ...value.closure } satisfies { kind: "closed"; reason: z.infer<typeof pushReadCloseReason>; closedAt: string };
  if (value.verified) return { kind: "verified", ...value.verified } satisfies { kind: "verified"; probeId: string; acceptedAt: string };
  const last = value.probes.at(-1);
  if (last && last.kind !== "settled") return { kind: "probing", probeId: last.permission.probeId } satisfies { kind: "probing"; probeId: string };
  if (!last) return { kind: "waiting", nextDueAt: value.openedAt } satisfies { kind: "waiting"; nextDueAt: string };
  const delay = pushReadbackPolicy.backoffSeconds.at(value.probes.length - 1);
  if (delay === undefined) return { kind: "exhausted" } satisfies { kind: "exhausted" };
  return { kind: "waiting", nextDueAt: new Date(Date.parse(last.recordedAt) + delay * 1000).toISOString() } satisfies { kind: "waiting"; nextDueAt: string };
}
export function reconciledPushResult(read: z.infer<typeof verifiedPushReadReceipt>) {
  const { observation } = read;
  return brokerWorkerResult({ kind: "push", target: observation.target, ref: observation.ref, readback: observation });
}

/** Semantic success from a separate read, preserving the original physical
 * history. This cannot be represented as an ordinary original-exit-0 result. */
export const pushReconciledCompletion = z.strictObject({ kind: z.literal("completed"), version: z.literal(3), target: originalTarget,
  result: operationResult, evidence: z.strictObject({ backend: z.literal("broker"), kind: z.literal("push_readback"),
    original: pushOriginalEvidence, read: verifiedPushReadReceipt }) })
  .refine(value => same(value.target, value.evidence.original.target) && same(value.target, value.evidence.read.permission.original) &&
    value.evidence.read.permission.originalEvidenceDigest === canonicalDigest(value.evidence.original) &&
    value.evidence.original.handle.workspaceLeaseDigest === value.evidence.read.permission.workspaceLeaseDigest &&
    value.evidence.original.handle.credentialUid === value.evidence.read.handle.credentialUid &&
    value.evidence.original.handle.resourcePolicyDigest === value.evidence.read.handle.resourcePolicyDigest &&
    value.evidence.original.handle.supervisor.bootId === value.evidence.read.handle.supervisor.bootId &&
    value.evidence.original.start.installationId === value.evidence.read.permission.installationId &&
    value.evidence.original.start.instanceId === value.evidence.read.permission.instanceId &&
    same(value.result, reconciledPushResult(value.evidence.read)));

/** Compact full semantic ACK: preparation remains once on the original intent.
 * The exact completion is retained so repeated ACKs need no current generation. */
export const pushReconciledRetirement = z.strictObject({ version: z.literal(3), target: originalTarget,
  resultDigest: digest, completionDigest: digest, retired: z.strictObject({ backend: z.literal("broker"),
    receipt: z.strictObject({ kind: z.literal("push_readback"), completion: pushReconciledCompletion }) }) })
  .refine(value => same(value.target, value.retired.receipt.completion.target) &&
    value.resultDigest === canonicalDigest(value.retired.receipt.completion.result) &&
    value.completionDigest === canonicalDigest(value.retired.receipt.completion) &&
    Buffer.byteLength(JSON.stringify(value)) <= 4 * pushReadbackPolicy.receiptBytes);

/** A committed selection and the independently retained Root receipt must
 * agree. Neither an unselected late observation nor Root status alone wins. */
export function pushReadbackCompletion(journal: z.infer<typeof pushReadbackJournal>, retained: z.infer<typeof pushReadReceipt>) {
  const selected = journal.verified;
  if (!selected || selected.probeId !== retained.permission.probeId) return null;
  const probe = journal.probes.find(probe => probe.permission.probeId === selected.probeId);
  if (probe?.kind !== "settled" || probe.terminal.kind !== "read" || !same(probe.terminal.receipt, retained)) return null;
  const read = verifiedPushReadReceipt.parse(retained);
  return pushReconciledCompletion.parse({ kind: "completed", version: 3, target: journal.original.target,
    result: reconciledPushResult(read), evidence: { backend: "broker", kind: "push_readback", original: journal.original, read } });
}

/** New metadata records share the original journal and physical read protocol.
 * Historical push records above remain their exact version-one/three values. */
export const metadataReadbackPolicy = Object.freeze({ permissionBytes: 4096, observationBytes: 7 * 1024,
  originalBytes: 24 * 1024, probeBytes: 80 * 1024, completionBytes: 112 * 1024, acknowledgmentBytes: 120 * 1024,
  resultBytes: 16 * 1024 });
const { version: _permissionVersion, kind: _permissionKind, plan: _pushPlan, ...readAuthority } = pushReadPermission.shape;
export const metadataReadPermission = z.strictObject({ ...readAuthority, version: z.literal(2),
  kind: z.enum(["draft_readback", "reply_readback"]), planDigest: digest })
  .refine(value => value.probeId !== value.original.attemptId && Date.parse(value.reservedAt) < Date.parse(value.claimBy) &&
    Date.parse(value.claimBy) + brokerResourcePolicy.lifetimeSeconds * 1000 <= Date.parse(value.windowDeadline) &&
    Buffer.byteLength(JSON.stringify(value)) <= metadataReadbackPolicy.permissionBytes);
export const publicationReadPermission = z.discriminatedUnion("version",[pushReadPermission,metadataReadPermission]);
export const metadataReadRecipe = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("publication_draft"),plan:githubPublicationDraftPlan}),
  z.strictObject({kind:z.literal("publication_reply"),plan:githubPublicationReplyPlan}),
]);
export function metadataReadRecipeMatchesPermission(permission:z.infer<typeof metadataReadPermission>,recipe:z.infer<typeof metadataReadRecipe>) {
  return permission.kind === (recipe.kind === "publication_draft" ? "draft_readback" : "reply_readback") &&
    recipe.plan.jobId===permission.original.jobId && recipe.plan.operationId===permission.original.operationId &&
    canonicalDigest(recipe.plan)===permission.planDigest;
}
const metadataFacts = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("publication_draft"),pull:githubCompactPull}),
  z.strictObject({kind:z.literal("publication_reply"),comment:githubCompactComment}),
]).refine(value => Buffer.byteLength(JSON.stringify(value)) <= metadataReadbackPolicy.observationBytes);
const metadataVerified = z.strictObject({kind:z.literal("verified"),facts:metadataFacts});
export const metadataReadObservation = z.discriminatedUnion("kind",[
  metadataVerified,
  z.strictObject({kind:z.literal("absent")}),
  z.strictObject({kind:z.literal("conflict")}),
  z.strictObject({kind:z.literal("unavailable"),reason:z.enum(["transport_unproven","authentication_unproven","malformed_response"])}),
]).refine(value=>Buffer.byteLength(JSON.stringify(value))<=metadataReadbackPolicy.observationBytes);
export function metadataReadObservationMatches(permission:z.infer<typeof metadataReadPermission>,observation:z.infer<typeof metadataReadObservation>) {
  return observation.kind !== "verified" || observation.facts.kind === (permission.kind === "draft_readback" ? "publication_draft" : "publication_reply");
}
const metadataReceipt = z.strictObject({...readReceipt.shape,version:z.literal(2),permission:metadataReadPermission,observation:metadataReadObservation});
function metadataReceiptMatches(value:z.infer<typeof metadataReceipt>) {
  return physicalReadMatches(value) &&
    metadataReadObservationMatches(value.permission,value.observation) && Buffer.byteLength(JSON.stringify(value)) <= pushReadbackPolicy.receiptBytes;
}
export const metadataReadReceipt = metadataReceipt.refine(metadataReceiptMatches);
export const verifiedMetadataReadReceipt = metadataReceipt.extend({observation:metadataVerified}).refine(metadataReceiptMatches);
export const publicationReadReceipt = z.discriminatedUnion("version",[pushReadReceipt,metadataReadReceipt]);
export const metadataReadInterruptedReceipt = z.strictObject({...pushReadInterruptedReceipt.shape,version:z.literal(2),permission:metadataReadPermission})
  .refine(value => {
    const {permission,launch,death}=value;
    if(death.attemptId!==permission.probeId || Buffer.byteLength(JSON.stringify(value))>pushReadbackPolicy.receiptBytes)return false;
    if(launch.kind==="scoped")return launch.scope.attemptId===permission.probeId && launch.scope.bootId===death.bootId && launch.scope.cgroupInode===death.cgroupInode;
    return pushReadHandleMatchesPermission(permission,launch.handle) && deathMatches(launch.handle,death) &&
      (launch.kind==="gated" || pushReadStartMatchesPermission(permission,launch.start) && launch.start.nonce===launch.handle.nonce);
  });
export const metadataReadNeverLaunchedReceipt = z.strictObject({...pushReadNeverLaunchedReceipt.shape,version:z.literal(2),permission:metadataReadPermission})
  .refine(({proofDigest,...value})=>proofDigest===canonicalDigest(value));
export const publicationReadInterruptedReceipt = z.discriminatedUnion("version",[pushReadInterruptedReceipt,metadataReadInterruptedReceipt]);
export const publicationReadNeverLaunchedReceipt = z.discriminatedUnion("version",[pushReadNeverLaunchedReceipt,metadataReadNeverLaunchedReceipt]);
export const publicationReadTerminal = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("read"),receipt:publicationReadReceipt}),
  z.strictObject({kind:z.literal("interrupted"),receipt:publicationReadInterruptedReceipt}),
  z.strictObject({kind:z.literal("never_launched"),receipt:publicationReadNeverLaunchedReceipt}),
]);
export const publicationReadJournalProbe = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("reserved"),permission:publicationReadPermission,start:z.null()}),
  z.strictObject({kind:z.literal("revoked"),permission:publicationReadPermission,start:z.null(),revokedAt:timestamp,reason:z.enum(["expired","control","withdrawn"])}),
  z.strictObject({kind:z.literal("claimed"),permission:publicationReadPermission,start:pushReadStartReceipt}),
  z.strictObject({kind:z.literal("settled"),permission:publicationReadPermission,start:pushReadStartReceipt.nullable(),recordedAt:timestamp,terminal:publicationReadTerminal}),
]).refine(value=>{
  if(value.start && !pushReadStartMatchesPermission(value.permission,value.start))return false;
  if(value.kind==="revoked" && Date.parse(value.revokedAt)<Date.parse(value.permission.reservedAt))return false;
  if(value.kind!=="settled")return true;
  if(Date.parse(value.recordedAt)<Date.parse(value.permission.reservedAt) || value.start && Date.parse(value.recordedAt)<Date.parse(value.start.claimedAt) ||
    !same(value.terminal.receipt.permission,value.permission) || Buffer.byteLength(JSON.stringify(value))>metadataReadbackPolicy.probeBytes)return false;
  switch(value.terminal.kind) {
    case "read":return same(value.start,value.terminal.receipt.start);
    case "never_launched":return value.start===null;
    case "interrupted": {
      const {launch}=value.terminal.receipt;
      switch(launch.kind) {
        case "scoped":return value.start===null;
        case "gated":return value.start===null || value.start.nonce===launch.handle.nonce;
        case "spent":return same(value.start,launch.start);
        default:{const exhaustive:never=launch;return exhaustive;}
      }
    }
    default:{const exhaustive:never=value.terminal;return exhaustive;}
  }
});
export const metadataReadbackJournal = z.strictObject({...pushReadbackJournal.shape,version:z.literal(2),probes:z.array(publicationReadJournalProbe).max(pushReadbackPolicy.maximumProbes)})
  .refine(value=>{
    if(Buffer.byteLength(JSON.stringify(value))>8*pushReadbackPolicy.receiptBytes || Buffer.byteLength(JSON.stringify(value.original))>metadataReadbackPolicy.originalBytes ||
      Date.parse(value.deadline)!==Date.parse(value.openedAt)+pushReadbackPolicy.windowSeconds*1000 ||
      new Set(value.probes.map(probe=>probe.permission.probeId)).size!==value.probes.length)return false;
    if(value.probes.some((probe,index)=>probe.permission.version!==2 || probe.permission.ordinal!==index+1 ||
      !same(probe.permission.original,value.original.target) || probe.permission.originalEvidenceDigest!==canonicalDigest(value.original) ||
      probe.permission.readEpoch!==value.readEpoch || probe.permission.installationReadEpoch!==value.installationReadEpoch ||
      probe.permission.windowDeadline!==value.deadline || Date.parse(probe.permission.reservedAt)<Date.parse(value.openedAt)))return false;
    const pending=value.probes.filter(probe=>probe.kind!=="settled");
    if(pending.length>1 || pending.some(probe=>probe!==value.probes.at(-1)) || value.closure && Date.parse(value.closure.closedAt)<Date.parse(value.openedAt))return false;
    if(!value.verified)return true;
    const selected=value.verified,probe=value.probes.find(probe=>probe.permission.probeId===selected.probeId);
    return !pending.length && probe?.kind==="settled" && probe.terminal.kind==="read" && probe.terminal.receipt.observation.kind==="verified" &&
      selected.acceptedAt===probe.recordedAt && Date.parse(selected.acceptedAt)<Date.parse(value.deadline) &&
      (value.closure===null || Date.parse(selected.acceptedAt)<=Date.parse(value.closure.closedAt));
  });
export const publicationReadbackJournal = z.discriminatedUnion("version",[pushReadbackJournal,metadataReadbackJournal]);
export const metadataReconciledCompletion = z.strictObject({kind:z.literal("completed"),version:z.literal(4),target:originalTarget,result:operationResult,
  evidence:z.strictObject({backend:z.literal("broker"),kind:z.literal("publication_readback"),original:pushOriginalEvidence,read:verifiedMetadataReadReceipt})})
  .refine(value=>{
    const {original,read}=value.evidence;
    return same(value.target,original.target) && same(value.target,read.permission.original) &&
      read.permission.originalEvidenceDigest===canonicalDigest(original) && original.handle.workspaceLeaseDigest===read.permission.workspaceLeaseDigest &&
      original.handle.credentialUid===read.handle.credentialUid && original.handle.resourcePolicyDigest===read.handle.resourcePolicyDigest &&
      original.handle.supervisor.bootId===read.handle.supervisor.bootId && original.start.installationId===read.permission.installationId &&
      original.start.instanceId===read.permission.instanceId && same(value.result,brokerWorkerResult(read.observation.facts)) &&
      Buffer.byteLength(JSON.stringify(original))<=metadataReadbackPolicy.originalBytes &&
      Buffer.byteLength(JSON.stringify(value.result))<=metadataReadbackPolicy.resultBytes && Buffer.byteLength(JSON.stringify(value))<=metadataReadbackPolicy.completionBytes;
  });
export const metadataReconciledRetirement = z.strictObject({version:z.literal(4),target:originalTarget,resultDigest:digest,completionDigest:digest,
  retired:z.strictObject({backend:z.literal("broker"),receipt:z.strictObject({kind:z.literal("publication_readback"),completion:metadataReconciledCompletion})})})
  .refine(value=>same(value.target,value.retired.receipt.completion.target) && value.resultDigest===canonicalDigest(value.retired.receipt.completion.result) &&
    value.completionDigest===canonicalDigest(value.retired.receipt.completion) && Buffer.byteLength(JSON.stringify(value))<=metadataReadbackPolicy.acknowledgmentBytes);
export const publicationReconciledCompletion = z.discriminatedUnion("version",[pushReconciledCompletion,metadataReconciledCompletion]);
export const publicationReconciledRetirement = z.discriminatedUnion("version",[pushReconciledRetirement,metadataReconciledRetirement]);
export function publicationReadbackCompletion(journal:z.infer<typeof publicationReadbackJournal>,retained:z.infer<typeof publicationReadReceipt>) {
  if(journal.version===1)return retained.version===1 ? pushReadbackCompletion(journal,retained) : null;
  if(retained.version!==2 || journal.verified?.probeId!==retained.permission.probeId)return null;
  const probe=journal.probes.find(probe=>probe.permission.probeId===retained.permission.probeId);
  if(probe?.kind!=="settled" || probe.terminal.kind!=="read" || !same(probe.terminal.receipt,retained))return null;
  const read=verifiedMetadataReadReceipt.parse(retained);
  return metadataReconciledCompletion.parse({kind:"completed",version:4,target:journal.original.target,result:brokerWorkerResult(read.observation.facts),
    evidence:{backend:"broker",kind:"publication_readback",original:journal.original,read}});
}
