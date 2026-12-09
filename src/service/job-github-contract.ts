import { z } from "zod";
import { createHash } from "node:crypto";
import { githubRepositorySchema, githubBranchSchema as githubBranch, utf8Text } from "@birbcrew/client/contract";
import { gitObjectId } from "./job-git-objects.ts";

const identifier = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.iso.datetime();
export const githubPrincipal = z.object({ id: identifier, login: z.string().min(1).max(100) });
const repository = z.object({ id: identifier, full_name: z.string().min(3).max(256) });
const tip = z.object({ ref: githubBranch, sha: z.string().regex(/^[a-f0-9]{40}$/), repo: repository.nullable() });
export const githubPull = z.object({ id: identifier, number: identifier, node_id: z.string().min(1).max(256),
  state: z.enum(["open","closed"]), draft: z.boolean(), title: utf8Text(1024), body: utf8Text(256 * 1024).nullable(),
  user: githubPrincipal, head: tip, base: tip, html_url: z.url().max(2048),
  created_at: timestamp, updated_at: timestamp, merged_at: timestamp.nullable() });
export const githubIssue = z.object({ id: identifier, number: identifier, state: z.enum(["open","closed"]), title: utf8Text(1024),
  body: utf8Text(256 * 1024).nullable(), user: githubPrincipal, html_url: z.url().max(2048),
  created_at: timestamp, updated_at: timestamp });
export const githubConversationComment = z.object({ id: identifier, node_id: z.string().min(1).max(256), body: utf8Text(256 * 1024),
  user: githubPrincipal, issue_url: z.url().max(2048), html_url: z.url().max(2048), created_at: timestamp, updated_at: timestamp });

export const githubMetadataPolicy = Object.freeze({ compactBytes: 7 * 1024 });
export const githubTextContent = z.strictObject({ utf8Bytes: z.int().nonnegative().max(256 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export function githubTextContentFor(value: string) {
  return githubTextContent.parse({ utf8Bytes: Buffer.byteLength(value), sha256: createHash("sha256").update(value, "utf8").digest("hex") });
}
const fitsCompactMetadata = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= githubMetadataPolicy.compactBytes;
export const githubCompactPull = githubPull.omit({ title: true, body: true }).extend({
  title: githubTextContent.extend({ utf8Bytes: z.int().nonnegative().max(1024) }), body: githubTextContent.nullable(),
}).strict().refine(fitsCompactMetadata);
export const githubCompactComment = githubConversationComment.omit({ body: true }).extend({ body: githubTextContent })
  .strict().refine(fitsCompactMetadata);

/** Retain exact content identity without copying remote bodies into every probe. */
export function githubCompactPullFor(value: z.infer<typeof githubPull>) {
  const { title, body, ...identity } = value;
  return githubCompactPull.parse({ ...identity, title: githubTextContentFor(title), body: body === null ? null : githubTextContentFor(body) });
}
export function githubCompactCommentFor(value: z.infer<typeof githubConversationComment>) {
  const { body, ...identity } = value;
  return githubCompactComment.parse({ ...identity, body: githubTextContentFor(body) });
}

export const githubRepositoryFacts = repository.extend({ html_url: z.url().max(2048), default_branch: githubBranch });
const uuid = z.uuid().overwrite(value => value.toLowerCase());
const publicationIdentity = z.strictObject({ repository: githubRepositorySchema, repositoryId: identifier, jobId: uuid, operationId: uuid, principalId: identifier });
export const draftPullPlan = publicationIdentity.extend({ head: githubBranch, base: githubBranch,
  target: gitObjectId, title: utf8Text(256).min(1), text: utf8Text(60000) })
  .refine(value => value.target.format === "sha1" && value.head === `codex/crew-${value.jobId}` && value.head !== value.base);
export const conversationCommentPlan = publicationIdentity.extend({ number: identifier, pullId: identifier,
  head: githubBranch, base: githubBranch, target: gitObjectId, text: utf8Text(60000) })
  .refine(value => value.target.format === "sha1" && value.head === `codex/crew-${value.jobId}` && value.head !== value.base);
export const githubPublicationMarker = (value: z.infer<typeof publicationIdentity>) => `<!-- crew-job:${value.jobId} crew-operation:${value.operationId} -->`;
export const githubPublicationBody = (value: z.infer<typeof draftPullPlan> | z.infer<typeof conversationCommentPlan>) => `${value.text}\n\n${githubPublicationMarker(value)}`;

export function githubRepositoryName(value: z.infer<typeof githubRepositorySchema>) { return `${value.owner}/${value.name}`; }
export function githubPullBinding(value: Pick<z.infer<typeof githubPull>,"base"|"html_url"|"number">,expected: z.infer<typeof githubRepositorySchema>) {
  const name = githubRepositoryName(expected);
  return value.base.repo !== null && value.base.repo.full_name.toLowerCase() === name &&
    value.html_url === `https://github.com/${value.base.repo.full_name}/pull/${value.number}`;
}
export function githubCommentBinding(value: Pick<z.infer<typeof githubConversationComment>,"id"|"issue_url"|"html_url">,expected: z.infer<typeof githubRepositorySchema>,number: number) {
  const prefix = `https://github.com/${githubRepositoryName(expected)}`;
  // API and HTML spelling can preserve case independently of the canonical
  // binding. Only repository components are case insensitive.
  const issue = new URL(value.issue_url), html = new URL(value.html_url);
  return issue.origin === "https://api.github.com" && !issue.username && !issue.password && !issue.search && !issue.hash &&
    issue.pathname.toLowerCase() === `/repos/${githubRepositoryName(expected)}/issues/${number}` &&
    html.origin === "https://github.com" && !html.username && !html.password && !html.search && html.hash === `#issuecomment-${value.id}` &&
    ["pull","issues"].some(kind => `${html.origin}${html.pathname}`.toLowerCase() === `${prefix}/${kind}/${number}`);
}

/** These decisions describe readback facts only. `absent` never permits a
 * second write; the sole journal and physical termination evidence own that. */
export function reconcileDraftPull(input: unknown,observations: readonly z.infer<typeof githubPull>[]) {
  const plan = draftPullPlan.parse(input), name = githubRepositoryName(plan.repository);
  if (observations.some(value => !githubPullBinding(value,plan.repository) || value.base.repo?.id !== plan.repositoryId)) return { kind: "conflict" } as const;
  const candidates = observations.filter(value => value.head.ref === plan.head && value.base.ref === plan.base);
  if (!candidates.length) return { kind: "absent" } as const;
  if (candidates.length !== 1) return { kind: "conflict" } as const;
  const candidate = candidates[0];
  if (candidate.head.repo?.full_name.toLowerCase() !== name || candidate.head.repo.id !== plan.repositoryId || candidate.user.id !== plan.principalId || candidate.head.sha !== plan.target.hex ||
      candidate.title !== plan.title || candidate.body !== githubPublicationBody(plan) || !candidate.draft) return { kind: "conflict" } as const;
  return { kind: "verified", pull: candidate } as const;
}
export function reconcileConversationComment(input: unknown,observations: readonly z.infer<typeof githubConversationComment>[]) {
  const plan = conversationCommentPlan.parse(input), marker = githubPublicationMarker(plan);
  if (observations.some(value => !githubCommentBinding(value,plan.repository,plan.number))) return { kind: "conflict" } as const;
  const candidates = observations.filter(value => value.body.includes(marker));
  if (!candidates.length) return { kind: "absent" } as const;
  if (candidates.length !== 1 || candidates[0].user.id !== plan.principalId || candidates[0].body !== githubPublicationBody(plan)) return { kind: "conflict" } as const;
  return { kind: "verified", comment: candidates[0] } as const;
}


export const githubNetworkFailure=z.enum(["ENOTFOUND","EAI_AGAIN","ECONNRESET","ECONNREFUSED","ETIMEDOUT","EACCES","CERT_HAS_EXPIRED","DEPTH_ZERO_SELF_SIGNED_CERT","UNABLE_TO_GET_ISSUER_CERT_LOCALLY","UNABLE_TO_VERIFY_LEAF_SIGNATURE","ERR_TLS_CERT_ALTNAME_INVALID","upstream_unproven"]);
