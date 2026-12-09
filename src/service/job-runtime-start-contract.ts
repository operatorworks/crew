import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartDecision,physicalStartRequest,physicalStartTarget } from "./job-physical-start-contract.ts";
import { physicalStartCatalogDigest } from "./job-tool-catalog.ts";
import { workspaceLease } from "./job-workspace-contract.ts";

export const runtimeStartRequest=physicalStartRequest.extend({backend:z.literal("runtime")});
export const runtimeStartServiceRequest=z.strictObject({version:z.literal(1),
  expectedPool:workspaceLease.pick({poolUuid:true,device:true,policyDigest:true}),input:runtimeStartRequest});
export const runtimeStartServiceReply=z.strictObject({version:z.literal(1),request:runtimeStartRequest,decision:physicalStartDecision});

export function runtimeStartReplyMatches(request:z.infer<typeof runtimeStartRequest>,reply:z.infer<typeof runtimeStartServiceReply>){
  const {decision}=reply;
  return canonicalDigest(reply.request)===canonicalDigest(request) &&
    canonicalDigest(physicalStartTarget.strip().parse(decision.receipt))===canonicalDigest(physicalStartTarget.strip().parse(request)) &&
    (decision.kind==="spent" || (canonicalDigest(physicalStartRequest.strip().parse(decision.receipt))===canonicalDigest(request) &&
      decision.receipt.catalogDigest===physicalStartCatalogDigest));
}
