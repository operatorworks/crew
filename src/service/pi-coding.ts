import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { clampThinkingLevel, contentText } from "@earendil-works/pi-ai";
import { runPiWorker, type PiHost } from "./pi-launch.ts";
import { sdkSystemEntries, type PiProfile } from "./pi.ts";
import { codingSessionTools, parseCodingProposal } from "./job-tool-catalog.ts";
import { codingCalls, codingSessionPrefix, parseCodingCheckpoint, readyCodingCheckpoint } from "./pi-coding-state.ts";
import { piUsage } from "./usage-capture.ts";

/** Host side. Physical tools are reserved and settled separately through JobOperations. */
export async function runCodingPiSegment(input: { checkpoint: unknown; segmentId: string; signal: AbortSignal; onText?: (text: string) => void | Promise<void>; onWorkerStarted?: PiHost["onWorkerStarted"];onCodingInput?:PiHost["onCodingInput"] }, profile: PiProfile) {
  const prior = readyCodingCheckpoint(input.checkpoint), segmentId = z.uuid().parse(input.segmentId);
  if (prior.segmentIds.includes(segmentId)) throw new Error("Coding segment already committed");
  const model = { id: profile.model.id, api: profile.model.api, provider: profile.model.provider };
  if (!isDeepStrictEqual(prior.model, model) || !prior.messages.length) throw new Error("Coding model or initial history mismatch");
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(600000)]);
  const { result, observed, streamed, directory, delivered } = await runPiWorker({ kind: "coding", instructions: profile.instructions,
    input: { checkpoint: prior, segmentId } }, { profile, signal, modelRequests: 1, translatedText: true, onText: input.onText, onWorkerStarted: input.onWorkerStarted,onCodingInput:input.onCodingInput });
  const next = parseCodingCheckpoint(result);
  if (observed.length !== 1 || delivered.length) throw new Error("Coding model cycle mismatch");
  // Pi records the effective level after provider delivery. Models that cannot
  // disable reasoning clamp "off" to their lowest supported descriptor level.
  const observedMessage: unknown = JSON.parse(JSON.stringify({ ...observed[0], thinkingLevel: clampThinkingLevel(profile.model, "off") }));
  const assistant = next.pending?.proposal ?? next.messages.at(-1);
  const appended = next.messages.slice(prior.messages.length), systems = next.pending ? appended : appended.slice(0, -1);
  const sdkWritten = sdkSystemEntries({ instructions: profile.instructions, directory, sessionPrefix: codingSessionPrefix, tools: codingSessionTools });
  const checks = [
    ["job", next.jobId === prior.jobId], ["episode", next.episodeId === prior.episodeId], ["session", next.sessionId === prior.sessionId],
    ["model", isDeepStrictEqual(next.model, prior.model)], ["owner receipts", isDeepStrictEqual(next.ownerReceipts, prior.ownerReceipts)],
    ["segments", isDeepStrictEqual(next.segmentIds, [...prior.segmentIds, segmentId])],
    ["history prefix", isDeepStrictEqual(next.messages.slice(0, prior.messages.length), prior.messages)],
    ["model response", isDeepStrictEqual(assistant, observedMessage)],
    ["SDK system entries", systems.every(entry => entry.role === "system" && sdkWritten(entry))],
  ] as const;
  const mismatch = checks.find(([, valid]) => !valid);
  if (mismatch) throw new Error(`Coding worker changed authoritative history: ${mismatch[0]}`);
  const text = contentText(observed[0].content, "");
  if (text !== streamed) throw new Error("Coding stream differs from its final response");
  if (next.pending) {
    if (next.pending.slots.some(slot => slot.kind !== "proposed")) throw new Error("Coding worker fabricated a tool result");
    const proposals = codingCalls(next.pending.proposal).map(call => ({ nativeCallId: call.id, toolName: call.name, request: parseCodingProposal({ name: call.name, arguments: call.arguments }) }));
    return { kind: "proposed", checkpoint: next, proposals, text, usage: piUsage(observed) } as const;
  }
  if (observed[0].stopReason !== "stop" || !text) throw new Error("Coding turn did not complete");
  return { kind: "complete", checkpoint: next, text, usage: piUsage(observed) } as const;
}
