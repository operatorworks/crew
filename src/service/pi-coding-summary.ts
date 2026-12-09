import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { contentText } from "@earendil-works/pi-ai";
import { utf8Text } from "@birbcrew/client/contract";
import { runPiWorker, type PiHost } from "./pi-launch.ts";
import { piUsage } from "./usage-capture.ts";
import type { PiProfile } from "./pi.ts";
import { codingSummaryInput, codingSummaryInstructions } from "./pi-coding-summary-state.ts";
import { canonicalDigest } from "./canonical-json.ts";

const response = z.strictObject({ sourceId: z.uuid(), sourceDigest: z.string(), text: z.string().max(65536)
  .refine(value => value.isWellFormed() && Buffer.byteLength(value) <= 65536) });

/** One tool-free request through the same confined worker and host provider.
 * The journal supplies the immutable source; no owner receipt is fabricated. */
export async function runCodingSummary(input: { request: unknown; signal: AbortSignal; onWorkerStarted?: PiHost["onWorkerStarted"];onCodingInput?:PiHost["onCodingInput"] }, profile: PiProfile) {
  const request = codingSummaryInput.parse(input.request);
  if (!isDeepStrictEqual(request.model, { api: profile.model.api, provider: profile.model.provider, id: profile.model.id })) throw new Error("Coding summary model mismatch");
  const { result, observed, streamed, delivered } = await runPiWorker({ kind: "coding_summary", instructions: codingSummaryInstructions, input: request },
    { profile, signal: AbortSignal.any([input.signal, AbortSignal.timeout(600000)]), modelRequests: 1, translatedText: true, onWorkerStarted: input.onWorkerStarted,onCodingInput:input.onCodingInput });
  const reply = response.parse(result), assistant = observed[0];
  if (observed.length !== 1 || delivered.length || reply.sourceId !== request.sourceId || reply.sourceDigest !== request.sourceDigest ||
      assistant.api !== request.model.api || assistant.provider !== request.model.provider || assistant.model !== request.model.id ||
      reply.text !== contentText(assistant.content, "") || reply.text !== streamed) throw new Error("Coding summary response differs from the observed request");
  const accepted = assistant.stopReason === "stop" && (assistant.responseModel === undefined || assistant.responseModel === request.model.id) &&
    !assistant.content.some(part => part.type === "toolCall") && utf8Text(32768).min(1).safeParse(reply.text).success;
  return { kind: "summary_result", accepted, sourceId: request.sourceId, sourceDigest: request.sourceDigest, text: reply.text,
    responseDigest: canonicalDigest(JSON.parse(JSON.stringify(assistant))), usage: piUsage(observed) } as const;
}
