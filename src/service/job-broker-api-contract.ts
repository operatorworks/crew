import { sourceOperationTarget } from "./job-operation-observation-contract.ts";
import { historyOperationResult, historyOperationReplyMatches } from "./job-restored-history-contract.ts";
import { brokerPublicationGrantRequest, brokerPublicationGrant } from "./job-publication-grant-contract.ts";
import { z } from "zod";
import { brokerPublicationClosedScope } from "./job-publication-renewal-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { publicationReadPermission, pushReadPermissionTarget, pushReadTarget, publicationReconciledCompletion } from "./job-publication-readback-contract.ts";
import { brokerPushReadProbe } from "./job-broker-read-state-contract.ts";
import { brokerReadRetirementResult } from "./job-broker-read-removal-contract.ts";
import { brokerInventoryPolicy } from "./job-broker-process-contract.ts";
import { brokerWatchStatus,brokerWatchCoverageEntry } from "./job-watch-api-contract.ts";
import { brokerWatchTarget } from "./job-watch-broker-contract.ts";
import { brokerAdoption, brokerAttempt, brokerIntent, brokerOwnedPhysicalScopes, brokerRegistry, brokerRegistryIdentity, brokerTarget, brokerScopeInventoryEntry,
  brokerWorkspaceScope, brokerWorkspacePreparation, brokerPublicationOwnerMarker } from "./job-broker-contract.ts";

export const maximumBrokerRequestBytes = 8 * 1024 ** 2;
export const maximumBrokerReplyBytes = 64 * 1024 ** 2;
export const brokerClientConfiguration = z.strictObject({ socket: z.string().min(2).max(4096).startsWith("/"), clientGid: z.int().min(1000).max(60000), identity: brokerRegistryIdentity });
export const brokerCoverage = z.strictObject({ registry: brokerRegistry, scopes: z.array(brokerScopeInventoryEntry).max(brokerInventoryPolicy.scopes),
  orphanedScopes: z.array(brokerScopeInventoryEntry).max(brokerInventoryPolicy.scopes), changedScopes: z.array(brokerScopeInventoryEntry).max(brokerInventoryPolicy.scopes),
  preparations: z.array(brokerWorkspaceScope).max(1024),
  artifactReads: z.array(z.strictObject({ readId: z.uuid(), scope: brokerWorkspaceScope, cleanupFailed: z.boolean() })).max(32),
  remoteReads: z.array(z.strictObject({ target: pushReadTarget, cleanupFailed: z.boolean() })).max(4).optional(),
  readRetirements: z.array(z.strictObject({ target: pushReadTarget, cleanupFailed: z.boolean() })).max(4).optional(),
  watchReads:z.array(brokerWatchCoverageEntry).max(4).optional(),
  inflight: z.array(z.strictObject({ target: brokerTarget, cleanupFailed: z.boolean() })).max(4096) }).refine(value => {
  if (new Set(value.artifactReads.map(read => read.readId)).size !== value.artifactReads.length || value.artifactReads.some(read =>
    !value.registry.jobs.some(job => job.jobId === read.scope.jobId && job.generation === read.scope.generation && job.adoptionId === read.scope.adoptionId))) return false;
  if (new Set(value.preparations.map(scope => scope.jobId)).size !== value.preparations.length || value.preparations.some(scope =>
    !value.registry.jobs.some(job => job.jobId === scope.jobId && job.generation === scope.generation && job.adoptionId === scope.adoptionId))) return false;
  if (new Set(value.scopes.map(scope => scope.attemptId)).size !== value.scopes.length || new Set(value.inflight.map(task => task.target.attemptId)).size !== value.inflight.length) return false;
  if (value.remoteReads && new Set(value.remoteReads.map(task => task.target.probeId)).size !== value.remoteReads.length) return false;
  if (value.readRetirements && new Set(value.readRetirements.map(task => task.target.probeId)).size !== value.readRetirements.length) return false;
  const owned = brokerOwnedPhysicalScopes(value.registry);
  const watches=value.watchReads??[];
  if(new Set(watches.map(read=>read.target.readId)).size!==watches.length || new Set(watches.map(read=>read.slot)).size!==watches.length ||
    new Set(watches.map(read=>read.target.watchId)).size!==watches.length || watches.some(read=>owned.some(record=>record.attemptId===read.target.readId) ||
      read.physical!==null && read.physical.attemptId!==read.target.readId))return false;
  const orphaned = value.scopes.filter(scope => !owned.some(record => record.attemptId === scope.attemptId) && !watches.some(read=>read.target.readId===scope.attemptId));
  const changed = value.scopes.filter(scope => {
    const original = owned.find(record => record.attemptId === scope.attemptId)?.physical;
    const watch=watches.find(read=>read.target.readId===scope.attemptId);
    return original && original.cgroupInode !== scope.cgroupInode || watch &&
      (watch.removed || watch.phase==="reserved" || watch.physical!==null && watch.physical.cgroupInode!==scope.cgroupInode);
  });
  return canonicalDigest(orphaned) === canonicalDigest(value.orphanedScopes) && canonicalDigest(changed) === canonicalDigest(value.changedScopes) &&
    value.inflight.every(task => {
      const attempt = value.registry.attempts.find(attempt => attempt.attemptId === task.target.attemptId);
      return !attempt || canonicalDigest(brokerTarget.strip().parse(attempt)) === canonicalDigest(task.target);
    });
});
export function brokerCoverageHasNoWriters(coverage: z.infer<typeof brokerCoverage>, scope: z.infer<typeof effectScope>) {
  if (coverage.orphanedScopes.length || coverage.changedScopes.length || coverage.inflight.some(task => task.target.jobId === scope.jobId) ||
    coverage.preparations.some(preparation => preparation.jobId === scope.jobId) || coverage.artifactReads.some(read => read.scope.jobId === scope.jobId)) return false;
  if (coverage.remoteReads?.some(read => read.target.original.jobId === scope.jobId)) return false;
  if (coverage.readRetirements?.some(read => read.target.original.jobId === scope.jobId)) return false;
  const owned = brokerOwnedPhysicalScopes(coverage.registry).filter(record => record.owner.jobId === scope.jobId);
  return owned.every(record => !record.unproven && !record.cleanupPending) &&
    coverage.scopes.every(scope => !owned.some(record => record.attemptId === scope.attemptId) || (!scope.populated && !scope.pids.length));
}
export function brokerCoverageSettledFor(coverage: z.infer<typeof brokerCoverage>, scope: z.infer<typeof effectScope>, quiesced: boolean) {
  const authority = coverage.registry.jobs.find(job => job.jobId === scope.jobId);
  return authority?.generation === scope.generation && authority.phase !== "active" && (!quiesced || authority.phase === "quiesced") &&
    brokerCoverageHasNoWriters(coverage, scope);
}
export const brokerAcknowledgment = z.union([
  brokerTarget.extend({ resultDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
  brokerTarget.extend({ completion: publicationReconciledCompletion }).refine(value => canonicalDigest(brokerTarget.strip().parse(value)) === canonicalDigest(value.completion.target)),
]);
const request = z.strictObject({ version: z.literal(1), expectedIdentity: brokerRegistryIdentity });
export const brokerApiRequest = z.discriminatedUnion("action", [
  request.extend({ action: z.literal("history_operation"), input: sourceOperationTarget }),
  request.extend({ action: z.literal("inventory"), input: z.strictObject({}) }),
  request.extend({ action: z.literal("adopt"), input: brokerAdoption }),
  request.extend({ action: z.literal("prepare_workspace"), input: brokerWorkspaceScope }),
  request.extend({ action: z.literal("dispatch"), input: brokerIntent }),
  request.extend({ action: z.literal("status"), input: brokerTarget }),
  request.extend({ action: z.literal("read_dispatch"), input: publicationReadPermission }),
  request.extend({ action: z.literal("read_status"), input: pushReadTarget }),
  request.extend({ action: z.literal("read_retire"), input: pushReadTarget }),
  ...(["watch_dispatch","watch_status","watch_retire","watch_cancel"] as const).map(action=>request.extend({action:z.literal(action),input:brokerWatchTarget})),
  request.extend({ action: z.literal("inspect_publication_scope"), input: brokerTarget }),
  request.extend({ action: z.literal("authorize_publication"), input: brokerPublicationGrantRequest }),
  request.extend({ action: z.literal("acknowledge"), input: brokerAcknowledgment }),
  request.extend({ action: z.literal("terminate"), input: effectScope }),
  request.extend({ action: z.literal("quiesce"), input: effectScope }),
]);
const reply = z.strictObject({ version: z.literal(1), identity: brokerRegistryIdentity });
export const brokerApiReplies = {
  history_operation: reply.extend({ action: z.literal("history_operation"), target: sourceOperationTarget, result: historyOperationResult }),
  watch_dispatch:reply.extend({action:z.literal("watch_dispatch"),result:brokerWatchStatus}),
  watch_status:reply.extend({action:z.literal("watch_status"),result:brokerWatchStatus}),
  watch_retire:reply.extend({action:z.literal("watch_retire"),result:brokerWatchStatus}),
  watch_cancel:reply.extend({action:z.literal("watch_cancel"),result:brokerWatchStatus}),
  inspect_publication_scope: reply.extend({ action: z.literal("inspect_publication_scope"), scope: brokerPublicationClosedScope }),
  authorize_publication: reply.extend({ action: z.literal("authorize_publication"), grant:brokerPublicationGrant }),
  inventory: reply.extend({ action: z.literal("inventory"), coverage: brokerCoverage }),
  adopt: reply.extend({ action: z.literal("adopt"), generation: z.int().positive(), coverage: brokerCoverage }),
  prepare_workspace: reply.extend({ action: z.literal("prepare_workspace"), preparation: brokerWorkspacePreparation }),
  dispatch: reply.extend({ action: z.literal("dispatch"), attempt: brokerAttempt }),
  status: reply.extend({ action: z.literal("status"), attempt: brokerAttempt }),
  read_dispatch: reply.extend({ action: z.literal("read_dispatch"), probe: brokerPushReadProbe }),
  read_status: reply.extend({ action: z.literal("read_status"), probe: brokerPushReadProbe, settled: z.boolean() }),
  read_retire: reply.extend({ action: z.literal("read_retire"), result: brokerReadRetirementResult }),
  acknowledge: reply.extend({ action: z.literal("acknowledge"), attempt: brokerAttempt }),
  terminate: reply.extend({ action: z.literal("terminate"), scope: effectScope, coverage: brokerCoverage }),
  quiesce: reply.extend({ action: z.literal("quiesce"), scope: effectScope, coverage: brokerCoverage }),
};
export const brokerApiReply = z.discriminatedUnion("action", [brokerApiReplies.history_operation,brokerApiReplies.watch_dispatch,brokerApiReplies.watch_status,brokerApiReplies.watch_retire,brokerApiReplies.watch_cancel,brokerApiReplies.authorize_publication, brokerApiReplies.inspect_publication_scope, brokerApiReplies.inventory, brokerApiReplies.adopt, brokerApiReplies.prepare_workspace, brokerApiReplies.dispatch,
  brokerApiReplies.status, brokerApiReplies.read_dispatch, brokerApiReplies.read_status, brokerApiReplies.read_retire, brokerApiReplies.acknowledge, brokerApiReplies.terminate, brokerApiReplies.quiesce]);

export function brokerReplyMatches(request: z.infer<typeof brokerApiRequest>, reply: z.infer<typeof brokerApiReply>) {
  if (request.action !== reply.action || canonicalDigest(request.expectedIdentity) !== canonicalDigest(reply.identity)) return false;
  if (reply.action === "history_operation") return (request.action === "history_operation" &&
    canonicalDigest(reply.target) === canonicalDigest(request.input) && historyOperationReplyMatches(request.input, reply.result) &&
    (reply.result.kind === "current" || reply.result.source.sourceBroker.installationId === reply.identity.installationId &&
      reply.result.source.sourceBroker.instanceId !== reply.identity.instanceId));
  if("result" in reply && "readId" in request.input)return canonicalDigest(reply.result.target)===canonicalDigest(request.input);
  if(request.action==="authorize_publication" && reply.action==="authorize_publication")return canonicalDigest(brokerPublicationGrantRequest.strip().parse(reply.grant))===canonicalDigest(request.input) &&
    canonicalDigest(reply.grant.identity)===canonicalDigest(reply.identity);
  if (request.action === "inspect_publication_scope" && reply.action === "inspect_publication_scope") return canonicalDigest(reply.scope.original) === canonicalDigest(request.input) && canonicalDigest(reply.scope.identity) === canonicalDigest(reply.identity);
  if ("probe" in reply && (reply.probe.permission.installationId !== reply.identity.installationId || reply.probe.permission.instanceId !== reply.identity.instanceId)) return false;
  if (request.action === "read_dispatch" && reply.action === "read_dispatch") return canonicalDigest(reply.probe.permission) === canonicalDigest(request.input);
  if (request.action === "read_status" && reply.action === "read_status") return canonicalDigest(pushReadPermissionTarget(reply.probe.permission)) === canonicalDigest(request.input);
  if (request.action === "read_retire" && reply.action === "read_retire") return canonicalDigest(reply.result.target) === canonicalDigest(request.input);
  if (request.action === "prepare_workspace" && reply.action === "prepare_workspace") return canonicalDigest(brokerWorkspaceScope.strip().parse(reply.preparation)) === canonicalDigest(request.input) &&
    canonicalDigest(reply.preparation.identity) === canonicalDigest(reply.identity);
  if ("coverage" in reply && canonicalDigest(brokerRegistryIdentity.strip().parse(reply.coverage.registry)) !== canonicalDigest(reply.identity)) return false;
  if ("attempt" in reply && "operationId" in request.input && canonicalDigest(brokerTarget.strip().parse(reply.attempt)) !== canonicalDigest(brokerTarget.strip().parse(request.input))) return false;
  if (request.action === "dispatch" && reply.action === "dispatch") return canonicalDigest(brokerIntent.strip().parse(reply.attempt)) === canonicalDigest(request.input);
  if (request.action === "acknowledge" && reply.action === "acknowledge") {
    const phase = reply.attempt.phase;
    if (phase.kind !== "retired") return false;
    return "completion" in request.input ? !!phase.reconciliation &&
      canonicalDigest(phase.reconciliation.retired.receipt.completion) === canonicalDigest(request.input.completion) :
      !phase.reconciliation && phase.resultDigest === request.input.resultDigest;
  }
  if (request.action === "adopt" && reply.action === "adopt") {
    const authority = reply.coverage.registry.jobs.find(job => job.jobId === request.input.jobId);
    return reply.generation === request.input.previousGeneration + 1 && authority?.generation === reply.generation && authority.adoptionId === request.input.adoptionId && authority.phase === "active" &&
      ("version" in request.input ? !!authority.publicationOwner && canonicalDigest(authority.publicationOwner)===canonicalDigest(brokerPublicationOwnerMarker.strip().parse(request.input)) : authority.publicationOwner===undefined) &&
      !reply.coverage.orphanedScopes.length && !reply.coverage.changedScopes.length;
  }
  if ((request.action === "terminate" && reply.action === "terminate") || (request.action === "quiesce" && reply.action === "quiesce"))
    return canonicalDigest(request.input) === canonicalDigest(reply.scope) && brokerCoverageSettledFor(reply.coverage, request.input, request.action === "quiesce");
  return true;
}
