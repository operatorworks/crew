import { z } from "zod";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { brokerCandidateRead } from "./job-candidate-stream.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const qualificationSourceRequest = physicalStartTarget.pick({ ownerId: true, jobId: true, generation: true })
  .extend({ candidateId: z.uuid().overwrite(value => value.toLowerCase()) });
export const qualificationSourceSelection = z.strictObject({ version: z.literal(1), producer: physicalStartTarget.extend({ backend: z.literal("allocator") }),
  completionDigest: digest, retirementDigest: digest, bindingRevision: z.int().positive().max(Number.MAX_SAFE_INTEGER), authorizationDigest: digest,
  read: brokerCandidateRead }).refine(value => {
  const { producer, read } = value, candidate = read.candidate;
  return producer.jobId === read.scope.jobId && producer.generation === candidate.generation &&
    producer.operationId === candidate.operationId && producer.attemptId === candidate.attemptId && candidate.bindingRevision === value.bindingRevision;
});
export const qualificationOperationPreparation = z.strictObject({ version: z.literal(1), backend: z.literal("runtime"), kind: z.literal("qualify_candidate"),
  descriptorDigest: digest, reportId: z.uuid().overwrite(value => value.toLowerCase()), source: qualificationSourceSelection });
export const runtimeQualificationDispatch = physicalStartTarget.extend({ backend: z.literal("runtime"), request: publicationToolRequests.qualify_candidate,
  prepared: qualificationOperationPreparation }).refine(value => {
  const { source } = value.prepared;
  return value.inputDigest === canonicalDigest(value.request) && value.preparedDigest === canonicalDigest(value.prepared) &&
    value.ownerId === source.producer.ownerId && value.jobId === source.read.scope.jobId && value.generation === source.read.scope.generation &&
    value.request.candidateId === source.read.candidate.candidateId;
});
