import { brokerPublicationGrant, brokerPublicationOwnerAdoption } from "./job-publication-grant-contract.ts";
import { brokerWorkerEvidence, brokerWorkerResult, brokerCommitFactsMatch, brokerPublicationFactsMatch, brokerMetadataFactsMatch } from "./job-broker-facts.ts";
import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema as githubBranch } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope, operationResult } from "./job-operation-contract.ts";
import { physicalStartReceipt, physicalStartTarget } from "./job-physical-start-contract.ts";
import { brokerViewReceipt } from "./job-broker-launch-contract.ts";
import { brokerHandle, brokerScope, brokerDeath, brokerExit, brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { brokerPushReadProbe, brokerPushReadScope, brokerPushReadUnproven, brokerPushReadCleanupPending } from "./job-broker-read-state-contract.ts";
import { pushReadbackPolicy, publicationReconciledRetirement, metadataReadRecipeMatchesPermission } from "./job-publication-readback-contract.ts";
import { brokerReadAdmission } from "./job-broker-read-contract.ts";
export { brokerActor, brokerScope, brokerScopeInventoryEntry, brokerHandle, brokerDeath, brokerExit, brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { gitFetchPlan, gitBranchFetchRequest, gitPushPlan } from "./job-git-network.ts";
import { gitCommitPlan, gitObjectId, encodeGitCommit } from "./job-git-objects.ts";
import { draftPullPlan, conversationCommentPlan } from "./job-github-contract.ts";
import { commitQualificationEvidence, commitParentEvidence } from "./job-commit-contract.ts";
import { candidateReceipt } from "./job-candidate-contract.ts";
import { publicationSourceSelection, publishedPublicationSourceSelection } from "./job-publication-source-contract.ts";
import { githubPublicationReadPlan, githubPublicationDraftPlan, githubPublicationReplyPlan, githubPublicationSummary } from "./job-github-publication-contract.ts";
import { publicationObservationContext, publicationObservationProducer, publicationRegistration,
  publicationObservationContextMatches, publicationObservationSourceFacts, publicationObservationSummaryFor } from "./job-publication-observation-contract.ts";
import { workflowPublicationAuthority, workflowScopeMatchesSource } from "./job-workflow-approval-contract.ts";
import { publicationBounds, publicationPreparationFits } from "./job-publication-bounds.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase()), digest = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const repository = z.strictObject({ repository: githubRepositorySchema });
const numbered = repository.extend({ number: positive });
const publicationReadRecipe = z.strictObject({ kind: z.literal("read_publication"), plan: githubPublicationReadPlan,
  observationId: uuid, publication: githubPublicationSummary });
const publicationDraftRecipe = z.strictObject({ kind: z.literal("publication_draft"), plan: githubPublicationDraftPlan });
const publicationReplyRecipe = z.strictObject({ kind: z.literal("publication_reply"), plan: githubPublicationReplyPlan });
/** Fixed worker recipes. Paths, credentials, programs, environment and arbitrary
 * API endpoints are deliberately absent from persisted operation plans. */
export const brokerRecipe = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fetch"), plan: z.union([gitFetchPlan, gitBranchFetchRequest]) }),
  z.strictObject({ kind: z.literal("commit"), plan: gitCommitPlan, candidate: candidateReceipt }),
  z.strictObject({ kind: z.literal("push"), plan: gitPushPlan }),
  z.strictObject({ kind: z.literal("export_bundle"), bundleId: uuid, tip: gitObjectId }),
  z.strictObject({ kind: z.literal("create_draft"), plan: draftPullPlan }),
  z.strictObject({ kind: z.literal("reply"), plan: conversationCommentPlan }),
  z.strictObject({ kind: z.literal("read_issue"), plan: numbered }),
  z.strictObject({ kind: z.literal("read_pull"), plan: numbered }),
  z.strictObject({ kind: z.literal("read_pulls"), plan: repository.extend({ head: githubBranch, base: githubBranch }) }),
  z.strictObject({ kind: z.literal("read_comments"), plan: numbered }),
  publicationReadRecipe, publicationDraftRecipe, publicationReplyRecipe,
]);
export function brokerRecipeViewMode(recipe: z.infer<typeof brokerRecipe>): z.infer<typeof brokerViewReceipt>["mode"] {
  switch (recipe.kind) {
    case "read_issue": case "read_pull": case "read_pulls": case "read_comments": case "read_publication": return "read_only";
    case "fetch": case "commit": case "push": case "export_bundle": case "create_draft": case "reply": case "publication_draft": case "publication_reply": return "mutation";
    default: { const exhaustive: never = recipe; return exhaustive; }
  }
}
const brokerOperationKind = z.enum(["fetch_repository", "commit_candidate", "push_commit", "export_bundle", "create_draft_pr", "reply_to_conversation", "read_github_issue", "read_github_pull", "read_github_pulls", "read_github_comments"]);
const brokerRecipeForKind = {
  fetch_repository: "fetch", commit_candidate: "commit", push_commit: "push", export_bundle: "export_bundle",
  create_draft_pr: "create_draft", reply_to_conversation: "reply", read_github_issue: "read_issue",
  read_github_pull: "read_pull", read_github_pulls: "read_pulls", read_github_comments: "read_comments",
} as const satisfies Record<z.infer<typeof brokerOperationKind>, z.infer<typeof brokerRecipe>["kind"]>;
// This is the complete SQL prepared value. The logical kind is bound by the
// SQL catalog claim; it never routes a worker or supplies launch permission.
const brokerPreparation = z.strictObject({ backend: z.literal("broker"), descriptorDigest: digest,
  bindingRevision: positive, authorizationDigest: digest, workspaceLeaseDigest: digest });
const legacyBrokerPrepared = brokerPreparation.extend({ version: z.literal(1), kind: brokerOperationKind, recipe: brokerRecipe })
  .refine(value => brokerRecipeForKind[value.kind] === value.recipe.kind, "Logical operation and broker recipe disagree");
export const qualifiedCommitPrepared = brokerPreparation.extend({ version: z.literal(2), kind: z.literal("commit_candidate"),
  recipe: brokerRecipe.options[1], commitId: uuid, expectedCommit: gitObjectId, parent: commitParentEvidence, qualification: commitQualificationEvidence }).refine(value =>
    canonicalDigest(encodeGitCommit(value.recipe.plan).id) === canonicalDigest(value.expectedCommit) &&
    value.parent.producer.ownerId === value.qualification.freeze.producer.ownerId && value.parent.producer.jobId === value.qualification.candidate.jobId &&
    canonicalDigest(value.recipe.plan.parent) === canonicalDigest(value.parent.commit) &&
    canonicalDigest(value.recipe.candidate) === canonicalDigest(value.qualification.candidate) &&
    value.bindingRevision === value.qualification.candidate.bindingRevision &&
    canonicalDigest(value.recipe.plan.tree) === canonicalDigest(value.qualification.candidate.gitTree));
export const qualifiedPushPrepared = brokerPreparation.extend({version:z.literal(3),kind:z.literal("push_commit"),recipe:brokerRecipe.options[2],
  source:publicationSourceSelection,workflow:workflowPublicationAuthority}).refine(value => {
    const {source,recipe:{plan}} = value;
    return value.bindingRevision === source.bindingRevision && value.authorizationDigest === source.authorizationDigest &&
      canonicalDigest(plan.repository) === canonicalDigest(source.repository) && plan.transport === source.transport &&
      plan.jobId === source.commit.producer.jobId && canonicalDigest(plan.target) === canonicalDigest(source.commit.facts.commit) &&
      canonicalDigest(plan.expectedOld) === canonicalDigest(source.baseline.kind === "fetch" ? null : source.baseline.tree.sourceTree.commit) &&
      workflowScopeMatchesSource(value.workflow.scope,source);
  });
export const publicationReadPrepared = brokerPreparation.extend({ version: z.literal(4), kind: z.literal("read_publication_state"),
  recipe: publicationReadRecipe, context: publicationObservationContext }).refine(value => {
    const source = publicationObservationSourceFacts(value.context.source);
    return value.bindingRevision === source.bindingRevision && value.authorizationDigest === source.authorizationDigest &&
      publicationObservationContextMatches(value.context,value.recipe.plan) &&
      canonicalDigest(value.recipe.publication) === canonicalDigest(publicationObservationSummaryFor(value.context));
  }).refine(publicationPreparationFits);
const publicationWritePreparation = brokerPreparation.extend({ version: z.literal(4), source: publishedPublicationSourceSelection,
  observation: publicationObservationProducer });
function publicationWriteSourceMatches(value: z.infer<typeof publicationWritePreparation> & {
  recipe: z.infer<typeof publicationDraftRecipe> | z.infer<typeof publicationReplyRecipe> }) {
  const { source, recipe: { plan } } = value;
  return value.bindingRevision === source.bindingRevision && value.authorizationDigest === source.authorizationDigest &&
    canonicalDigest(plan.repository) === canonicalDigest(source.repository) && plan.jobId === source.commit.producer.jobId &&
    plan.base === source.baseRef && canonicalDigest(plan.target) === canonicalDigest(source.commit.facts.commit) &&
    canonicalDigest(plan.baseCommit) === canonicalDigest(source.remoteBase.sourceTree.commit) &&
    value.observation.producer.ownerId === source.commit.producer.ownerId && value.observation.producer.jobId === plan.jobId;
}
export const publicationDraftPrepared = publicationWritePreparation.extend({ kind: z.literal("create_draft_pr"), recipe: publicationDraftRecipe })
  .refine(publicationWriteSourceMatches).refine(publicationPreparationFits);
export const publicationReplyPrepared = publicationWritePreparation.extend({ kind: z.literal("reply_to_pr"), recipe: publicationReplyRecipe,
  registration: publicationRegistration }).refine(value => {
    const { identity, producer } = value.registration, plan = value.recipe.plan;
    return publicationWriteSourceMatches(value) && identity.id === plan.pullId && identity.number === plan.number && identity.nodeId === plan.nodeId &&
      identity.repositoryId === plan.repositoryId && producer.ownerId === value.source.commit.producer.ownerId && producer.jobId === plan.jobId;
  }).refine(publicationPreparationFits);
export const publicationPrepared = z.discriminatedUnion("kind", [publicationReadPrepared,publicationDraftPrepared,publicationReplyPrepared]);
export const brokerPrepared = z.discriminatedUnion("version", [legacyBrokerPrepared, qualifiedCommitPrepared,qualifiedPushPrepared,publicationPrepared]);
export const brokerTarget = physicalStartTarget.extend({ backend: z.literal("broker") });
export const brokerIntent = brokerTarget.extend({ prepared: brokerPrepared }).refine(value => {
  const recipe = value.prepared.recipe;
  if (value.prepared.version === 4) {
    const prepared = value.prepared, source = prepared.kind === "read_publication_state" ? publicationObservationSourceFacts(prepared.context.source) : prepared.source;
    if (source.remoteBase.producer.ownerId !== value.ownerId || source.remoteBase.producer.jobId !== value.jobId ||
        source.remoteBase.producer.generation > value.generation) return false;
    if (prepared.kind !== "read_publication_state" && (prepared.source.commit.producer.ownerId !== value.ownerId ||
        prepared.source.commit.producer.generation > value.generation || prepared.source.baseline.tree.producer.generation > value.generation ||
        prepared.source.baseline.publication.producer.generation > value.generation || prepared.observation.producer.generation > value.generation ||
        (prepared.kind === "reply_to_pr" && prepared.registration.producer.generation > value.generation))) return false;
    if (prepared.kind === "read_publication_state") {
      if (prepared.recipe.observationId !== value.operationId) return false;
      if (prepared.context.registration !== null && prepared.context.registration.producer.generation > value.generation) return false;
      if (prepared.context.source.kind === "qualified") {
        const selected = prepared.context.source.selection;
        if (selected.commit.producer.generation > value.generation || selected.baseline.tree.producer.generation > value.generation ||
            (selected.baseline.kind === "push" && selected.baseline.publication.producer.generation > value.generation)) return false;
      }
    }
  }
  return (value.prepared.version !== 2 || (value.prepared.commitId === value.operationId && value.prepared.qualification.freeze.producer.ownerId === value.ownerId && value.prepared.parent.producer.generation <= value.generation &&
    value.prepared.qualification.reports.every(report => report.producer.generation <= value.generation))) &&
    (value.prepared.version !== 3 || value.prepared.source.commit.producer.ownerId === value.ownerId &&
      value.prepared.source.commit.producer.generation <= value.generation && value.prepared.source.baseline.tree.producer.generation <= value.generation &&
      value.prepared.source.remoteBase.producer.generation <= value.generation &&
      (value.prepared.source.baseline.kind !== "push" || value.prepared.source.baseline.publication.producer.generation <= value.generation)) &&
    canonicalDigest(value.prepared) === value.preparedDigest && (!("plan" in recipe) || !("jobId" in recipe.plan) ||
    (recipe.plan.jobId === value.jobId && (!("operationId" in recipe.plan) || recipe.plan.operationId === value.operationId))) && (recipe.kind !== "commit" ||
    (recipe.candidate.jobId === value.jobId && recipe.candidate.generation <= value.generation && recipe.candidate.bindingRevision === value.prepared.bindingRevision &&
      canonicalDigest(recipe.candidate.gitTree) === canonicalDigest(recipe.plan.tree)));
});
export const brokerPublicationOwnerMarker=brokerPublicationOwnerAdoption.omit({jobId:true,previousGeneration:true,adoptionId:true});
export const brokerAuthority = effectScope.extend({ adoptionId: uuid, phase: z.enum(["active", "quiescing", "quiesced"]),
  readAdmission: brokerReadAdmission.optional(),publicationOwner:brokerPublicationOwnerMarker.optional() });
export const brokerOrdinaryAdoption = z.strictObject({ jobId: uuid, previousGeneration: effectScope.shape.generation.or(z.literal(0)), adoptionId: uuid });
export const brokerAdoption=z.union([brokerOrdinaryAdoption,brokerPublicationOwnerAdoption]);
const launched = z.strictObject({ handle: brokerHandle, start: physicalStartReceipt });
const launch = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("intent") }),
  z.strictObject({ kind: z.literal("scoped"), scope: brokerScope }),
  z.strictObject({ kind: z.literal("gated"), handle: brokerHandle }),
  launched.extend({ kind: z.literal("spent") }),
]);
export const brokerCompletedPhase = launched.extend({ kind: z.literal("completed"), result: operationResult, exit: brokerExit, death: brokerDeath, outputDigest: digest, worker: brokerWorkerEvidence.optional() });
export const brokerRetiredPhase = launched.extend({ kind: z.literal("retired"), resultDigest: digest, evidenceDigest: digest, death: brokerDeath,
  reconciliation: publicationReconciledRetirement.optional() });
const closeObservation = { closeObservation: brokerExit.optional() };
export const brokerUncertainPhase=z.strictObject({kind:z.literal("uncertain"),launch,
  reason:z.enum(["service_restarted","launch_unproven","result_unproven","termination_requested"]),death:brokerDeath.nullable(),...closeObservation});
export const brokerPhase = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("intent"), ...closeObservation }),
  z.strictObject({ kind: z.literal("gated"), handle: brokerHandle, ...closeObservation }),
  launched.extend({ kind: z.literal("gate_spent"), ...closeObservation }),
  launched.extend({ kind: z.literal("running"), ...closeObservation }),
  brokerCompletedPhase,
  brokerRetiredPhase,
  brokerUncertainPhase,
]);
export const brokerAttempt = brokerIntent.safeExtend({ phase: brokerPhase, publicationGrant:brokerPublicationGrant.optional(),
  reads: z.array(brokerPushReadProbe).max(pushReadbackPolicy.maximumProbes).optional() }).refine(value => {
  if(value.publicationGrant && (canonicalDigest(value.publicationGrant.original)!==canonicalDigest(brokerTarget.strip().parse(value)) ||
    value.phase.kind!=="uncertain" || value.phase.launch.kind!=="spent" || !value.phase.death ||
    !(value.prepared.version===3 || value.prepared.version===4 && value.prepared.kind!=="read_publication_state")))return false;
  if (value.reads?.length) {
    const prepared = value.prepared;
    if (value.phase.kind === "retired" && value.reads.some(brokerPushReadUnproven)) return false;
    if (value.reads.some((probe, index) => probe.permission.ordinal !== index + 1 ||
      canonicalDigest(probe.permission.original) !== canonicalDigest(brokerTarget.strip().parse(value)) ||
      (probe.permission.version === 1 ? prepared.version !== 3 || canonicalDigest(probe.permission.plan) !== canonicalDigest(prepared.recipe.plan) :
        prepared.version !== 4 || prepared.kind === "read_publication_state" || !metadataReadRecipeMatchesPermission(probe.permission,prepared.recipe)) ||
      probe.permission.bindingRevision !== prepared.bindingRevision || probe.permission.authorizationDigest !== prepared.authorizationDigest ||
      probe.permission.workspaceLeaseDigest !== prepared.workspaceLeaseDigest ||
      probe.phase.kind === "completed" && probe.phase.receipt.version === 2 && probe.phase.receipt.observation.kind === "verified" &&
        (prepared.version !== 4 || prepared.kind === "read_publication_state" || !brokerMetadataFactsMatch({recipe:prepared.recipe,facts:probe.phase.receipt.observation.facts})))) return false;
  }
  const phase = value.phase, facts = phase.kind === "uncertain" ? phase.launch : phase;
  if (value.prepared.version === 4) {
    if ("death" in phase && phase.death && (phase.death.observedProcesses.length > publicationBounds.maximumActors ||
        Buffer.byteLength(JSON.stringify({ target: brokerTarget.strip().parse(value), death: phase.death,
          handle: "handle" in facts ? facts.handle : null, start: "start" in facts ? facts.start : null })) > publicationBounds.originalEvidenceBytes)) return false;
    if (phase.kind === "completed") {
      const { kind: _kind, result, ...evidence } = phase;
      if (Buffer.byteLength(JSON.stringify({ kind: "completed", version: 2, target: brokerTarget.strip().parse(value), result,
        evidence: { backend: "broker", ...evidence } })) > publicationBounds.completionBytes) return false;
    }
    if (phase.kind === "retired" && Buffer.byteLength(JSON.stringify(value)) + 8 * 1024 > publicationBounds.acknowledgmentBytes) return false;
  }
  for (const probe of value.reads ?? []) {
    if (!probe.physical) continue;
    const plan = probe.physical.kind === "removing" ? probe.physical.plan : probe.physical.certificate.plan;
    if (plan.authority.kind === "acknowledged" && (phase.kind !== "retired" || !phase.reconciliation ||
      plan.authority.completionDigest !== phase.reconciliation.completionDigest ||
      plan.authority.acknowledgmentDigest !== canonicalDigest(phase.reconciliation))) return false;
    if (phase.kind === "retired" && phase.reconciliation && phase.reconciliation.retired.receipt.completion.evidence.read.permission.probeId === probe.permission.probeId &&
      plan.authority.kind !== "acknowledged") return false;
  }
  if (phase.kind === "retired" && phase.reconciliation) {
    const acknowledgment = phase.reconciliation, completion = acknowledgment.retired.receipt.completion, original = completion.evidence.original;
    const selected = value.reads?.find(probe => probe.permission.probeId === completion.evidence.read.permission.probeId);
    if ((completion.version === 3 ? value.prepared.version !== 3 : value.prepared.version !== 4 || value.prepared.kind === "read_publication_state" ||
        !brokerMetadataFactsMatch({recipe:value.prepared.recipe,facts:completion.evidence.read.observation.facts})) ||
        canonicalDigest(acknowledgment.target) !== canonicalDigest(brokerTarget.strip().parse(value)) ||
        phase.resultDigest !== acknowledgment.resultDigest || phase.evidenceDigest !== acknowledgment.completionDigest ||
        canonicalDigest(phase.handle) !== canonicalDigest(original.handle) || canonicalDigest(phase.start) !== canonicalDigest(original.start) ||
        canonicalDigest(phase.death) !== canonicalDigest(original.death) || selected?.phase.kind !== "completed" ||
        canonicalDigest(selected.phase.receipt) !== canonicalDigest(completion.evidence.read)) return false;
  }
  if (phase.kind === "completed" && phase.worker) {
    const worker = phase.worker, recipe = value.prepared.recipe;
    if (value.prepared.version === 2 && (worker.facts.kind !== "commit" || worker.facts.commitId !== value.prepared.commitId || worker.facts.sourceTree?.sourceId !== value.operationId)) return false;
    if (recipe.kind === "push" && !brokerPublicationFactsMatch({facts:worker.facts,plan:recipe.plan,
      base:value.prepared.version === 3 ? {ref:`refs/heads/${value.prepared.source.baseRef}`,commit:value.prepared.source.remoteBase.sourceTree.commit} : null})) return false;
    if (recipe.kind === "commit" && (worker.facts.kind !== "commit" || !brokerCommitFactsMatch({ facts: worker.facts,
      plan: recipe.plan, candidate: recipe.candidate }))) return false;
    if ((recipe.kind === "create_draft" || recipe.kind === "reply" || recipe.kind === "read_publication" || recipe.kind === "publication_draft" || recipe.kind === "publication_reply") &&
        !brokerMetadataFactsMatch({ facts: worker.facts, recipe })) return false;
    if (worker.recipeDigest !== canonicalDigest(recipe) || canonicalDigest(phase.result) !== canonicalDigest(brokerWorkerResult(worker.facts)) ||
        !(worker.facts.kind === recipe.kind || (worker.facts.kind === "publication_refused" && value.prepared.version === 4 && worker.facts.recipe === recipe.kind) ||
        (worker.facts.kind === "push_refused" && recipe.kind === "push" && value.prepared.version === 3) || (worker.facts.kind === "read_failed" && brokerRecipeViewMode(recipe) === "read_only" && worker.facts.recipe === recipe.kind))) return false;
  }
  if ("handle" in facts && (facts.handle.attemptId !== value.attemptId || facts.handle.workspaceLeaseDigest !== value.prepared.workspaceLeaseDigest ||
    facts.handle.views.mode !== brokerRecipeViewMode(value.prepared.recipe))) return false;
  if ("start" in facts && (canonicalDigest(brokerTarget.strip().parse(facts.start)) !== canonicalDigest(brokerTarget.strip().parse(value)) || facts.start.nonce !== facts.handle.nonce)) return false;
  if ("scope" in facts && facts.scope.attemptId !== value.attemptId) return false;
  if ("death" in phase && phase.death) {
    const death = phase.death;
    if (death.attemptId !== value.attemptId) return false;
    if ("handle" in facts) {
      if (death.bootId !== facts.handle.supervisor.bootId || death.cgroupInode !== facts.handle.cgroupInode ||
        ![facts.handle.supervisor, facts.handle.worker].every(original => death.observedProcesses.some(actor => canonicalDigest(actor) === canonicalDigest(original)))) return false;
    } else if ("scope" in facts) {
      if (death.bootId !== facts.scope.bootId || death.cgroupInode !== facts.scope.cgroupInode) return false;
    } else return false;
  }
  return true;
});
export type BrokerAttempt = z.infer<typeof brokerAttempt>;
export const brokerRefusalCode = z.enum(["broker_recovery_required", "broker_conflict", "stale_generation", "broker_busy", "broker_capacity"]);
export function brokerAttemptScope(attempt: BrokerAttempt) {
  const phase = attempt.phase.kind === "uncertain" ? attempt.phase.launch : attempt.phase;
  return "handle" in phase ? phase.handle : "scope" in phase ? phase.scope : null;
}
export const brokerRetirement = brokerAttempt.safeExtend({ phase: brokerRetiredPhase });
/** An unknown publication remains unknown after resource retirement. Its
 * separate successful descendant must be independently proved before removal. */
export const brokerPublicationAncestor=brokerAttempt.safeExtend({publicationGrant:brokerPublicationGrant,
  phase:brokerUncertainPhase.safeExtend({launch:launched.extend({kind:z.literal("spent")}),death:brokerDeath}),
}).refine(value=>value.reads?.every(probe=>probe.phase.kind==="never_launched" || probe.physical?.kind==="removed")??true);
export const brokerGcTerminalAttempt=z.union([brokerRetirement,brokerPublicationAncestor]);
export const brokerWorkspaceScope = effectScope.extend({ adoptionId: uuid });
export const brokerWorkspacePreparation = brokerWorkspaceScope.extend({ version: z.literal(1), identity: brokerRegistryIdentity,
  workspaceLeaseDigest: digest, preparedAt: z.iso.datetime() });
export function brokerRegistryMembersMatch(value: Pick<z.infer<typeof brokerRegistryIdentity>, "installationId" | "instanceId"> & {
  jobs: z.infer<typeof brokerAuthority>[]; attempts: BrokerAttempt[];
}) {
  const owned = brokerOwnedPhysicalScopes(value);
  const identifiers = brokerAttemptIds(value);
  return new Set(value.jobs.map(job => job.jobId)).size === value.jobs.length &&
    new Set(value.attempts.map(attempt => attempt.operationId)).size === value.attempts.length &&
    owned.length <= 4096 && new Set(identifiers).size === identifiers.length &&
    value.attempts.every(attempt => value.jobs.some(job => job.jobId === attempt.jobId && job.generation >= attempt.generation) &&
      (!attempt.publicationGrant || attempt.publicationGrant.identity.installationId===value.installationId && attempt.publicationGrant.identity.instanceId===value.instanceId) &&
      (!attempt.reads || attempt.reads.every(probe => probe.permission.installationId === value.installationId && probe.permission.instanceId === value.instanceId)) &&
      (!("start" in attempt.phase) || (attempt.phase.start.installationId === value.installationId && attempt.phase.start.instanceId === value.instanceId)) &&
      (attempt.phase.kind !== "uncertain" || attempt.phase.launch.kind !== "spent" ||
        (attempt.phase.launch.start.installationId === value.installationId && attempt.phase.launch.start.instanceId === value.instanceId)));
}
export const brokerRegistry = brokerRegistryIdentity.extend({ version: z.literal(1),
  jobs: z.array(brokerAuthority).max(1024), attempts: z.array(brokerAttempt).max(4096) }).refine(brokerRegistryMembersMatch);

/** Every retained physical launch has one identity in inventory, including
 * readers whose original mutation is already quiesced. */
export function brokerOwnedPhysicalScopes(value: { attempts: BrokerAttempt[] }) {
  const records: Array<{ kind: "original" | "push_read"; owner: z.infer<typeof brokerTarget>; attemptId: string;
    physical: ReturnType<typeof brokerAttemptScope>; unproven: boolean; cleanupPending: boolean }> = [];
  for (const attempt of value.attempts) {
    const owner = brokerTarget.strip().parse(attempt), phase = attempt.phase;
    records.push({ kind: "original", owner, attemptId: attempt.attemptId, physical: brokerAttemptScope(attempt),
      unproven: phase.kind !== "completed" && phase.kind !== "retired" && !(phase.kind === "uncertain" && phase.death), cleanupPending: false });
    for (const probe of attempt.reads ?? []) {
      if (probe.physical?.kind === "removed" || probe.phase.kind === "never_launched" || probe.phase.kind === "uncertain" && probe.phase.launch.kind === "not_started") continue;
      records.push({ kind: "push_read", owner, attemptId: probe.permission.probeId,
        physical: brokerPushReadScope(probe), unproven: brokerPushReadUnproven(probe), cleanupPending: brokerPushReadCleanupPending(probe) });
    }
  }
  return records;
}
/** An identifier remains spent even when no native launch was authorized. */
export function brokerAttemptIds(value: { attempts: BrokerAttempt[] }) {
  return value.attempts.flatMap(attempt => [attempt.attemptId, ...(attempt.reads ?? []).map(probe => probe.permission.probeId)]);
}
