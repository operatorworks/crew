import { z } from "zod";
import { utf8Text } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { candidateReceipt } from "./job-candidate-contract.ts";
import { candidateMaterializationReceipt } from "./job-candidate-materialization.ts";
import { candidateActor, observeCandidateSettlement } from "./job-candidate-lifecycle.ts";
import { containerExitEvidence, effectScope } from "./job-operation-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { qualificationCommandResult, encodedQualificationCommandResult } from "./job-qualification-result-contract.ts";
import { runtimeTermination as termination } from "./job-runtime-phase-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const target = physicalStartTarget.extend({ backend: z.literal("runtime") });
export const qualificationStorageSettlement = z.strictObject({ actor: candidateActor, observedBy: candidateActor, settledAt: z.iso.datetime(),
  noActiveStorageWork: z.literal(true), evidenceDigest: digest }).refine(value => {
  const { evidenceDigest, ...facts } = value;
  return value.actor.bootId === value.observedBy.bootId && canonicalDigest(facts) === evidenceDigest;
});
export const qualificationStorageWitness = z.strictObject({ version: z.literal(1), scope: effectScope, observer: candidateActor, observedAt: z.iso.datetime(),
  policyDigest: digest, coverageDigest: digest, noRepositoryWriters: z.literal(true), evidenceDigest: digest }).refine(value => {
  const { evidenceDigest, ...facts } = value; return canonicalDigest(facts) === evidenceDigest;
});
const base = z.strictObject({ version: z.literal(1), reportId: z.uuid(), target, candidate: candidateReceipt, checkDigest: digest,
  checkName: utf8Text(200).min(1), policyDigest: digest, finishedAt: z.iso.datetime() });
const run = base.omit({version:true}).extend({ kind: z.literal("run"), imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  source: candidateMaterializationReceipt, sourceMountDigest: digest,
  postcondition: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("unchanged"), metadataDigest: digest }),
    z.strictObject({ kind: z.literal("unproven"), evidenceDigest: digest }),
  ]),
});
const sourceMatches=(value:z.infer<typeof run>)=>canonicalDigest(value.source.candidate) === canonicalDigest(value.candidate) &&
  (value.postcondition.kind !== "unchanged" || value.postcondition.metadataDigest === value.source.metadataDigest);
const legacyRun=run.extend({version:z.literal(1),execution:z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("completed"),exit:containerExitEvidence,command:qualificationCommandResult}).refine(value=>value.exit.exitCode === 0),
  z.strictObject({kind:z.literal("terminated"),termination}),
])}).refine(sourceMatches);
const encodedRun=run.extend({version:z.literal(2),execution:z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("completed"),exit:containerExitEvidence,command:encodedQualificationCommandResult}).refine(value=>value.exit.exitCode === 0),
  z.strictObject({kind:z.literal("terminated"),termination}),
])}).refine(sourceMatches);
export const qualificationRunReport=z.union([legacyRun,encodedRun]);
export const qualificationNotRunReport = base.extend({ kind: z.literal("not_run"), reason: utf8Text(4096).min(1), witness: qualificationStorageWitness })
  .refine(value => value.witness.scope.jobId === value.target.jobId && value.witness.scope.generation === value.target.generation &&
    value.witness.policyDigest === value.policyDigest);
export const qualificationReport = z.union([qualificationRunReport, qualificationNotRunReport])
  .refine(value => value.candidate.jobId === value.target.jobId && value.candidate.generation <= value.target.generation &&
    Buffer.byteLength(JSON.stringify(value)) <= 65536);

export function qualificationStatus(report: z.infer<typeof qualificationReport>) {
  if (report.kind === "not_run") return "not_run";
  if (report.postcondition.kind === "unproven") return "invalid_candidate";
  if (report.execution.kind === "terminated" || report.execution.command.timedOut || report.execution.command.signal !== null) return "cancelled";
  return report.execution.command.exitCode === 0 ? "passed" : "failed";
}
export function qualificationNativeResult(report: z.infer<typeof qualificationReport>) {
  const status = qualificationStatus(report);
  return { text: JSON.stringify({ kind: "qualification_report", reportId: report.reportId, candidateId: report.candidate.candidateId,
    treeDigest: report.candidate.treeDigest, name: report.checkName, status, ...(report.kind === "not_run" ? { reason: report.reason } : {}) }),
    isError: status !== "passed" && status !== "not_run" };
}

/** Same-process observation is valid only in RuntimeState's queue after the
 * report writer and all of its pinned descriptors have closed. */
export async function observeQualificationStorageSettlement(actor: unknown) {
  const observed = await observeCandidateSettlement(actor); if (!observed) return null;
  const facts = { actor: observed.actor, observedBy: observed.observedBy, settledAt: observed.settledAt, noActiveStorageWork: true };
  return qualificationStorageSettlement.parse({ ...facts, evidenceDigest: canonicalDigest(facts) });
}
