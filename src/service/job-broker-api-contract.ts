import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { brokerAdoption, brokerAttempt, brokerAttemptScope, brokerIntent, brokerRegistry, brokerRegistryIdentity, brokerTarget, brokerScopeInventoryEntry,
  brokerWorkspaceScope, brokerWorkspacePreparation } from "./job-broker-contract.ts";

export const maximumBrokerRequestBytes = 8 * 1024 ** 2;
export const maximumBrokerReplyBytes = 64 * 1024 ** 2;
export const brokerClientConfiguration = z.strictObject({ socket: z.string().min(2).max(4096).startsWith("/"), clientGid: z.int().min(1000).max(60000), identity: brokerRegistryIdentity });
export const brokerCoverage = z.strictObject({ registry: brokerRegistry, scopes: z.array(brokerScopeInventoryEntry).max(4096),
  orphanedScopes: z.array(brokerScopeInventoryEntry).max(4096), changedScopes: z.array(brokerScopeInventoryEntry).max(4096),
  preparations: z.array(brokerWorkspaceScope).max(1024),
  artifactReads: z.array(z.strictObject({ readId: z.uuid(), scope: brokerWorkspaceScope, cleanupFailed: z.boolean() })).max(32),
  inflight: z.array(z.strictObject({ target: brokerTarget, cleanupFailed: z.boolean() })).max(4096) }).refine(value => {
  if (new Set(value.artifactReads.map(read => read.readId)).size !== value.artifactReads.length || value.artifactReads.some(read =>
    !value.registry.jobs.some(job => job.jobId === read.scope.jobId && job.generation === read.scope.generation && job.adoptionId === read.scope.adoptionId))) return false;
  if (new Set(value.preparations.map(scope => scope.jobId)).size !== value.preparations.length || value.preparations.some(scope =>
    !value.registry.jobs.some(job => job.jobId === scope.jobId && job.generation === scope.generation && job.adoptionId === scope.adoptionId))) return false;
  if (new Set(value.scopes.map(scope => scope.attemptId)).size !== value.scopes.length || new Set(value.inflight.map(task => task.target.attemptId)).size !== value.inflight.length) return false;
  const orphaned = value.scopes.filter(scope => !value.registry.attempts.some(attempt => attempt.attemptId === scope.attemptId));
  const changed = value.scopes.filter(scope => {
    const attempt = value.registry.attempts.find(attempt => attempt.attemptId === scope.attemptId), original = attempt && brokerAttemptScope(attempt);
    return original && original.cgroupInode !== scope.cgroupInode;
  });
  return canonicalDigest(orphaned) === canonicalDigest(value.orphanedScopes) && canonicalDigest(changed) === canonicalDigest(value.changedScopes) &&
    value.inflight.every(task => {
      const attempt = value.registry.attempts.find(attempt => attempt.attemptId === task.target.attemptId);
      return !attempt || canonicalDigest(brokerTarget.strip().parse(attempt)) === canonicalDigest(task.target);
    });
});
export function brokerCoverageSettledFor(coverage: z.infer<typeof brokerCoverage>, scope: z.infer<typeof effectScope>, quiesced: boolean) {
  const authority = coverage.registry.jobs.find(job => job.jobId === scope.jobId);
  if (!authority || authority.generation !== scope.generation || authority.phase === "active" || (quiesced && authority.phase !== "quiesced") ||
    coverage.orphanedScopes.length || coverage.changedScopes.length || coverage.inflight.some(task => task.target.jobId === scope.jobId) ||
    coverage.preparations.some(preparation => preparation.jobId === scope.jobId) || coverage.artifactReads.some(read => read.scope.jobId === scope.jobId)) return false;
  const attempts = coverage.registry.attempts.filter(attempt => attempt.jobId === scope.jobId);
  return attempts.every(attempt => attempt.phase.kind === "completed" || attempt.phase.kind === "retired" || (attempt.phase.kind === "uncertain" && attempt.phase.death)) &&
    coverage.scopes.every(scope => !attempts.some(attempt => attempt.attemptId === scope.attemptId) || (!scope.populated && !scope.pids.length));
}
export const brokerAcknowledgment = brokerTarget.extend({ resultDigest: z.string().regex(/^[a-f0-9]{64}$/) });
const request = z.strictObject({ version: z.literal(1), expectedIdentity: brokerRegistryIdentity });
export const brokerApiRequest = z.discriminatedUnion("action", [
  request.extend({ action: z.literal("inventory"), input: z.strictObject({}) }),
  request.extend({ action: z.literal("adopt"), input: brokerAdoption }),
  request.extend({ action: z.literal("prepare_workspace"), input: brokerWorkspaceScope }),
  request.extend({ action: z.literal("dispatch"), input: brokerIntent }),
  request.extend({ action: z.literal("status"), input: brokerTarget }),
  request.extend({ action: z.literal("acknowledge"), input: brokerAcknowledgment }),
  request.extend({ action: z.literal("terminate"), input: effectScope }),
  request.extend({ action: z.literal("quiesce"), input: effectScope }),
]);
const reply = z.strictObject({ version: z.literal(1), identity: brokerRegistryIdentity });
export const brokerApiReplies = {
  inventory: reply.extend({ action: z.literal("inventory"), coverage: brokerCoverage }),
  adopt: reply.extend({ action: z.literal("adopt"), generation: z.int().positive(), coverage: brokerCoverage }),
  prepare_workspace: reply.extend({ action: z.literal("prepare_workspace"), preparation: brokerWorkspacePreparation }),
  dispatch: reply.extend({ action: z.literal("dispatch"), attempt: brokerAttempt }),
  status: reply.extend({ action: z.literal("status"), attempt: brokerAttempt }),
  acknowledge: reply.extend({ action: z.literal("acknowledge"), attempt: brokerAttempt }),
  terminate: reply.extend({ action: z.literal("terminate"), scope: effectScope, coverage: brokerCoverage }),
  quiesce: reply.extend({ action: z.literal("quiesce"), scope: effectScope, coverage: brokerCoverage }),
};
export const brokerApiReply = z.discriminatedUnion("action", [brokerApiReplies.inventory, brokerApiReplies.adopt, brokerApiReplies.prepare_workspace, brokerApiReplies.dispatch,
  brokerApiReplies.status, brokerApiReplies.acknowledge, brokerApiReplies.terminate, brokerApiReplies.quiesce]);

export function brokerReplyMatches(request: z.infer<typeof brokerApiRequest>, reply: z.infer<typeof brokerApiReply>) {
  if (request.action !== reply.action || canonicalDigest(request.expectedIdentity) !== canonicalDigest(reply.identity)) return false;
  if (request.action === "prepare_workspace" && reply.action === "prepare_workspace") return canonicalDigest(brokerWorkspaceScope.strip().parse(reply.preparation)) === canonicalDigest(request.input) &&
    canonicalDigest(reply.preparation.identity) === canonicalDigest(reply.identity);
  if ("coverage" in reply && canonicalDigest(brokerRegistryIdentity.strip().parse(reply.coverage.registry)) !== canonicalDigest(reply.identity)) return false;
  if ("attempt" in reply && "operationId" in request.input && canonicalDigest(brokerTarget.strip().parse(reply.attempt)) !== canonicalDigest(brokerTarget.strip().parse(request.input))) return false;
  if (request.action === "dispatch" && reply.action === "dispatch") return canonicalDigest(brokerIntent.strip().parse(reply.attempt)) === canonicalDigest(request.input);
  if (request.action === "acknowledge" && reply.action === "acknowledge") return reply.attempt.phase.kind === "retired" && reply.attempt.phase.resultDigest === request.input.resultDigest;
  if (request.action === "adopt" && reply.action === "adopt") {
    const authority = reply.coverage.registry.jobs.find(job => job.jobId === request.input.jobId);
    return reply.generation === request.input.previousGeneration + 1 && authority?.generation === reply.generation && authority.adoptionId === request.input.adoptionId && authority.phase === "active" &&
      !reply.coverage.orphanedScopes.length && !reply.coverage.changedScopes.length;
  }
  if ((request.action === "terminate" && reply.action === "terminate") || (request.action === "quiesce" && reply.action === "quiesce"))
    return canonicalDigest(request.input) === canonicalDigest(reply.scope) && brokerCoverageSettledFor(reply.coverage, request.input, request.action === "quiesce");
  return true;
}
