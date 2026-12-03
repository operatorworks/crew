import type { Api, Model } from "@earendil-works/pi-ai";
import { z } from "zod";

export const codingResponseTokens = 1200;
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const codingContextEvidence = z.strictObject({ stage: z.enum(["rendered", "payload"]), inputBytes: integer,
  framingTokens: integer, responseTokens: integer.positive(), contextWindow: integer.positive(), ceilingTokens: integer,
  requestByteLimit: integer.positive().nullable() }).refine(value => value.ceilingTokens === Math.floor(value.contextWindow * 0.6) &&
    value.responseTokens <= codingResponseTokens && value.framingTokens >= 4096);
type ModelLimits = Pick<Model<Api>, "contextWindow" | "maxTokens" | "inputLimits">;
const admitted = (budget: z.infer<typeof codingContextEvidence>) => budget.inputBytes + budget.framingTokens + budget.responseTokens < budget.ceilingTokens &&
  (budget.stage !== "payload" || budget.requestByteLimit === null || budget.inputBytes <= budget.requestByteLimit);
export const codingContextRefusal = codingContextEvidence.refine(value => !admitted(value));

/** No tokenizer is verified for the exposed models. Charge one token per
 * serialized UTF-8 byte, plus explicit message/tool framing and output reserve.
 * The final provider payload is checked again after its actual SDK conversion. */
export function codingInputBudget(input: unknown, model: ModelLimits, stage: "rendered" | "payload" = "rendered") {
  const envelope = z.looseObject({ messages: z.array(z.unknown()), tools: z.array(z.unknown()).optional() }).parse(input);
  const budget = codingContextEvidence.parse({ stage, inputBytes: Buffer.byteLength(JSON.stringify(input)),
    framingTokens: 4096 + envelope.messages.length * 64 + (envelope.tools?.length ?? 0) * 256,
    responseTokens: Math.min(codingResponseTokens, model.maxTokens), contextWindow: model.contextWindow,
    ceilingTokens: Math.floor(model.contextWindow * 0.6), requestByteLimit: model.inputLimits?.maxRequestBytes ?? null });
  return { admitted: admitted(budget), budget };
}

export class CodingContextRejected extends Error {
  readonly budget: z.infer<typeof codingContextEvidence>;
  constructor(budget: unknown) {
    super("The coding prompt exceeds the selected model's context budget"); this.name = "CodingContextRejected";
    this.budget = codingContextRefusal.parse(budget);
  }
}

export function requireCodingInput(input: unknown, model: ModelLimits, stage: "rendered" | "payload" = "rendered") {
  const result = codingInputBudget(input, model, stage);
  if (!result.admitted) throw new CodingContextRejected(result.budget);
}
