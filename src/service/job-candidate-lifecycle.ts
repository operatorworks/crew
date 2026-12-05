import { readFile } from "node:fs/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { candidateCaptureRequest, candidateInspection, candidateReceipt, candidateTarget } from "./job-candidate-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { randomBytes } from "node:crypto";
import { authorizedCandidateCapture, candidateCopyAuthority } from "./job-candidate-contract.ts";
import { physicalStartReceipt, physicalStartTarget } from "./job-physical-start-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const generation = effectScope.shape.generation;
const targetOf = (value: z.infer<typeof candidateTarget>) => ({ jobId: value.jobId, generation: value.generation,
  operationId: value.operationId, attemptId: value.attemptId, candidateId: value.candidateId });
const inspectionOf = (value: z.infer<typeof candidateInspection>) => ({ ...targetOf(value), requestDigest: value.requestDigest });
export const candidateAuthority = effectScope.extend({ adoptionId: uuid, phase: z.enum(["active", "quiescing", "quiesced"]) });
export const candidateAdoption = z.strictObject({ jobId: uuid, previousGeneration: generation.or(z.literal(0)), adoptionId: uuid });
export const candidateActor = z.strictObject({ bootId: uuid, pid: z.int().positive(), birth: z.string().regex(/^[0-9]+$/) });
export const candidateSettlement = z.strictObject({ actor: candidateActor, observedBy: candidateActor,
  settledAt: z.iso.datetime(), noActiveCopy: z.literal(true), evidenceDigest: digest })
  .refine(({ evidenceDigest, ...evidence }) => evidenceDigest === canonicalDigest(evidence) && evidence.actor.bootId === evidence.observedBy.bootId);
export const candidateRetiredPhase = z.strictObject({ kind: z.literal("retired"), receiptDigest: digest, settlement: candidateSettlement });
const candidatePhase = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("intent") }),
  z.strictObject({ kind: z.literal("completed"), receipt: candidateReceipt, settlement: candidateSettlement }),
  candidateRetiredPhase,
  z.strictObject({ kind: z.literal("uncertain"), reason: z.enum(["capture_interrupted", "capture_refused", "artifact_unproven"]), settlement: candidateSettlement.nullable() }),
]);
const legacyCandidateAttempt = candidateInspection.extend({ actor: candidateActor, phase: candidatePhase });
const authorizedPhase = z.discriminatedUnion("kind", [
  candidatePhase.options[0].extend({ start: physicalStartReceipt.nullable() }),
  candidatePhase.options[1].extend({ start: physicalStartReceipt }),
  candidateRetiredPhase.extend({ start: physicalStartReceipt }),
  candidatePhase.options[3].extend({ start: physicalStartReceipt.nullable() }),
]);
const authorizedCandidateAttempt = candidateInspection.extend({ version: z.literal(2), actor: candidateActor,
  authority: candidateCopyAuthority, nonce: digest, phase: authorizedPhase }).refine(value => {
  if (value.jobId !== value.authority.jobId || value.generation !== value.authority.generation ||
      value.operationId !== value.authority.operationId || value.attemptId !== value.authority.attemptId) return false;
  const start = value.phase.start;
  return !start || start.nonce === value.nonce && start.instanceId === value.authority.instanceId && canonicalDigest(physicalStartTarget.strip().parse(start)) ===
    canonicalDigest(physicalStartTarget.strip().parse(value.authority));
});
export const candidateAttempt = z.union([legacyCandidateAttempt, authorizedCandidateAttempt]);
export const candidateRetirement = z.union([legacyCandidateAttempt.extend({ phase: candidateRetiredPhase }),
  authorizedCandidateAttempt.safeExtend({ phase: authorizedPhase.options[2] })])
  .refine(value => canonicalDigest(value.actor) === canonicalDigest(value.phase.settlement.actor));
export const candidateRegistry = z.strictObject({ version: z.literal(1), authority: candidateAuthority.nullable(), attempts: z.array(candidateAttempt).max(256) })
  .refine(value => {
    const authority = value.authority;
    if (!authority) return value.attempts.length === 0;
    if (new Set(value.attempts.map(attempt => attempt.operationId)).size !== value.attempts.length ||
        new Set(value.attempts.map(attempt => attempt.attemptId)).size !== value.attempts.length ||
        new Set(value.attempts.map(attempt => attempt.candidateId)).size !== value.attempts.length) return false;
    return value.attempts.every(attempt => {
      if (attempt.jobId !== authority.jobId || attempt.generation > authority.generation) return false;
      if (attempt.phase.kind === "completed") {
        const receipt = attempt.phase.receipt;
        if (canonicalDigest(inspectionOf(receipt)) !== canonicalDigest(inspectionOf(attempt))) return false;
      }
      const phase = attempt.phase;
      return phase.kind === "intent" || !phase.settlement || canonicalDigest(phase.settlement.actor) === canonicalDigest(attempt.actor);
    });
  });
const legacyCandidateServiceIdentity = z.strictObject({ installationId: uuid, registryId: uuid, poolUuid: uuid,
  device: z.string().regex(/^[1-9][0-9]{0,19}$/), policyDigest: digest, candidatePolicyDigest: digest });
export const candidateServiceIdentity = z.union([legacyCandidateServiceIdentity,
  legacyCandidateServiceIdentity.extend({ version: z.literal(2), capture: z.literal("sql_nonce_v1") })]);
export const candidateServiceCoverage = z.strictObject({ version: z.literal(1), identity: candidateServiceIdentity, registry: candidateRegistry })
  .refine(value => value.registry.attempts.every(attempt => attempt.phase.kind !== "completed" ||
    (attempt.phase.receipt.installationId === value.identity.installationId && attempt.phase.receipt.policyDigest === value.identity.candidatePolicyDigest)));
export const candidateControllerRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("adopt"), adoption: candidateAdoption }),
  z.strictObject({ action: z.literal("seal"), scope: effectScope }),
  z.strictObject({ action: z.literal("status"), scope: effectScope }),
  z.strictObject({ action: z.literal("inspect"), target: candidateTarget }),
  z.strictObject({ action: z.literal("acknowledge"), acknowledgment: candidateTarget.extend({ receiptDigest: digest }) }),
]);
export const candidateControlRequest = candidateControllerRequest;
export const candidateExpectedPool = legacyCandidateServiceIdentity.pick({ poolUuid: true, device: true, policyDigest: true });
export const candidateControlServiceRequest = z.strictObject({ version: z.literal(1), expectedPool: candidateExpectedPool, input: candidateControlRequest });
export const candidateCaptureServiceRequest = z.discriminatedUnion("version", [
  z.strictObject({ version: z.literal(1), expectedPool: candidateExpectedPool, input: candidateCaptureRequest }),
  z.strictObject({ version: z.literal(2), expectedPool: candidateExpectedPool, input: authorizedCandidateCapture }),
]);
export const candidateProvisionRequest = z.strictObject({ version: z.literal(1), expectedPool: candidateExpectedPool });
export const candidateProxyCapture = z.discriminatedUnion("version", [
  z.strictObject({ version: z.literal(1), expectedIdentity: candidateServiceIdentity, input: candidateCaptureRequest }),
  z.strictObject({ version: z.literal(2), expectedIdentity: candidateServiceIdentity, input: authorizedCandidateCapture }),
]);
export const candidateProxyControl = z.strictObject({ version: z.literal(1), expectedIdentity: candidateServiceIdentity, input: candidateControllerRequest });
export function candidateControlReplyMatches(request: z.infer<typeof candidateControlRequest>, reply: z.infer<typeof candidateServiceCoverage>) {
  const target = request.action === "adopt" ? request.adoption :
    request.action === "acknowledge" ? request.acknowledgment : request.action === "inspect" ? request.target : request.scope;
  const authority = reply.registry.authority;
  if (!authority || authority.jobId !== target.jobId) return false;
  switch (request.action) {
    case "adopt": return authority.generation === request.adoption.previousGeneration + 1 && authority.adoptionId === request.adoption.adoptionId;
    case "seal": return authority.generation === request.scope.generation && authority.phase === "quiesced" &&
      reply.registry.attempts.every(attempt => attempt.phase.kind !== "intent" && !(attempt.phase.kind === "uncertain" && !attempt.phase.settlement));
    case "status": return authority.generation === request.scope.generation;
    case "inspect": {
      const attempt = reply.registry.attempts.find(attempt => attempt.attemptId === request.target.attemptId);
      return !!attempt && canonicalDigest(candidateTarget.strip().parse(attempt)) === canonicalDigest(request.target);
    }
    case "acknowledge": {
      const attempt = reply.registry.attempts.find(attempt => attempt.attemptId === request.acknowledgment.attemptId);
      return authority.generation >= request.acknowledgment.generation && !!attempt &&
        canonicalDigest(candidateTarget.strip().parse(attempt)) === canonicalDigest(candidateTarget.strip().parse(request.acknowledgment)) &&
        attempt.phase.kind === "retired" && attempt.phase.receiptDigest === request.acknowledgment.receiptDigest;
    }
    default: { const exhaustive: never = request; return exhaustive; }
  }
}
export function candidateCaptureReplyMatches(input: z.infer<typeof candidateCaptureRequest> | z.infer<typeof authorizedCandidateCapture>, reply: z.infer<typeof candidateAttempt>) {
  const request = "version" in input ? input.request : input;
  if ("version" in input ? !("version" in reply) || canonicalDigest(input.authority) !== canonicalDigest(reply.authority) : "version" in reply) return false;
  const expected = { ...candidateTarget.strip().parse(request), requestDigest: canonicalDigest(request) };
  if (canonicalDigest(candidateInspection.strip().parse(reply)) !== canonicalDigest(expected)) return false;
  if (reply.phase.kind !== "intent" && reply.phase.settlement && canonicalDigest(reply.phase.settlement.actor) !== canonicalDigest(reply.actor)) return false;
  return reply.phase.kind !== "completed" || canonicalDigest(candidateInspection.strip().parse(reply.phase.receipt)) === canonicalDigest(expected);
}
export type CandidateRegistry = z.infer<typeof candidateRegistry>;
export type CandidateAttempt = z.infer<typeof candidateAttempt>;
export class CandidateLifecycleRefused extends Error {
  readonly code: "stale_generation" | "candidate_conflict" | "candidate_busy" | "candidate_capacity" | "candidate_recovery_required";
  constructor(code: CandidateLifecycleRefused["code"]) { super(code); this.name = "CandidateLifecycleRefused"; this.code = code; }
}
const refuse = (code: CandidateLifecycleRefused["code"]) => { throw new CandidateLifecycleRefused(code); };
const validate = (value: unknown) => candidateRegistry.parse(value);
const unproven = (attempt: CandidateAttempt) => attempt.phase.kind === "intent" || (attempt.phase.kind === "uncertain" && !attempt.phase.settlement);

/** These transitions run only under the allocator's pool lock and serial queue.
 * The file is a physical receipt registry; SQL owns logical operation identity. */
export function adoptCandidateAuthority(state: CandidateRegistry, input: unknown) {
  const value = candidateAdoption.parse(input), previous = state.authority;
  if (previous?.generation === value.previousGeneration + 1 && previous.adoptionId === value.adoptionId) return state;
  if ((previous?.generation ?? 0) !== value.previousGeneration || (previous && previous.jobId !== value.jobId)) return refuse("stale_generation");
  if ((previous && previous.phase !== "quiesced") || state.attempts.some(unproven)) return refuse("candidate_recovery_required");
  return validate({ ...state, authority: { jobId: value.jobId, generation: value.previousGeneration + 1, adoptionId: value.adoptionId, phase: "active" } });
}
export function sealCandidateAuthority(state: CandidateRegistry, input: unknown) {
  const value = effectScope.parse(input), authority = state.authority;
  if (!authority || authority.jobId !== value.jobId || authority.generation !== value.generation) return refuse("stale_generation");
  if (state.attempts.some(unproven)) return refuse("candidate_recovery_required");
  return validate({ ...state, authority: { ...authority, phase: "quiesced" } });
}
export function reserveCandidateCapture(state: CandidateRegistry, input: unknown, actorInput: unknown) {
  return reserveCapture(state, candidateCaptureRequest.parse(input), actorInput, null);
}
export function reserveAuthorizedCandidateCapture(state: CandidateRegistry, input: unknown, actorInput: unknown) {
  const value = authorizedCandidateCapture.parse(input);
  return reserveCapture(state, value.request, actorInput, value.authority);
}
function reserveCapture(state: CandidateRegistry, request: z.infer<typeof candidateCaptureRequest>, actorInput: unknown, admission: z.infer<typeof candidateCopyAuthority> | null) {
  const actor = candidateActor.parse(actorInput), authority = state.authority;
  if (!authority || authority.jobId !== request.jobId || authority.generation !== request.generation) return refuse("stale_generation");
  const existing = state.attempts.find(attempt => attempt.operationId === request.operationId || attempt.attemptId === request.attemptId || attempt.candidateId === request.candidateId);
  const target = candidateInspection.parse({ ...targetOf(request), requestDigest: canonicalDigest(request) });
  if (existing) {
    if (canonicalDigest(inspectionOf(existing)) !== canonicalDigest(target)) return refuse("candidate_conflict");
    if (admission ? !("version" in existing) || canonicalDigest(existing.authority) !== canonicalDigest(admission) : "version" in existing) return refuse("candidate_conflict");
    return { state, attempt: existing, fresh: false };
  }
  if (authority.phase !== "active") return refuse("stale_generation");
  if (state.attempts.some(unproven)) return refuse("candidate_busy");
  if (state.attempts.length >= 256) return refuse("candidate_capacity");
  const attempt = candidateAttempt.parse(admission ? { ...target, actor, version: 2, authority: admission, nonce: randomBytes(32).toString("hex"), phase: { kind: "intent", start: null } } :
    { ...target, actor, phase: { kind: "intent" } });
  return { state: validate({ ...state, attempts: [...state.attempts,attempt] }), attempt, fresh: true };
}
export function replaceCandidateAttempt(state: CandidateRegistry, input: unknown) {
  const attempt = candidateAttempt.parse(input), previous = state.attempts.find(item => item.attemptId === attempt.attemptId);
  if (!previous || canonicalDigest({ ...previous, phase: null }) !== canonicalDigest({ ...attempt, phase: null }) ||
      (previous.phase.kind !== "intent" && !(previous.phase.kind === "uncertain" && !previous.phase.settlement))) return refuse("candidate_conflict");
  if ("version" in previous && previous.phase.start && (!("version" in attempt) ||
      canonicalDigest(previous.phase.start) !== canonicalDigest(attempt.phase.start))) return refuse("candidate_conflict");
  return validate({ ...state, attempts: state.attempts.map(item => item.attemptId === attempt.attemptId ? attempt : item) });
}
export function acknowledgeCandidate(state: CandidateRegistry, input: unknown) {
  const value = candidateTarget.extend({ receiptDigest: digest }).parse(input);
  const previous = state.attempts.find(attempt => attempt.attemptId === value.attemptId);
  if (!previous || canonicalDigest(targetOf(previous)) !== canonicalDigest(targetOf(value))) return refuse("candidate_conflict");
  if (previous.phase.kind === "retired") {
    if (previous.phase.receiptDigest !== value.receiptDigest) return refuse("candidate_conflict");
    return state;
  }
  if (previous.phase.kind !== "completed" || canonicalDigest(previous.phase.receipt) !== value.receiptDigest) return refuse("candidate_conflict");
  const settlement = previous.phase.settlement;
  return validate({ ...state, attempts: state.attempts.map(attempt => attempt.attemptId === value.attemptId ? {
    ...attempt, phase: { kind: "retired", receiptDigest: value.receiptDigest, settlement, ...("version" in attempt && attempt.phase.kind === "completed" ? { start: attempt.phase.start } : {}) },
  } : attempt) });
}
export async function observeCandidateActor(pid = process.pid) {
  const bootId = (await readFile("/proc/sys/kernel/random/boot_id","utf8")).trim();
  const fields = await readFile(`/proc/${pid}/stat`,"utf8"), end = fields.lastIndexOf(")");
  return candidateActor.parse({ bootId, pid, birth: fields.slice(end + 2).split(" ")[19] });
}
/** Same-process observation is valid only inside the sole queue, after all
 * capture callbacks and storage closes have settled. A different boot holds. */
export async function observeCandidateSettlement(input: unknown) {
  const actor = candidateActor.parse(input), observedBy = await observeCandidateActor();
  if (actor.bootId !== observedBy.bootId) return null;
  if (canonicalDigest(actor) !== canonicalDigest(observedBy)) {
    try { if (canonicalDigest(await observeCandidateActor(actor.pid)) === canonicalDigest(actor)) return null; }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  }
  const evidence = { actor, observedBy, settledAt: new Date().toISOString(), noActiveCopy: true };
  return candidateSettlement.parse({ ...evidence, evidenceDigest: canonicalDigest(evidence) });
}
