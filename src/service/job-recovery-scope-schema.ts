import { z } from "zod";
import { codingToolRequest } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { runtimeLinkedScope } from "./job-runtime-state.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const duplicationWarning="The earlier effect may already have happened. This separate operation may duplicate it.";
export const linkedScopeArtifact = codingJobKey.extend({ kind:z.literal("linked_operation_scope"), version:z.literal(1),
  predecessorOperationId:z.uuid(), request:codingToolRequest, inputDigest:digest, cleanupDigest:digest, physicalScope:runtimeLinkedScope,
  warning:z.literal(duplicationWarning),
}).refine(value=>canonicalDigest(value.request)===value.inputDigest && value.physicalScope.inputDigest===value.inputDigest &&
  value.jobId===value.physicalScope.jobId && value.predecessorOperationId===value.physicalScope.operationId && Buffer.byteLength(JSON.stringify(value))<=1024*1024);
