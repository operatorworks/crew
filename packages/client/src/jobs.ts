import { z } from "zod";

export const utf8Text = (bytes: number) => z.string().max(bytes).refine(text =>
  text.isWellFormed() && !text.includes("\0") && new TextEncoder().encode(text).length <= bytes,
  { message: `Expected at most ${bytes} UTF-8 bytes` }).meta({ "x-max-utf8-bytes": bytes });
export const jobIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"JobId">();
export const commandIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"CommandId">();
export const episodeIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"EpisodeId">();
export const operationIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"OperationId">();
export const artifactIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"ArtifactId">();
export const cardIdSchema = z.uuid().overwrite(value => value.toLowerCase()).brand<"CardId">();
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const sequenceSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const recoveryDispositionSchema = z.enum([
  "adopt_verified_result", "retain_uncertainty_and_stop", "authorize_linked_operation",
]);
export const jobActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("message"), text: utf8Text(65_536).min(1) }),
  z.strictObject({ kind: z.enum(["interrupt", "pause", "resume", "stop"]) }),
  z.strictObject({ kind: z.literal("decide"), cardId: cardIdSchema, version: z.int().positive(), choice: z.enum(["approve", "reject"]) }),
  z.strictObject({ kind: z.literal("answer"), cardId: cardIdSchema, version: z.int().positive(), text: utf8Text(65_536).min(1) }),
  z.strictObject({ kind: z.literal("resolveRecovery"), cardId: cardIdSchema, version: z.int().positive(),
    operationId: operationIdSchema, evidenceDigest: digestSchema, jobRevision: sequenceSchema,
    disposition: recoveryDispositionSchema, acknowledgePossibleDuplication: z.boolean() }),
]);
export const jobCommandSchema = z.strictObject({ commandId: commandIdSchema, action: jobActionSchema });
export const createJobSchema = z.strictObject({ jobId: jobIdSchema, commandId: commandIdSchema,
  title: utf8Text(200).min(1), text: utf8Text(65_536).min(1) });
export const commandReceiptSchema = z.strictObject({ jobId: jobIdSchema, commandId: commandIdSchema,
  deviceId: z.uuid(), admissionSequence: sequenceSchema, payloadDigest: digestSchema,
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
export const jobSchema = z.strictObject({ jobId: jobIdSchema, memberId: z.uuid(), title: utf8Text(200),
  revision: sequenceSchema, desired: z.enum(["running", "paused", "stopped"]), execution: executionStateSchema,
  work: z.enum(["implementing", "waiting_owner", "watching_pr", "merged", "closed_unmerged", "blocked"]),
  activeEpisode: episodeIdSchema, latestEventSequence: sequenceSchema,
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).nullable(),
  branch: utf8Text(256).nullable(), pullRequest: z.url().max(2048).nullable(),
});
export const recoveryCardSchema = z.strictObject({ kind: z.literal("recovery"), cardId: cardIdSchema,
  version: z.int().positive(), jobRevision: sequenceSchema, operationId: operationIdSchema,
  attemptHandles: z.array(utf8Text(256)).max(24), evidenceDigest: digestSchema,
  partialEffect: utf8Text(4096), terminationProven: z.boolean(),
  dispositions: z.array(recoveryDispositionSchema).min(1).max(3),
});
export const jobEventSchema = z.strictObject({ jobId: jobIdSchema, sequence: sequenceSchema,
  provenance: z.enum(["owner", "model", "tool", "external", "system"]), at: z.iso.datetime(),
  payload: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("message"), commandId: commandIdSchema.nullable(), text: utf8Text(65_536) }),
    z.strictObject({ kind: z.literal("state"), job: jobSchema }),
    z.strictObject({ kind: z.literal("tool"), operationId: operationIdSchema,
      phase: z.enum(["open", "partial", "result", "abandoned"]), text: utf8Text(32_768), truncated: z.boolean() }),
    z.strictObject({ kind: z.literal("recovery"), card: recoveryCardSchema }),
    z.strictObject({ kind: z.literal("artifact"), artifactId: artifactIdSchema }),
  ]),
});
export const jobArtifactSchema = z.strictObject({ artifactId: artifactIdSchema, jobId: jobIdSchema,
  kind: z.enum(["diff", "test", "log", "summary"]), content: utf8Text(1_048_576),
  originalBytes: sequenceSchema, truncated: z.boolean(), treeDigest: digestSchema.nullable() });
export const jobPageQuerySchema = z.strictObject({ limit: z.int().min(1).max(100).optional(), after: jobIdSchema.optional() });
export const historyQuerySchema = z.strictObject({ limit: z.int().min(1).max(100).optional(), after: sequenceSchema.optional() });
export const jobRoutes = {
  createJob: { method: "POST", path: "/v1/members/{memberId}/jobs", body: createJobSchema, response: commandReceiptSchema, statuses: [202], command: true },
  listJobs: { method: "GET", path: "/v1/jobs", query: jobPageQuerySchema,
    response: z.strictObject({ jobs: z.array(jobSchema).max(100), next: jobIdSchema.nullable() }), statuses: [200], command: false },
  job: { method: "GET", path: "/v1/jobs/{jobId}", response: jobSchema, statuses: [200], command: false },
  jobCommand: { method: "POST", path: "/v1/jobs/{jobId}/commands", body: jobCommandSchema, response: commandReceiptSchema, statuses: [202], command: true },
  jobCommandStatus: { method: "GET", path: "/v1/jobs/{jobId}/commands/{commandId}", response: commandReceiptSchema, statuses: [200], command: false },
  jobHistory: { method: "GET", path: "/v1/jobs/{jobId}/history", query: historyQuerySchema,
    response: z.strictObject({ events: z.array(jobEventSchema).max(100), next: sequenceSchema.nullable() }), statuses: [200], command: false },
  jobArtifact: { method: "GET", path: "/v1/jobs/{jobId}/artifacts/{artifactId}", response: jobArtifactSchema, statuses: [200], command: false },
} as const;
export const jobObserverPath = "/v1/jobs/{jobId}/events";
export type Job = z.infer<typeof jobSchema>;
export type JobCommand = z.infer<typeof jobCommandSchema>;
export type CreateJob = z.infer<typeof createJobSchema>;
export type CommandReceipt = z.infer<typeof commandReceiptSchema>;
export type JobEvent = z.infer<typeof jobEventSchema>;
