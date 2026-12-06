import { z } from "zod";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { githubWatchBinding, githubWatchCache, githubWatchFeeds } from "./job-github-watch-contract.ts";
import { publicationRegistration } from "./job-publication-observation-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.iso.datetime();
export const jobWatchReadFailure=z.enum(["github_unavailable","rate_limited","malformed_response","binding","read_limit"]);
export const jobWatchPolicy = Object.freeze({ automaticCycles: 3, windowMs: 24 * 60 * 60_000,
  coalesceMs: 30_000, retryMs: 60_000, maxTokens: 64_000, maxTools: 100, cycleMs: 20 * 60_000,
  initialPollMs: 60_000, maximumPollMs: 60 * 60_000 });
export const jobWatchRegistration = codingJobKey.extend({ bindingRevision: integer.positive(), authorizationDigest: digest,
  binding: githubWatchBinding, publication: publicationRegistration }).refine(value => value.jobId === value.binding.jobId &&
  value.publication.producer.ownerId === value.ownerId && value.publication.producer.jobId === value.jobId &&
  canonicalDigest(value.publication.identity) === canonicalDigest(value.binding.registration));
export const jobWatchCollection = z.strictObject({ feeds: githubWatchFeeds, cache: githubWatchCache,
  pollIntervalMs: integer });
export const jobWatchKey = codingJobKey.extend({ watchId: z.uuid() });
export const jobWatchRecord = jobWatchKey.extend({ registration: jobWatchRegistration,
  lifecycle: z.enum(["open","stopped","merged","closed_unmerged","replaced"]), mode: z.enum(["watching","budget_wait"]),
  revision: integer, readSequence: integer, activeReadId: z.uuid().nullable(), activeCycleId: z.uuid().nullable(),
  headSha: z.string().regex(/^[a-f0-9]{40}$/).nullable(), cache: githubWatchCache.nullable(), observationDigest: digest.nullable(),
  nextPollAt: timestamp, lastSuccessAt: timestamp.nullable(), unchangedCount: integer, errorCount: integer,
  lastError:jobWatchReadFailure.nullable(),lastErrorAt:timestamp.nullable(),
  coalesceDueAt: timestamp.nullable(), retryDueAt: timestamp.nullable(), budgetResetAt: timestamp.nullable() });
export type JobWatchRecord = z.infer<typeof jobWatchRecord>;
export const jobWatchReadDescriptor = z.strictObject({binding:githubWatchBinding,cacheDigest:digest});
export const jobWatchRead = z.strictObject({ watchId: z.uuid(), readId: z.uuid(), sequence: integer.positive(),
  purpose: z.enum(["poll","repair_dispatch","publication"]), request: z.strictObject({ binding: githubWatchBinding, cache: githubWatchCache.nullable() }).nullable(),
  requestDigest: digest, state: z.enum(["reserved","applied","discarded"]), observationDigest: digest.nullable(),
  headSha: z.string().regex(/^[a-f0-9]{40}$/).nullable(), remoteLifecycle: z.enum(["open","merged","closed_unmerged"]).nullable(), completedAt: timestamp.nullable() })
  .refine(value=>(value.state==="reserved")===(value.request!==null));
export const jobWatchCycle = z.strictObject({ watchId: z.uuid(), cycleId: z.uuid(),
  causeKind: z.enum(["observation","retry","budget_reset","owner_batch"]), causeKey: z.string().min(1).max(256), readId: z.uuid(),
  headSha: z.string().regex(/^[a-f0-9]{40}$/), state: z.enum(["queued","running","cancel_requested","completed","timed_out","token_limit","tool_limit","recovery_required","cancelled"]),
  consumedAt: timestamp, deadline: timestamp, maxTokens: integer.positive(), maxTools: integer.positive(),
  reservedTokens: integer, reservedTools: integer, pushOperationId: z.uuid().nullable(), finishedAt: timestamp.nullable() });
export type JobWatchCycle = z.infer<typeof jobWatchCycle>;
export const jobWatchCycleCompletion = z.discriminatedUnion("outcome",[
  z.strictObject({outcome:z.enum(["completed","timed_out","token_limit","tool_limit","cancelled"])}),
  z.strictObject({outcome:z.literal("recovery_required"),operationId:z.uuid()}),
]);
