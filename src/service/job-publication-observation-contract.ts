import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { publicationProducer, publishedPublicationSourceSelection } from "./job-publication-source-contract.ts";
import { publicationObservationSource } from "./job-publication-observation-source-contract.ts";
import { githubPublicationRegistration, githubPublicationReadPlan, githubPublicationSummary } from "./job-github-publication-contract.ts";
import { qualificationStatus } from "./job-qualification-report.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const publicationRegistration = publicationProducer.extend({ identity: githubPublicationRegistration, planDigest: digest });
export const publicationObservationContext = z.strictObject({ source: publicationObservationSource, registration: publicationRegistration.nullable() })
  .refine(value => {
    const source = publicationObservationSourceFacts(value.source), registered = value.registration;
    return registered === null || registered.producer.ownerId === source.remoteBase.producer.ownerId &&
      registered.producer.jobId === source.remoteBase.producer.jobId;
  });
export const publicationObservationProducer = publicationProducer.extend({ contextDigest: digest });

export function publicationObservationSourceFacts(source: z.infer<typeof publicationObservationSource>) {
  return source.kind === "qualified" ? source.selection : source;
}
export function publicationObservationReadPlan(context: z.infer<typeof publicationObservationContext>) {
  const source = publicationObservationSourceFacts(context.source), jobId = source.remoteBase.producer.jobId;
  return githubPublicationReadPlan.parse({ repository: source.repository, jobId, head: `codex/crew-${jobId}`, base: source.baseRef,
    registration: context.registration?.identity ?? null });
}
export function publicationObservationContextMatches(context: z.infer<typeof publicationObservationContext>, plan: z.infer<typeof githubPublicationReadPlan>) {
  return canonicalDigest(publicationObservationReadPlan(context)) === canonicalDigest(plan);
}
export function publicationObservationSummaryFor(context: z.infer<typeof publicationObservationContext>) {
  const counts = { passed: 0, failed: 0, notRun: 0, cancelled: 0 }, source = context.source;
  if (source.kind === "fetched") return githubPublicationSummary.parse({ kind: "unpublished", commitId: null, checks: counts });
  for (const { report } of source.selection.commit.qualification.reports) {
    const status = qualificationStatus(report);
    switch (status) {
      case "passed": counts.passed++; break;
      case "failed": counts.failed++; break;
      case "not_run": counts.notRun++; break;
      case "cancelled": counts.cancelled++; break;
      case "invalid_candidate": throw new Error("publication_source_unproven");
      default: { const exhaustive: never = status; return exhaustive; }
    }
  }
  return githubPublicationSummary.parse({ kind: publishedPublicationSourceSelection.safeParse(source.selection).success ? "published" : "unpublished",
    commitId: source.selection.commit.producer.operationId, checks: counts });
}
