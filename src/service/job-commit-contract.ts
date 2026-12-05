import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { gitObjectId } from "./job-git-objects.ts";
import { candidateReceipt } from "./job-candidate-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { qualificationReport, qualificationStatus } from "./job-qualification-report.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reference = z.strictObject({ producer: physicalStartTarget, completionDigest: digest, retirementDigest: digest });
export const commitParentEvidence = reference.extend({ version: z.literal(1), kind: z.enum(["fetch", "commit"]),
  producer: physicalStartTarget.extend({ backend: z.literal("broker") }), commit: gitObjectId });
const report = reference.extend({ producer: physicalStartTarget.extend({ backend: z.literal("runtime") }),
  reportId: z.uuid(), report: qualificationReport }).refine(value => value.reportId === value.report.reportId &&
    canonicalDigest(value.producer) === canonicalDigest(value.report.target) && qualificationStatus(value.report) !== "invalid_candidate");

/** The broker needs immutable candidate and report facts, never a checkout or
 * permission to choose another tree. SQL independently resolves these facts. */
export const commitQualificationEvidence = z.strictObject({ version: z.literal(1), candidate: candidateReceipt,
  freeze: reference.extend({ producer: physicalStartTarget.extend({ backend: z.literal("allocator") }) }),
  reports: z.array(report).min(1).max(32) }).refine(value => {
  const { candidate, freeze, reports } = value;
  return candidate.jobId === freeze.producer.jobId && candidate.generation === freeze.producer.generation &&
    candidate.operationId === freeze.producer.operationId && candidate.attemptId === freeze.producer.attemptId &&
    new Set(reports.map(report => report.reportId)).size === reports.length && reports.every(report =>
      report.producer.ownerId === freeze.producer.ownerId && report.producer.jobId === candidate.jobId &&
      report.producer.generation >= candidate.generation && canonicalDigest(report.report.candidate) === canonicalDigest(candidate));
});
