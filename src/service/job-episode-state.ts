import { z } from "zod";
import { runtimeWorkspaceSnapshotReceipt } from "./job-workspace-snapshot-contract.ts";
import { codingToolKind } from "@birbcrew/client/contract";
import { ownerTextFact } from "./job-owner-evidence.ts";
import { physicalBackend } from "./job-operation-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const episodeKey = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid() });
export const episodeExecution = episodeKey.extend({ generation: integer.positive(), workerId: z.uuid() });
export const episodeModelPolicy = z.strictObject({ model: z.strictObject({ api: z.string(), provider: z.string(), id: z.string() }),
  contextWindow: integer.positive(), maxTokens: integer.positive(), maxRequestBytes: integer.positive().nullable() });
export const episodeContext = z.strictObject({ version: z.literal(1), instructions: z.string().nullable(), policy: episodeModelPolicy,
  jobSnapshotDigest: digest, sdkVersion: z.string().min(1) });
const previousSummary = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("summary"), episodeId: z.uuid(), sourceId: z.uuid(), sourceDigest: digest, segmentId: z.uuid(), summaryDigest: digest })]);
export const episodeOpenManifest = z.strictObject({ version: z.literal(2), kind: z.literal("episode_open"), sourceAfter: integer, previousSummary });
export const episodeRootManifest = z.strictObject({ version: z.literal(1), sourceStart: z.literal(0), sourceEnd: z.literal(0), runtime: z.literal("unqualified") });
const continuation = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("owner"), commandId: z.uuid(), textDigest: digest, receiptDigest: digest,
    sourceEventSequence: integer.positive(), question: z.string().nullable() })]);
export const episodePendingFact = z.strictObject({ commandId: z.uuid(), admissionSequence: integer.positive(), payloadDigest: digest });
const pendingSource = z.strictObject({ sourceId: z.uuid(), successorId: z.uuid(), checkpointDigest: digest, sourceAfter: integer, sourceThrough: integer,
  contextId: digest, continuation, pending: z.array(episodePendingFact).max(256), reason: z.enum(["admission", "checkpoint", "context"]), previousSummary });
export const episodeRollover = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("open") }),
  pendingSource.extend({ kind: z.literal("source_pending"), capture: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("unassigned") }),
    z.strictObject({ kind: z.literal("scoped"), captureId: z.uuid(), generation: integer.positive(), workerId: z.uuid() })]) }),
  pendingSource.extend({ kind: z.literal("source_captured"), sourceDigest: digest }),
  pendingSource.extend({ kind: z.literal("source_blocked"), failureRevision: integer, failure: z.enum(["source_unavailable", "fresh_context_capacity"]) }),
]);
const cancelledOperationFact = z.strictObject({ kind: z.enum(["cancelled", "cancelled_unstarted"]), reason: z.string().min(1).max(64) });
const uncertainOperationFact = z.strictObject({ kind: z.literal("uncertain"), reason: z.string().min(1).max(64), linkedSuccessorId: z.uuid().nullable() });
export const episodeOperationFact = z.strictObject({ operationId: z.uuid(), attemptId: z.uuid(), episodeId: z.uuid(), generation: integer.positive().nullable(),
  kind: codingToolKind, origin: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("native"), nativeCallId: z.string().min(1) }),
    z.strictObject({ kind: z.literal("owner_linked"), predecessorId: z.uuid(), commandId: z.uuid(), scopeArtifactId: z.uuid(), scopeDigest: digest, cleanupDigest: digest })]),
  inputDigest: digest, stateDigest: digest, state: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("completed"), isError: z.boolean(), resultDigest: digest, resultArtifactId: z.uuid().nullable(), runtimeAcknowledgmentDigest: digest }),
    cancelledOperationFact, uncertainOperationFact,
  ]) });
export const episodeEffectOperationFact = episodeOperationFact.omit({ state: true }).extend({ version: z.literal(2), backend: physicalBackend,
  preparedDigest: digest.nullable(), state: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("completed"), isError: z.boolean(), resultDigest: digest, resultArtifactId: z.uuid().nullable(),
      acknowledgmentDigest: digest.nullable(), sourceFinalization: z.strictObject({ kind: z.literal("owner_adopted_source"),
        commandId: z.uuid(), evidenceDigest: digest, completionDigest: digest }).optional(),
      evidenceDigest: digest, evidenceVersion: z.union([z.literal(1), z.literal(2)]) }).refine(value =>
        value.acknowledgmentDigest === null ? value.sourceFinalization !== undefined : value.sourceFinalization === undefined),
    cancelledOperationFact, uncertainOperationFact,
  ]) });
export const episodeOwnerFact = ownerTextFact;
export const episodeSourceFacts = z.strictObject({ context: episodeContext, owners: z.array(episodeOwnerFact).max(256), operations: z.array(episodeOperationFact).max(4096),
  pending: z.array(episodePendingFact).max(256) }).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 8 * 1024 * 1024);
export const episodeEffectSourceFacts = z.strictObject({ ...episodeSourceFacts.shape, operations: z.array(episodeEffectOperationFact).max(4096) })
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 8 * 1024 * 1024);
const publicationValue = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("unavailable") }), z.strictObject({ kind: z.literal("recorded"), value: z.string().min(1) })]);
export const episodeManifest = pendingSource.omit({ pending: true }).extend({ version: z.union([z.literal(2), z.literal(3)]), kind: z.literal("episode_continuation_source"), jobId: z.uuid(), episodeId: z.uuid(),
  snapshot: z.strictObject({ contextId: digest, instructionsDigest: digest, memoryDigest: digest, profileId: z.string(), policy: episodeModelPolicy }),
  ownerSet: z.strictObject({ digest, count: integer }), operationSet: z.strictObject({ digest, count: integer, completed: integer, errors: integer, cancelled: integer, retainedUnknown: integer }),
  pendingSet: z.strictObject({ digest, count: integer }), workspace: runtimeWorkspaceSnapshotReceipt,
  branch: publicationValue, pullRequest: publicationValue }).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 65536 &&
    value.workspace.jobId === value.jobId && value.contextId === value.snapshot.contextId && value.sourceAfter <= value.sourceThrough &&
    value.operationSet.errors <= value.operationSet.completed && value.operationSet.count === value.operationSet.completed + value.operationSet.cancelled + value.operationSet.retainedUnknown);
export type EpisodeRollover = z.infer<typeof episodeRollover>;
export type EpisodeManifest = z.infer<typeof episodeManifest>;
