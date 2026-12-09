import { z } from "zod";
import { utf8Text, candidateSourcePathSchema } from "@birbcrew/client/contract";

const finding=z.strictObject({keyDigest:z.string().regex(/^[a-f0-9]{64}$/),explanation:utf8Text(1024).min(1)});
const uniqueFindings=<T extends {keyDigest:string}>(values:T[])=>new Set(values.map(value=>value.keyDigest)).size===values.length;
export const watchResolutionPublication=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("commit"),commitId:z.uuid(),findings:z.array(finding.extend({
    paths:z.array(candidateSourcePathSchema).min(1).max(16).refine(paths=>new Set(paths).size===paths.length),
  })).min(1).max(16).refine(uniqueFindings)}),
  z.strictObject({kind:z.literal("reply"),replyOperationId:z.uuid(),findings:z.array(finding).min(1).max(16).refine(uniqueFindings)}),
]).refine(value=>Buffer.byteLength(JSON.stringify(value))<=65536);
export const watchResolutionArguments=z.strictObject({publication:watchResolutionPublication});
export const watchResolutionRequest=watchResolutionArguments.extend({kind:z.literal("record_feedback_resolution")});
export type WatchResolutionPublication=z.infer<typeof watchResolutionPublication>;
export const watchResolutionSource=z.strictObject({version:z.literal(1),baseManifestDigest:z.string().regex(/^[a-f0-9]{64}$/),
  targetManifestDigest:z.string().regex(/^[a-f0-9]{64}$/),changedPaths:z.array(candidateSourcePathSchema).max(65536)
    .refine(paths=>new Set(paths).size===paths.length)});
