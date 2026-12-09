import { codingCheckpointBytes, codingMessageLimit, codingToolResult, codingOwnerTextBytes, parseCodingCheckpoint } from "./pi-coding-state.ts";
import { nativeResultBytes } from "./job-native-results.ts";
import { codingInputBudget } from "./pi-coding-context.ts";
import { codingEpisodeReferenceBytes } from "./pi-coding-episode-reference.ts";
import { codingSessionTools } from "./job-tool-catalog.ts";

export type CodingSettlementPolicy = { kind: "unqualified" } | {
  kind: "qualified"; instructions: string; model: Parameters<typeof codingInputBudget>[1];
};

export const codingCapacityCancellation = "Not dispatched: the complete proposed batch cannot fit its results. Propose a smaller batch.";
// Even an otherwise empty checkpoint cannot hold more complete worst-case
// answers than this. Wrappers and the actual proposal can only lower the bound.
export const maximumCodingOwnerAnswers = Math.floor(codingCheckpointBytes / Buffer.byteLength(JSON.stringify("\u0000".repeat(codingOwnerTextBytes))));

/** Reserve the actual proposal's complete closure before any operation starts.
 * Replacing every slot, including settled ones, makes the admission decision
 * stable while a batch is delivered. Owner answers always reserve their full
 * public limit; runtime results use their persisted representation's bound. */
export function planCodingSettlement(input: unknown, policy?: CodingSettlementPolicy) {
  const checkpoint = parseCodingCheckpoint(input), pending = checkpoint.pending;
  if (!pending) return { kind: "admit" } as const;
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const maximum = pending.slots.map(slot => {
    const message = codingToolResult.parse({ role: "toolResult", toolCallId: slot.nativeCallId, toolName: slot.toolName,
      timestamp: Number.MIN_SAFE_INTEGER, isError: true, content: [{ type: "text", text: "" }] });
    if (slot.toolName === "ask_owner") message.content[0].text = "\u0000".repeat(codingOwnerTextBytes);
    else {
      message.content[0].text = "x".repeat(Math.max(0, nativeResultBytes - bytes(message)));
      if (slot.kind === "settled" && bytes(slot.result) > bytes(message)) return slot.result;
    }
    return message;
  });
  const fits = (results: typeof maximum) => {
    const slots = pending.slots.map((slot, index) => ({ kind: "settled", nativeCallId: slot.nativeCallId, toolName: slot.toolName, result: results[index] }));
    return checkpoint.messages.length + 1 + results.length <= codingMessageLimit &&
      bytes({ ...checkpoint, pending: { proposal: pending.proposal, slots } }) < codingCheckpointBytes &&
      bytes({ ...checkpoint, messages: [...checkpoint.messages, pending.proposal, ...results], pending: null }) < codingCheckpointBytes;
  };
  const cancelled = pending.slots.map(slot => slot.kind === "settled" ? slot.result : codingToolResult.parse({
    role: "toolResult", toolCallId: slot.nativeCallId, toolName: slot.toolName, timestamp: Number.MIN_SAFE_INTEGER,
    isError: true, content: [{ type: "text", text: codingCapacityCancellation }],
  }));
  const cancellation = (reason: "checkpoint" | "answer_context") => fits(cancelled) ? { kind: "cancel", reason } as const : { kind: "reject", reason: "checkpoint" } as const;
  const questions = pending.slots.filter(slot => slot.toolName === "ask_owner").length;
  if (questions && policy) {
    if (policy.kind === "unqualified") return { kind: "reject", reason: "answer_context" } as const;
    // Charge the authoritative catalog twice for wire schemas and SDK tool
    // documentation, plus bounded SDK text. Native call argument objects become
    // JSON strings in OpenAI payloads, so charge that extra encoding explicitly.
    const envelope = { systemPrompt: policy.instructions, tools: codingSessionTools, toolDocumentation: codingSessionTools,
      sdkBoilerplate: "x".repeat(4096) };
    const fresh = codingInputBudget({ ...envelope, messages: [{ role: "user", content: "\u0001".repeat(codingOwnerTextBytes) }],
      summaryReference: "x".repeat(codingEpisodeReferenceBytes), checkpointMetadata: "x".repeat(4096) }, policy.model, "payload");
    if (!fresh.admitted) return { kind: "reject", reason: "answer_context" } as const;
    if (questions > 1) {
      const messages = [...checkpoint.messages, pending.proposal, ...maximum];
      const argumentEncodingBytes = messages.filter(message => message.role === "assistant").flatMap(message => message.content)
        .filter(part => part.type === "toolCall").reduce((total, call) => total + Math.max(0, bytes(JSON.stringify(call.arguments)) - bytes(call.arguments)), 0);
      const current = codingInputBudget({ ...envelope, messages, checkpointMetadata: { ownerReceipts: checkpoint.ownerReceipts, segmentIds: checkpoint.segmentIds },
        argumentEncoding: "x".repeat(argumentEncodingBytes) }, policy.model, "payload");
      if (!current.admitted) return cancellation("answer_context");
    }
  }
  return fits(maximum) ? { kind: "admit" } as const : cancellation("checkpoint");
}
