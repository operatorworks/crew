import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { codingSessionToolName, parseCodingProposal } from "./job-tool-catalog.ts";
import { systemEntrySchema } from "./pi-state.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { codingReferenceMessage, codingReferenceBytes } from "./pi-coding-references.ts";
import { codingEpisodeReference } from "./pi-coding-episode-reference.ts";
import { codingWatchReference } from "./pi-coding-watch-reference.ts";

export const codingCheckpointBytes = 2 * 1024 * 1024;
export const codingMessageLimit = 256;
export const codingOwnerTextBytes = 65536;
export const codingSessionPrefix = "crew-pi-coding-";
export const codingAcknowledgement = "CREW_PROPOSAL_ACK_WITHOUT_EFFECT";
export class CodingCapacityError extends Error {
  constructor(message="Coding checkpoint requires rollover") {super(message);this.name="CodingCapacityError";}
}
const resultLimit = (toolName: z.infer<typeof codingSessionToolName>) => toolName === "ask_owner" ? codingOwnerTextBytes : 32768;
const text = z.object({ type: z.literal("text"), text: z.string(), textSignature: z.string().optional() });
const thinking = z.object({ type: z.literal("thinking"), thinking: z.string(), thinkingSignature: z.string().optional(), redacted: z.boolean().optional() });
const call = z.looseObject({ type: z.literal("toolCall"), id: z.string().min(1).max(256), name: codingSessionToolName,
  arguments: z.record(z.string(), z.json()), argumentsError: z.never().optional() });
const tokens = z.number().finite().nonnegative();
const usage = z.looseObject({ input: tokens, output: tokens, cacheRead: tokens, cacheWrite: tokens, totalTokens: tokens,
  cost: z.looseObject({ input: tokens, output: tokens, cacheRead: tokens, cacheWrite: tokens, total: tokens }) });
const nativeAssistant = z.looseObject({ role: z.literal("assistant"), timestamp: z.number().finite(), api: z.string(), provider: z.string(), model: z.string(),
  content: z.array(z.union([text, thinking, call])).max(48), usage, stopReason: z.enum(["stop", "toolUse"]), thinkingLevel: z.enum(MODEL_THINKING_LEVELS) }) satisfies z.ZodType<AssistantMessage>;
export const codingUserMessage = z.looseObject({ role: z.literal("user"), timestamp: z.number().finite(), content: z.union([z.string(), z.array(text)]) }) satisfies z.ZodType<UserMessage>;
export const codingToolResult = z.strictObject({ role: z.literal("toolResult"), timestamp: z.number().finite(), toolName: codingSessionToolName, toolCallId: z.string().min(1).max(256),
  isError: z.boolean(), content: z.array(text).length(1) }) satisfies z.ZodType<ToolResultMessage>;
const system = systemEntrySchema(codingSessionToolName, text);
const message = z.union([system, codingUserMessage, nativeAssistant, codingToolResult, codingReferenceMessage, codingEpisodeReference,codingWatchReference]);
const slot = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proposed"), nativeCallId: z.string(), toolName: codingSessionToolName }),
  z.strictObject({ kind: z.literal("settled"), nativeCallId: z.string(), toolName: codingSessionToolName, result: codingToolResult }),
]);
const model = z.strictObject({ api: z.string(), provider: z.string(), id: z.string() });
const checkpointSchema = z.strictObject({
  version: z.literal(1), jobId: z.uuid(), episodeId: z.uuid(), sessionId: z.uuid(), model,
  ownerReceipts: z.array(z.strictObject({ commandId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) })).max(32),
  segmentIds: z.array(z.uuid()).max(128), messages: z.array(message).max(codingMessageLimit),
  pending: z.strictObject({ proposal: nativeAssistant, slots: z.array(slot).min(1).max(24) }).nullable(),
});
export type CodingCheckpoint = z.infer<typeof checkpointSchema>;
export type CodingNativeMessage = CodingCheckpoint["messages"][number];
export const codingCalls = (proposal: AssistantMessage) => proposal.content.filter(part => part.type === "toolCall");
export function parseCodingCheckpoint(input: unknown): CodingCheckpoint {
  if (Buffer.byteLength(JSON.stringify(input)) > codingCheckpointBytes) throw new CodingCapacityError();
  const state = checkpointSchema.parse(input);
  if (new Set(state.segmentIds).size !== state.segmentIds.length || new Set(state.ownerReceipts.map(receipt => receipt.commandId)).size !== state.ownerReceipts.length) throw new Error("Duplicate coding admission");
  // Native calls and their results must remain paired across every committed
  // model cycle. An unresolved proposal lives only in `pending`.
  const seen = new Set<string>(), references = new Set<string>(); let awaiting: ReturnType<typeof codingCalls> = [];
  for (const entry of state.messages) {
    if (entry.role === "custom") {
      const report = entry.details.report;
      const key = entry.customType + ":" + (entry.customType === "crew.linked-effect-result.v1" ? entry.details.report.operationId :
        entry.customType==="crew.pr-feedback.v1"?entry.details.report.cycleId:entry.details.report.sourceId);
      if (report.jobId !== state.jobId || report.episodeId !== state.episodeId || references.has(key)) throw new Error("Coding reference identity conflict");
      references.add(key);
    }
    if (entry.role === "system") continue;
    if (entry.role === "toolResult") {
      const expected = awaiting.shift();
      if (!expected || expected.id !== entry.toolCallId || expected.name !== entry.toolName || Buffer.byteLength(entry.content[0].text) > resultLimit(entry.toolName)) throw new Error("Unpaired coding result");
    } else {
      if (awaiting.length) throw new Error("Unsettled coding history");
      if (entry.role === "assistant") {
        if (entry.api !== state.model.api || entry.provider !== state.model.provider || entry.model !== state.model.id) throw new Error("Coding model changed");
        awaiting = codingCalls(entry);
        if ((entry.stopReason === "toolUse") !== Boolean(awaiting.length) || awaiting.length > 24) throw new Error("Invalid coding cycle");
        for (const proposed of awaiting) { parseCodingProposal({ name: proposed.name, arguments: proposed.arguments }); if (seen.has(proposed.id)) throw new Error("Duplicate coding call"); seen.add(proposed.id); }
      }
    }
  }
  if (awaiting.length) throw new Error("Unsettled coding history");
  if (state.pending) {
    const { proposal, slots } = state.pending, calls = codingCalls(proposal);
    if (proposal.api !== state.model.api || proposal.provider !== state.model.provider || proposal.model !== state.model.id || proposal.stopReason !== "toolUse" || calls.length !== slots.length) throw new Error("Invalid pending coding cycle");
    for (const [i, proposed] of calls.entries()) {
      parseCodingProposal({ name: proposed.name, arguments: proposed.arguments });
      if (seen.has(proposed.id)) throw new Error("Duplicate coding call"); seen.add(proposed.id);
      const saved = slots[i];
      if (saved.nativeCallId !== proposed.id || saved.toolName !== proposed.name) throw new Error("Coding slot changed");
      if (saved.kind === "settled" && (saved.result.toolCallId !== proposed.id || saved.result.toolName !== proposed.name || Buffer.byteLength(saved.result.content[0].text) > resultLimit(saved.result.toolName))) throw new Error("Coding result changed");
    }
  }
  return state;
}
export function createCodingCheckpoint(input: { jobId: string; episodeId: string; model: CodingCheckpoint["model"] }) {
  return parseCodingCheckpoint({ version: 1, ...input, sessionId: randomUUID(), ownerReceipts: [], segmentIds: [], messages: [], pending: null });
}
/** Flush only a fully settled batch. No model request occurs in this function. */
export function readyCodingCheckpoint(input: unknown) {
  const state = parseCodingCheckpoint(input);
  if (!state.pending) return state;
  const results = state.pending.slots.map(saved => { if (saved.kind !== "settled") throw new Error("Coding batch still awaits a result"); return saved.result; });
  return parseCodingCheckpoint({ ...state, messages: [...state.messages, state.pending.proposal, ...results], pending: null });
}
/** A named effect cannot start unless its bounded custom outcome can be saved.
 * Admission of later owner messages must preserve the same reserved headroom. */
export function requireCodingReferenceCapacity(input:unknown) {
  const ready=readyCodingCheckpoint(input);
  if(ready.messages.length>=codingMessageLimit || Buffer.byteLength(JSON.stringify(ready))+codingReferenceBytes+1>codingCheckpointBytes)throw new CodingCapacityError("Coding checkpoint requires rollover before a linked operation");
  return ready;
}
/** Called with the authoritative stored tool result, never an SDK acknowledgement. */
export function settleCodingTool(input: unknown, value: unknown) {
  const state = parseCodingCheckpoint(input), answer = codingToolResult.parse(value);
  if (!state.pending) throw new Error("Coding batch is not pending");
  let found = false;
  const slots = state.pending.slots.map(saved => {
    if (saved.nativeCallId !== answer.toolCallId) return saved;
    found = true;
    if (saved.toolName !== answer.toolName || (saved.kind === "settled" && !isDeepStrictEqual(saved.result, answer))) throw new Error("Coding result conflict");
    return { kind: "settled", nativeCallId: saved.nativeCallId, toolName: saved.toolName, result: answer } as const;
  });
  if (!found) throw new Error("Coding result has no native call");
  return parseCodingCheckpoint({ ...state, pending: { ...state.pending, slots } });
}
export function appendCodingOwnerMessage(input: unknown, value: unknown) {
  const state = readyCodingCheckpoint(input);
  const request = z.strictObject({ commandId: z.uuid(), text: z.string().min(1), timestamp: z.number().finite() }).parse(value);
  if (Buffer.byteLength(request.text) > codingOwnerTextBytes) throw new Error("Coding owner message exceeds its limit");
  const digest = canonicalDigest(request.text), previous = state.ownerReceipts.find(receipt => receipt.commandId === request.commandId);
  if (previous) { if (previous.digest !== digest) throw new Error("Coding owner message conflict"); return state; }
  if(state.ownerReceipts.length>=32 || state.messages.length>=codingMessageLimit)throw new CodingCapacityError();
  return parseCodingCheckpoint({ ...state, ownerReceipts: [...state.ownerReceipts, { commandId: request.commandId, digest }],
    messages: [...state.messages, { role: "user", content: request.text, timestamp: request.timestamp }] });
}

/** One immutable reference per owner-origin operation. Its actual SDK custom
 * message carries its own identity; it never adds an owner admission receipt. */
export function appendCodingReference(input: unknown, value: unknown) {
  const state = parseCodingCheckpoint(input), reference = codingReferenceMessage.parse(value), report = reference.details.report;
  if (report.jobId !== state.jobId || report.episodeId !== state.episodeId) throw new Error("Coding reference identity conflict");
  const prior = state.messages.find(message => message.role === "custom" && message.customType === "crew.linked-effect-result.v1" && message.details.report.operationId === report.operationId);
  if (prior) { if (!isDeepStrictEqual(prior, reference)) throw new Error("Coding reference delivery conflict"); return state; }
  const ready = readyCodingCheckpoint(state);
  if(ready.messages.length>=codingMessageLimit)throw new CodingCapacityError();
  return parseCodingCheckpoint({ ...ready, messages: [...ready.messages, reference] });
}

export function appendCodingWatchReference(input:unknown,value:unknown){
  const state=parseCodingCheckpoint(input),reference=codingWatchReference.parse(value),report=reference.details.report;
  if(report.jobId!==state.jobId || report.episodeId!==state.episodeId)throw new Error("Coding watch reference identity conflict");
  const prior=state.messages.find(message=>message.role==="custom" && message.customType==="crew.pr-feedback.v1" && message.details.report.cycleId===report.cycleId);
  if(prior){if(!isDeepStrictEqual(prior,reference))throw new Error("Coding watch reference delivery conflict");return state;}
  const ready=readyCodingCheckpoint(state);if(ready.messages.length>=codingMessageLimit)throw new CodingCapacityError();
  return parseCodingCheckpoint({...ready,messages:[...ready.messages,reference]});
}
