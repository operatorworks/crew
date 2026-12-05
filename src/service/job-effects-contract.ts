import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { runtimeTarget, runtimeAttempt } from "./job-runtime-state.ts";
import { runtimeCoverage, runtimeCoverageSettledFor, runtimeCoverageHasNoJobWriters, runtimeUnrecognizedJobEndpoints } from "./job-runtime-api-contract.ts";
import { brokerIntent, brokerTarget, brokerAttempt, brokerRegistryIdentity } from "./job-broker-contract.ts";
import { brokerAcknowledgment, brokerCoverage, brokerCoverageSettledFor } from "./job-broker-api-contract.ts";
import { candidateCaptureRequest, candidateInspection, candidateTarget, authorizedCandidateCapture } from "./job-candidate-contract.ts";
import { candidateServiceIdentity, candidateServiceCoverage, candidateAttempt, candidateCaptureReplyMatches } from "./job-candidate-lifecycle.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { codingToolRequest } from "./job-tools.ts";
import { runtimeCheckoutDispatch } from "./job-runtime-checkout-contract.ts";
import { runtimeQualificationDispatch } from "./job-qualification-contract.ts";
import { workspaceOperationPreparation, prepareWorkspaceOperation } from "./job-operation-preparation.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const effectsConfiguration = z.strictObject({ installationId: z.uuid().overwrite(value => value.toLowerCase()), runtimePolicyDigest: digest,
  broker: brokerRegistryIdentity, allocator: candidateServiceIdentity }).refine(value => value.broker.installationId === value.installationId && value.allocator.installationId === value.installationId);
export const effectsCoverage = z.strictObject({ version: z.literal(1), scope: effectScope, identity: effectsConfiguration,
  runtime: runtimeCoverage, broker: brokerCoverage, allocator: candidateServiceCoverage }).refine(value => {
  const { identity, runtime, broker, allocator, scope } = value;
  return runtime.registry.installationId === identity.installationId && runtime.registry.policyDigest === identity.runtimePolicyDigest &&
    canonicalDigest(brokerRegistryIdentity.strip().parse(broker.registry)) === canonicalDigest(identity.broker) &&
    canonicalDigest(allocator.identity) === canonicalDigest(identity.allocator) &&
    allocator.registry.authority?.jobId === scope.jobId && allocator.registry.authority.generation === scope.generation;
});
export function effectsCoverageRecognized(coverage: z.infer<typeof effectsCoverage>) {
  return !coverage.runtime.orphanedContainerIds.length && !coverage.runtime.changedContainerIds.length &&
    !coverage.runtime.network.unverifiedResources.length && !runtimeUnrecognizedJobEndpoints(coverage.runtime).length &&
    !coverage.broker.orphanedScopes.length && !coverage.broker.changedScopes.length;
}
export function effectsCoverageActive(coverage: z.infer<typeof effectsCoverage>) {
  const { scope } = coverage, runtime = coverage.runtime.registry.jobs.find(job => job.jobId === scope.jobId),
    broker = coverage.broker.registry.jobs.find(job => job.jobId === scope.jobId), allocator = coverage.allocator.registry.authority;
  return effectsCoverageRecognized(coverage) && runtime?.generation === scope.generation && broker?.generation === scope.generation &&
    runtime.phase === "active" && broker.phase === "active" && allocator?.phase === "active" &&
    runtime.adoptionId === broker.adoptionId && runtime.adoptionId === allocator.adoptionId;
}
export function effectsCoverageHasNoWriters(coverage: z.infer<typeof effectsCoverage>) {
  const { jobId } = coverage.scope;
  return effectsCoverageRecognized(coverage) && runtimeCoverageHasNoJobWriters(coverage.runtime, coverage.scope) &&
    !coverage.broker.preparations.some(scope => scope.jobId === jobId) &&
    !coverage.broker.artifactReads.some(read => read.scope.jobId === jobId) &&
    !coverage.broker.inflight.some(task => task.target.jobId === jobId) &&
    !coverage.broker.scopes.some(scope => scope.populated && coverage.broker.registry.attempts.some(attempt => attempt.jobId === jobId && attempt.attemptId === scope.attemptId)) &&
    coverage.broker.registry.attempts.filter(attempt => attempt.jobId === jobId).every(attempt => attempt.phase.kind === "completed" || attempt.phase.kind === "retired" || (attempt.phase.kind === "uncertain" && attempt.phase.death)) &&
    coverage.allocator.registry.attempts.every(attempt => attempt.phase.kind === "completed" || attempt.phase.kind === "retired" || (attempt.phase.kind === "uncertain" && attempt.phase.settlement));
}
export function effectsCoverageSettled(coverage: z.infer<typeof effectsCoverage>, quiesced: boolean) {
  const runtime = coverage.runtime.registry.jobs.find(job => job.jobId === coverage.scope.jobId),
    broker = coverage.broker.registry.jobs.find(job => job.jobId === coverage.scope.jobId), allocator = coverage.allocator.registry.authority;
  return runtime?.adoptionId === broker?.adoptionId && runtime?.adoptionId === allocator?.adoptionId &&
    effectsCoverageRecognized(coverage) && runtimeCoverageSettledFor(coverage.runtime, coverage.scope, quiesced) &&
    brokerCoverageSettledFor(coverage.broker, coverage.scope, quiesced) && coverage.allocator.registry.authority?.phase === "quiesced" &&
    coverage.allocator.registry.attempts.every(attempt => attempt.phase.kind === "completed" || attempt.phase.kind === "retired" ||
      (attempt.phase.kind === "uncertain" && attempt.phase.settlement));
}
export const effectsCleanup = z.strictObject({ version: z.literal(1), kind: z.enum(["terminated", "quiesced"]), coverage: effectsCoverage,
  observedAt: z.iso.datetime(), evidenceDigest: digest }).refine(({ evidenceDigest, ...value }) =>
  canonicalDigest(value) === evidenceDigest && effectsCoverageSettled(value.coverage, value.kind === "quiesced"));
export function cleanupObservations(cleanup: z.infer<typeof effectsCleanup>) {
  const { coverage } = cleanup, { jobId, generation } = coverage.scope;
  return [
    ...coverage.runtime.registry.attempts.filter(attempt => attempt.jobId === jobId && attempt.generation <= generation).map(attempt => effectsObservation.parse({ backend: "runtime", attempt })),
    ...coverage.broker.registry.attempts.filter(attempt => attempt.jobId === jobId && attempt.generation <= generation).map(attempt => effectsObservation.parse({ backend: "broker", attempt })),
    ...coverage.allocator.registry.attempts.map(attempt => effectsObservation.parse({ backend: "allocator", attempt })),
  ];
}
const runtimeEffectTarget = z.union([
  physicalStartTarget.extend({ backend: z.literal("runtime") }),
  runtimeTarget.extend({ version: z.literal("legacy_runtime"), ownerId: physicalStartTarget.shape.ownerId, inputDigest: digest }),
]);
const runtimeEffectDispatch = physicalStartTarget.extend({ backend: z.literal("runtime"), request: codingToolRequest, prepared: workspaceOperationPreparation })
  .refine(value => value.inputDigest === canonicalDigest(value.request) && value.preparedDigest === canonicalDigest(value.prepared) &&
    value.prepared.kind === value.request.kind && value.preparedDigest === prepareWorkspaceOperation(value.request.kind).preparedDigest);
export const effectsDispatch = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("runtime"), input: z.union([runtimeEffectDispatch, runtimeCheckoutDispatch, runtimeQualificationDispatch]) }),
  z.strictObject({ backend: z.literal("broker"), input: brokerIntent }),
  z.strictObject({ backend: z.literal("allocator"), input: z.union([candidateCaptureRequest, authorizedCandidateCapture]) }),
]);
export const effectsTarget = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("runtime"), input: runtimeEffectTarget }),
  z.strictObject({ backend: z.literal("broker"), input: brokerTarget }),
  z.strictObject({ backend: z.literal("allocator"), input: candidateInspection }),
]);
export const effectsAcknowledgment = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("runtime"), input: z.union([
    physicalStartTarget.extend({ backend: z.literal("runtime"), resultDigest: digest }),
    runtimeTarget.extend({ version: z.literal("legacy_runtime"), ownerId: physicalStartTarget.shape.ownerId, inputDigest: digest, resultDigest: digest }),
  ]) }),
  z.strictObject({ backend: z.literal("broker"), input: brokerAcknowledgment }),
  z.strictObject({ backend: z.literal("allocator"), input: candidateTarget.extend({ receiptDigest: digest }) }),
]);
export const effectsObservation = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("runtime"), attempt: runtimeAttempt }),
  z.strictObject({ backend: z.literal("broker"), attempt: brokerAttempt }),
  z.strictObject({ backend: z.literal("allocator"), attempt: candidateAttempt }),
]);
export function effectsObservationMatches(request: z.infer<typeof effectsDispatch> | z.infer<typeof effectsTarget> | z.infer<typeof effectsAcknowledgment>, reply: z.infer<typeof effectsObservation>) {
  if (request.backend === "runtime" && reply.backend === "runtime") {
    if (canonicalDigest(runtimeTarget.strip().parse(request.input)) !== canonicalDigest(runtimeTarget.strip().parse(reply.attempt))) return false;
    const preparedDigest = reply.attempt.toolKind === "checkout_repository" || reply.attempt.toolKind === "qualify_candidate" ? reply.attempt.preparedDigest : prepareWorkspaceOperation(reply.attempt.toolKind).preparedDigest;
    if ((reply.attempt.toolKind === "checkout_repository" || reply.attempt.toolKind === "qualify_candidate") && (!("preparedDigest" in request.input) ||
        canonicalDigest(physicalStartTarget.strip().parse(request.input)) !== canonicalDigest(physicalStartTarget.strip().parse(reply.attempt)))) return false;
    if (reply.attempt.inputDigest !== request.input.inputDigest ||
      ("preparedDigest" in request.input && request.input.preparedDigest !== preparedDigest)) return false;
    if ("request" in request.input && (reply.attempt.inputDigest !== canonicalDigest(request.input.request) || reply.attempt.toolKind !== request.input.request.kind)) return false;
    return !("resultDigest" in request.input) || (reply.attempt.phase.kind === "retired" && reply.attempt.phase.resultDigest === request.input.resultDigest);
  }
  if (request.backend === "broker" && reply.backend === "broker") {
    if (canonicalDigest(brokerTarget.strip().parse(request.input)) !== canonicalDigest(brokerTarget.strip().parse(reply.attempt))) return false;
    if ("prepared" in request.input && canonicalDigest(brokerIntent.strip().parse(reply.attempt)) !== canonicalDigest(request.input)) return false;
    return !("resultDigest" in request.input) || (reply.attempt.phase.kind === "retired" && reply.attempt.phase.resultDigest === request.input.resultDigest);
  }
  if (request.backend === "allocator" && reply.backend === "allocator") {
    if ("version" in request.input) {
      return candidateCaptureReplyMatches(request.input,reply.attempt);
    }
    if (canonicalDigest(candidateTarget.strip().parse(request.input)) !== canonicalDigest(candidateTarget.strip().parse(reply.attempt))) return false;
    if ("tracked" in request.input && reply.attempt.requestDigest !== canonicalDigest(request.input)) return false;
    if ("requestDigest" in request.input && reply.attempt.requestDigest !== request.input.requestDigest) return false;
    return !("receiptDigest" in request.input) || (reply.attempt.phase.kind === "retired" && reply.attempt.phase.receiptDigest === request.input.receiptDigest);
  }
  return false;
}
