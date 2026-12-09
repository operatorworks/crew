import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "./job-effect-contract.ts";

const target = physicalStartTarget.extend({ backend: z.literal("broker") });
/** Independently committed logical facts. Root must still match its own exact
 * retirement and prove physical resources before retaining a removal plan. */
export const brokerRetirementInspection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("held"), target, reason: z.literal("not_acknowledged") }),
  z.strictObject({ kind: z.literal("acknowledged"), target, completion: effectCompletion, acknowledgment: effectRetirement }),
]).refine(value => value.kind === "held" || value.completion.evidence.backend === "broker" &&
  value.acknowledgment.retired.backend === "broker" &&
  canonicalDigest(value.target) === canonicalDigest(value.completion.target) &&
  retirementMatchesCompletion(value.completion, value.acknowledgment));
