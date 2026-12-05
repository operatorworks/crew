import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { operationResult } from "./job-operation-contract.ts";
import { physicalStartReceipt, physicalStartTarget } from "./job-physical-start-contract.ts";
import { candidateActor } from "./job-candidate-lifecycle.ts";
import { runtimeQualificationDispatch } from "./job-qualification-contract.ts";
import { qualificationWorkerInput } from "./job-qualification-worker-contract.ts";
import { qualificationRunReport, qualificationNotRunReport, qualificationStorageSettlement, qualificationStorageWitness,
  qualificationNativeResult } from "./job-qualification-report.ts";
import { runtimeActivePhases } from "./job-runtime-phase-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const maximumQualificationAttemptBytes = 512 * 1024;
const identity = { toolKind: z.literal("qualify_candidate"), nonce: digest, containerName: z.string().regex(/^crew-attempt-[a-f0-9-]{36}$/) };
const runFinishing = z.strictObject({ kind: z.literal("finishing"), start: physicalStartReceipt, report: qualificationRunReport });
const runCompleted = runFinishing.extend({ kind: z.literal("completed"), result: operationResult });
const runRetired = runFinishing.extend({ kind: z.literal("retired"), resultDigest: digest });
const storageCompleted = z.strictObject({ kind: z.literal("completed"), start: physicalStartReceipt, report: qualificationNotRunReport,
  settlement: qualificationStorageSettlement, result: operationResult });
const storageRetired = storageCompleted.omit({ result: true }).extend({ kind: z.literal("retired"), resultDigest: digest });

const runAttempt = runtimeQualificationDispatch.safeExtend({ ...identity, version: z.literal(4), request: qualificationWorkerInput.shape.request,
  phase: z.discriminatedUnion("kind", [...runtimeActivePhases, runFinishing, runCompleted, runRetired]) });
const storageAttempt = runtimeQualificationDispatch.safeExtend({ ...identity, version: z.literal(5),
  request: runtimeQualificationDispatch.shape.request.extend({ check: runtimeQualificationDispatch.shape.request.shape.check.options[1] }),
  actor: candidateActor, witness: qualificationStorageWitness,
  phase: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("intent"), start: physicalStartReceipt.nullable() }),
    z.strictObject({ kind: z.literal("uncertain"), start: physicalStartReceipt.nullable(), reason: z.literal("result_unproven"), termination: z.null(), settlement: qualificationStorageSettlement.nullable() }),
    storageCompleted, storageRetired,
  ]) });

function matches(attempt: z.infer<typeof runAttempt> | z.infer<typeof storageAttempt>) {
  const { phase, prepared, request } = attempt;
  if (attempt.containerName !== `crew-attempt-${attempt.attemptId}` || Buffer.byteLength(JSON.stringify(attempt)) > maximumQualificationAttemptBytes) return false;
  const target = physicalStartTarget.strip().parse(attempt), identity = prepared.source.read.expectedIdentity;
  if ("start" in phase && phase.start && (canonicalDigest(physicalStartTarget.strip().parse(phase.start)) !== canonicalDigest(target) ||
      phase.start.nonce !== attempt.nonce || phase.start.installationId !== identity.installationId || phase.start.instanceId !== identity.instanceId)) return false;
  if (attempt.version === 5 && (attempt.witness.scope.jobId !== attempt.jobId || attempt.witness.scope.generation !== attempt.generation ||
      canonicalDigest(attempt.witness.observer) !== canonicalDigest(attempt.actor))) return false;
  if (attempt.version === 5 && "settlement" in phase && phase.settlement && canonicalDigest(phase.settlement.actor) !== canonicalDigest(attempt.actor)) return false;
  if (!("report" in phase)) return true;
  const { report } = phase;
  if (canonicalDigest(report.target) !== canonicalDigest(target) || report.reportId !== prepared.reportId ||
      canonicalDigest(report.candidate) !== canonicalDigest(prepared.source.read.candidate) ||
      report.checkDigest !== canonicalDigest(request.check) || report.checkName !== request.check.name) return false;
  if (attempt.version === 5 && (report.kind !== "not_run" || report.reason !== attempt.request.check.reason ||
      canonicalDigest(report.witness) !== canonicalDigest(attempt.witness))) return false;
  if (phase.kind === "completed" && canonicalDigest(phase.result) !== canonicalDigest(qualificationNativeResult(report))) return false;
  return phase.kind !== "retired" || phase.resultDigest === canonicalDigest(qualificationNativeResult(report));
}

export const runtimeQualificationRunAttempt = runAttempt.refine(matches);
export const runtimeQualificationStorageAttempt = storageAttempt.refine(matches);
export const runtimeQualificationAttempt = z.union([runtimeQualificationRunAttempt, runtimeQualificationStorageAttempt]);
export const runtimeQualificationRetirement = z.union([
  runtimeQualificationRunAttempt.safeExtend({ phase: runRetired }), runtimeQualificationStorageAttempt.safeExtend({ phase: storageRetired }),
]);
export type RuntimeQualificationRunAttempt = z.infer<typeof runtimeQualificationRunAttempt>;
export type RuntimeQualificationStorageAttempt = z.infer<typeof runtimeQualificationStorageAttempt>;
export type RuntimeQualificationAttempt = z.infer<typeof runtimeQualificationAttempt>;
