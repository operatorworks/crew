import { z } from "zod";
import { publicationRecoveryReviewSchema, publicationRecoveryWorkflowDecisionSchema } from "./publication-recovery.ts";
import { codingToolRequest } from "./coding-tools.ts";

import { utf8Text } from "./text.ts";
export { utf8Text } from "./text.ts";
export const jobIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"JobId">();
export const commandIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"CommandId">();
export const episodeIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"EpisodeId">();
export const operationIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"OperationId">();
export const artifactIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"ArtifactId">();
export const cardIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"CardId">();
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const sequenceSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const recoveryDispositionSchema = z.enum([
  "adopt_verified_result", "retain_uncertainty_and_stop", "authorize_linked_operation", "authorize_new_publication",
]);
const recoveryResolutionFields = { kind: z.literal("resolveRecovery"), cardId: cardIdSchema, version: z.int().positive(),
  operationId: operationIdSchema, evidenceDigest: digestSchema, jobRevision: sequenceSchema };
export const recoveryResolutionSchema = z.discriminatedUnion("disposition", [
  z.strictObject({...recoveryResolutionFields,disposition:z.literal("authorize_linked_operation"),acknowledgePossibleDuplication:z.literal(true),
    scopeArtifactId:artifactIdSchema,scopeDigest:digestSchema}),
  z.strictObject({...recoveryResolutionFields,disposition:recoveryDispositionSchema.exclude(["authorize_linked_operation","authorize_new_publication"]),acknowledgePossibleDuplication:z.boolean()}),
  z.strictObject({...recoveryResolutionFields,disposition:z.literal("authorize_new_publication"),acknowledgePossibleDuplication:z.literal(true),
    scopeArtifactId:artifactIdSchema,scopeDigest:digestSchema,workflowApproval:publicationRecoveryWorkflowDecisionSchema}),
]);
export const jobMessageActionSchema = z.strictObject({ kind: z.literal("message"), text: utf8Text(65_536).min(1) });
export const jobAnswerActionSchema = z.strictObject({ kind: z.literal("answer"), cardId: cardIdSchema, version: z.int().positive(), text: utf8Text(65_536).min(1) });
export const jobActionSchema = z.discriminatedUnion("kind", [
  jobMessageActionSchema,
  z.strictObject({ kind: z.enum(["interrupt", "pause", "resume", "stop"]) }),
  z.strictObject({ kind: z.literal("decide"), cardId: cardIdSchema, version: z.int().positive(), choice: z.enum(["approve", "reject"]) }),
  jobAnswerActionSchema,
  recoveryResolutionSchema,
]);
export const jobCommandSchema = z.strictObject({ commandId: commandIdSchema, action: jobActionSchema });
export const createJobSchema = z.strictObject({ jobId: jobIdSchema, commandId: commandIdSchema,
  title: utf8Text(200).min(1), text: utf8Text(65_536).min(1) });
export const commandReceiptSchema = z.strictObject({ jobId: jobIdSchema, commandId: commandIdSchema,
  deviceId: z.uuid().overwrite(value => value.toLowerCase()).brand<"DeviceId">(), admissionSequence: sequenceSchema, payloadDigest: digestSchema,
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("admitted") }),
    z.strictObject({ kind: z.literal("applied"), eventSequence: sequenceSchema }),
    z.strictObject({ kind: z.literal("rejected"), reason: utf8Text(128) }),
    z.strictObject({ kind: z.literal("uncertain"), operationId: operationIdSchema }),
  ]) });
export const executionStateSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["idle", "waiting_capacity", "paused", "interrupted", "stopped"]) }),
  z.strictObject({ kind: z.literal("running"), operationId: operationIdSchema, generation: sequenceSchema }),
  z.strictObject({ kind: z.literal("stopping"), operationId: operationIdSchema, generation: sequenceSchema }),
  z.strictObject({ kind: z.literal("recovery_required"), operationId: operationIdSchema }),
]);
export const jobSchema = z.strictObject({ jobId: jobIdSchema, memberId: z.uuid().overwrite(value => value.toLowerCase()), title: utf8Text(200),
  revision: sequenceSchema, desired: z.enum(["running", "paused", "stopped"]), execution: executionStateSchema,
  work: z.enum(["implementing", "waiting_owner", "watching_pr", "merged", "closed_unmerged", "blocked"]),
  activeEpisode: episodeIdSchema, latestEventSequence: sequenceSchema,
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).nullable(),
  branch: utf8Text(256).nullable(), pullRequest: z.url().max(2048).nullable(),
});
const recoveryCardFields = { kind: z.literal("recovery"), cardId: cardIdSchema,
  version: z.int().positive(), jobRevision: sequenceSchema, operationId: operationIdSchema,
  attemptHandles: z.array(utf8Text(256)).max(24), evidenceDigest: digestSchema, partialEffect: utf8Text(4096) };
const unavailableScope = z.strictObject({ kind:z.literal("unavailable"), reason:z.enum([
  "cleanup_pending","unsupported_model_recovery","runtime_ineligible","evidence_limit",
]) });
export const linkedScopeOfferSchema = z.discriminatedUnion("kind",[unavailableScope,
  z.strictObject({kind:z.literal("available"),artifactId:artifactIdSchema,scopeDigest:digestSchema,
    preview:utf8Text(4096),originalBytes:sequenceSchema,truncated:z.boolean()})
    .refine(value=>value.truncated ? new TextEncoder().encode(value.preview).length<value.originalBytes : new TextEncoder().encode(value.preview).length===value.originalBytes),
  z.strictObject({kind:z.literal("publication_available"),artifactId:artifactIdSchema,scopeDigest:digestSchema,
    preview:utf8Text(4096),originalBytes:sequenceSchema,truncated:z.boolean()})
    .refine(value=>value.truncated ? new TextEncoder().encode(value.preview).length<value.originalBytes : new TextEncoder().encode(value.preview).length===value.originalBytes),
]);
const linkedOfferConstraint = {
  if:{properties:{linkedScope:{properties:{kind:{const:"available"}}}}},
  then:{properties:{dispositions:{contains:{const:"authorize_linked_operation"},items:{not:{const:"authorize_new_publication"}}}}},
  else:{
    if:{properties:{linkedScope:{properties:{kind:{const:"publication_available"}}}}},
    then:{properties:{dispositions:{contains:{const:"authorize_new_publication"},items:{not:{const:"authorize_linked_operation"}}}}},
    else:{properties:{dispositions:{items:{enum:["adopt_verified_result","retain_uncertainty_and_stop"]}}}},
  },
};
export const recoveryCardSchema = z.discriminatedUnion("terminationProven", [
  z.strictObject({...recoveryCardFields,terminationProven:z.literal(false),linkedScope:unavailableScope,
    dispositions:z.tuple([z.literal("retain_uncertainty_and_stop")]).meta({minItems:1,maxItems:1})}),
  z.strictObject({...recoveryCardFields,terminationProven:z.literal(true),linkedScope:linkedScopeOfferSchema,
    dispositions:z.array(recoveryDispositionSchema).min(1).max(3)})
    .refine(value=>(value.linkedScope.kind==="available")===value.dispositions.includes("authorize_linked_operation") &&
      (value.linkedScope.kind==="publication_available")===value.dispositions.includes("authorize_new_publication"),"Authorization requires its exact scope offer")
    .meta(linkedOfferConstraint),
]);
const ownerCardFields = { cardId: cardIdSchema, version: z.int().positive(), operationId: operationIdSchema,
  nativeCallId: utf8Text(256).min(1), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime().nullable() };
export const questionCardSchema = z.strictObject({...ownerCardFields,kind:z.literal("question"),question:utf8Text(4096).min(1)});
export const approvalCardSchema = z.strictObject({...ownerCardFields,kind:z.literal("approval"),title:utf8Text(200).min(1),
  detail:utf8Text(8192).min(1),scopeDigest:digestSchema});
export const jobCardSchema = z.discriminatedUnion("kind",[questionCardSchema,approvalCardSchema,recoveryCardSchema]);
export const jobMessageSchema = z.strictObject({messageId:utf8Text(256).min(1),role:z.enum(["owner","model","system"]),
  text:utf8Text(65_536),phase:z.enum(["partial","committed","abandoned"]),truncated:z.boolean()});
export const jobToolSchema = z.strictObject({operationId:operationIdSchema,generation:sequenceSchema,name:utf8Text(200).min(1),
  phase:z.enum(["running","stopping","recovery_required"]),text:utf8Text(32_768),originalBytes:sequenceSchema,truncated:z.boolean()});
export const jobRepairOutcomeSchema=z.enum(["completed","timed_out","token_limit","tool_limit","cancelled","recovery_required"]);
export const jobWatchRepairSchema=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("watching")}),
  z.strictObject({kind:z.literal("awaiting_read")}),
  z.strictObject({kind:z.literal("repairing"),phase:z.enum(["queued","running","stopping"]),origin:z.enum(["automatic","owner"]),deadline:z.iso.datetime()}),
  z.strictObject({kind:z.literal("retry_wait"),at:z.iso.datetime()}),
  z.strictObject({kind:z.literal("budget_wait"),at:z.iso.datetime()}),
  z.strictObject({kind:z.literal("recovery_required")}),
]);
export const jobWatchStatusSchema=z.strictObject({lifecycle:z.enum(["open","stopped","merged","closed_unmerged"]),
  lastCheckedAt:z.iso.datetime().nullable(),nextCheckAt:z.iso.datetime(),
  readFailure:z.enum(["unavailable","rate_limited","invalid_response","authorization_changed","response_too_large"]).optional(),
  repair:jobWatchRepairSchema,lastRepairOutcome:jobRepairOutcomeSchema.optional()});
export const jobSnapshotSchema = z.strictObject({job:jobSchema,cursor:sequenceSchema,observedAt:z.iso.datetime(),watch:jobWatchStatusSchema.optional(),
  messages:z.array(jobMessageSchema).max(100),activeTools:z.array(jobToolSchema).max(24),cards:z.array(jobCardSchema).max(32),
  omittedMessages:sequenceSchema,
}).refine(snapshot => new Set(snapshot.messages.map(message=>message.messageId)).size === snapshot.messages.length,
  {message:"Snapshot message IDs must be unique"})
  .refine(snapshot => snapshot.cursor === snapshot.job.latestEventSequence,{message:"Snapshot cursor must match the job watermark"})
  .refine(snapshot => new TextEncoder().encode(JSON.stringify([snapshot.messages,snapshot.activeTools,snapshot.cards])).length <= 1_048_576,
    {message:"Snapshot projection must fit one MiB of encoded JSON"}).meta({"x-maxProjectionJsonBytes":1_048_576});
export const jobEventSchema = z.strictObject({ jobId: jobIdSchema, sequence: sequenceSchema,
  provenance: z.enum(["owner", "model", "tool", "external", "system"]), at: z.iso.datetime(),
  payload: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("message"), messageId: utf8Text(256).min(1), commandId: commandIdSchema.nullable(), text: utf8Text(65_536) }),
    z.strictObject({ kind: z.literal("state"), job: jobSchema }),
    z.strictObject({ kind: z.literal("tool"), operationId: operationIdSchema,
      phase: z.enum(["open", "partial", "result", "abandoned"]), text: utf8Text(32_768), truncated: z.boolean() }),
    z.strictObject({ kind: z.literal("card"), card: jobCardSchema }),
    z.strictObject({ kind: z.literal("card_closed"), cardId: cardIdSchema,version:z.int().positive(),
      resolution:z.enum(["answered","approved","rejected","expired","stopped","recovered"]) }),
    z.strictObject({ kind: z.literal("artifact"), artifactId: artifactIdSchema }),
    z.strictObject({ kind: z.literal("message_abandoned"), messageId: utf8Text(256).min(1), text: utf8Text(65_536).min(1) }),
  ]),
}).refine(event => event.payload.kind !== "state" || event.payload.job.jobId === event.jobId,
  {message:"State snapshots must belong to their event's job"})
  .refine(event => event.payload.kind !== "message_abandoned" || event.provenance === "model",
    {message:"Abandoned replies must have model provenance"})
  .meta({if:{properties:{payload:{properties:{kind:{const:"message_abandoned"}}}}},then:{properties:{provenance:{const:"model"}}}});
const artifactFields = {artifactId:artifactIdSchema,jobId:jobIdSchema,content:utf8Text(1_048_576),
  originalBytes:sequenceSchema,truncated:z.boolean(),treeDigest:digestSchema.nullable()};
export const jobArtifactSchema = z.discriminatedUnion("kind",[
  z.strictObject({...artifactFields,kind:z.literal("diff"),files:z.array(utf8Text(1024).min(1)).max(200)}),
  z.strictObject({...artifactFields,kind:z.literal("test"),name:utf8Text(200).min(1),
    status:z.enum(["passed","failed","running","cancelled","not_run"]),exitCode:z.int().nullable(),durationMillis:sequenceSchema.nullable()}),
  z.strictObject({...artifactFields,kind:z.literal("log"),operationId:operationIdSchema}),
  z.strictObject({...artifactFields,kind:z.literal("summary")}),
  z.strictObject({...artifactFields,kind:z.literal("recovery_scope"),truncated:z.literal(false),treeDigest:digestSchema.nullable().meta({const:null}),operationId:operationIdSchema,scopeDigest:digestSchema,request:codingToolRequest})
    .refine(value=>value.treeDigest===null && value.originalBytes===new TextEncoder().encode(value.content).length),
  z.strictObject({...artifactFields,kind:z.literal("publication_recovery_scope"),truncated:z.literal(false),treeDigest:digestSchema.nullable().meta({const:null}),
    operationId:operationIdSchema,scopeDigest:digestSchema,review:publicationRecoveryReviewSchema})
    .refine(value=>value.treeDigest===null && value.originalBytes===new TextEncoder().encode(value.content).length),
]);
export const jobPageQuerySchema = z.strictObject({ limit: z.int().min(1).max(100).optional(), after: jobIdSchema.optional() });
export const historyQuerySchema = z.strictObject({ limit: z.int().min(1).max(100).optional(), after: sequenceSchema.optional() });
export const jobRoutes = {
  createJob: { method: "POST", path: "/v1/members/{memberId}/jobs", body: createJobSchema, response: commandReceiptSchema, statuses: [202], command: true, native: true },
  listJobs: { method: "GET", path: "/v1/jobs", query: jobPageQuerySchema,
    response: z.strictObject({ jobs: z.array(jobSchema).max(100), next: jobIdSchema.nullable() }), statuses: [200], command: false, native: true },
  job: { method: "GET", path: "/v1/jobs/{jobId}", response: jobSnapshotSchema, statuses: [200], command: false, native: true },
  jobCommand: { method: "POST", path: "/v1/jobs/{jobId}/commands", body: jobCommandSchema, response: commandReceiptSchema, statuses: [202], command: true, native: true },
  jobCommandStatus: { method: "GET", path: "/v1/jobs/{jobId}/commands/{commandId}", response: commandReceiptSchema, statuses: [200], command: false, native: true },
  jobHistory: { maxResponseBytes: 40 * 1024 * 1024, method: "GET", path: "/v1/jobs/{jobId}/history", query: historyQuerySchema,
    response: z.strictObject({ events: z.array(jobEventSchema).max(100), next: sequenceSchema.nullable() }), statuses: [200], command: false, native: true },
  jobArtifact: { method: "GET", path: "/v1/jobs/{jobId}/artifacts/{artifactId}", response: jobArtifactSchema, statuses: [200], command: false, native: true },
} as const;
export const jobObserverPath = "/v1/jobs/{jobId}/events";
export type Job = z.infer<typeof jobSchema>;
export type JobCommand = z.infer<typeof jobCommandSchema>;
export type CreateJob = z.infer<typeof createJobSchema>;
export type CommandReceipt = z.infer<typeof commandReceiptSchema>;
export type JobEvent = z.infer<typeof jobEventSchema>;

export type JobSnapshot = z.infer<typeof jobSnapshotSchema>;
export type JobCard = z.infer<typeof jobCardSchema>;
export type JobMessage = z.infer<typeof jobMessageSchema>;
export type JobTool = z.infer<typeof jobToolSchema>;
export type JobArtifact = z.infer<typeof jobArtifactSchema>;
