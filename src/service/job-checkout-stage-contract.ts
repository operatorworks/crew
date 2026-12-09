import { z } from "zod";
import { effectScope } from "./job-operation-contract.ts";
import { workspaceLease } from "./job-workspace-contract.ts";
import { checkoutStageReceipt } from "./job-checkout-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase());
export const checkoutStageObserver = effectScope.extend({ adoptionId: uuid });
export const checkoutStageRequest = checkoutStageObserver.extend({ operationId: uuid, attemptId: uuid,
  leaseDigest: z.string().regex(/^[a-f0-9]{64}$/) });
export const checkoutStageServiceRequest = z.strictObject({ version: z.literal(1),
  expectedPool: workspaceLease.pick({ poolUuid: true, device: true, policyDigest: true }), input: checkoutStageRequest });
export const checkoutStageInspection = checkoutStageServiceRequest.extend({ observer: checkoutStageObserver });
const matches = (request: z.infer<typeof checkoutStageRequest>, receipt: z.infer<typeof checkoutStageReceipt>) =>
  request.jobId === receipt.jobId && request.operationId === receipt.operationId && request.attemptId === receipt.attemptId && request.leaseDigest === receipt.leaseDigest;
export const checkoutStageRecord = z.strictObject({ request: checkoutStageRequest, phase: z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("intent") }), z.strictObject({ kind: z.literal("ready"), receipt: checkoutStageReceipt }),
]) }).refine(value => value.phase.kind !== "ready" || matches(value.request, value.phase.receipt));
/** A creation fact grants no permission to execute or install. A retained
 * intent cannot restart interrupted allocation, even if its directory is absent. */
export const checkoutStageOutcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unproven"), request: checkoutStageRequest }),
  z.strictObject({ kind: z.enum(["created", "retained"]), request: checkoutStageRequest, receipt: checkoutStageReceipt }),
]).refine(value => value.kind === "unproven" || matches(value.request, value.receipt));
