import { z } from "zod";
import { utf8Text } from "./text.ts";
import { githubRepositorySchema, githubBranchSchema } from "./publication.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const test = { reportId: z.uuid().overwrite(value => value.toLowerCase()), name: utf8Text(200).min(1) };
export const publicationRecoveryTestSchema = z.discriminatedUnion("status",[
  z.strictObject({ ...test, status: z.enum(["passed","failed","cancelled","invalid_candidate"]) }),
  z.strictObject({ ...test, status: z.literal("not_run"), reason: utf8Text(4096).min(1) }),
]);
export const publicationRecoveryWorkflowSchema = z.discriminatedUnion("kind",[
  z.strictObject({ kind: z.literal("not_required") }),
  z.strictObject({ kind: z.literal("approval_required"), scopeDigest: digest, analysis: z.enum(["complete","incomplete"]), comparisonBase: sha, target: sha }),
]);
export const publicationRecoveryWorkflowDecisionSchema = z.discriminatedUnion("kind",[
  z.strictObject({ kind: z.literal("not_required") }),
  z.strictObject({ kind: z.literal("approve"), scopeDigest: digest }),
]);
const author = { principalId: z.int().positive().max(Number.MAX_SAFE_INTEGER), principalLogin: utf8Text(256).min(1) };
export const publicationRecoveryReviewSchema = z.strictObject({
  version: z.literal(1), newOperationId: z.uuid().overwrite(value => value.toLowerCase()), repository: githubRepositorySchema,
  transport: z.enum(["ssh","https"]), branch: githubBranchSchema, base: githubBranchSchema,
  commit: sha, commitMessage: utf8Text(65536).min(1), tests: z.array(publicationRecoveryTestSchema).min(1).max(32),
  workflow: publicationRecoveryWorkflowSchema,
  publication: z.discriminatedUnion("kind",[
    z.strictObject({ kind: z.literal("push_commit"), expectedOld: sha.nullable(), target: sha }),
    z.strictObject({ kind: z.literal("create_draft_pr"), ...author, title: utf8Text(256).min(1), postedBody: utf8Text(60512) }),
    z.strictObject({ kind: z.literal("reply_to_pr"), ...author, number: z.int().positive().max(Number.MAX_SAFE_INTEGER), postedBody: utf8Text(60512) }),
  ]),
}).refine(value => new Set(value.tests.map(test => test.reportId)).size === value.tests.length &&
  (value.publication.kind !== "push_commit" || value.publication.target === value.commit &&
    (value.publication.expectedOld === null || value.publication.expectedOld.length === value.commit.length)) &&
  (value.workflow.kind === "not_required" || value.publication.kind === "push_commit" && value.workflow.target === value.commit &&
    value.workflow.comparisonBase.length === value.commit.length));
