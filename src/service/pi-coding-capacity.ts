import { codingCheckpointBytes, codingMessageLimit, codingToolResult, codingOwnerTextBytes, parseCodingCheckpoint } from "./pi-coding-state.ts";
import { nativeResultBytes } from "./job-native-results.ts";

export const codingCapacityCancellation = "Not dispatched: the complete proposed batch cannot fit its results. Propose a smaller batch.";
// Even an otherwise empty checkpoint cannot hold more complete worst-case
// answers than this. Wrappers and the actual proposal can only lower the bound.
export const maximumCodingOwnerAnswers = Math.floor(codingCheckpointBytes / Buffer.byteLength(JSON.stringify("\u0000".repeat(codingOwnerTextBytes))));

/** Reserve the actual proposal's complete closure before any operation starts.
 * Replacing every slot, including settled ones, makes the admission decision
 * stable while a batch is delivered. Owner answers always reserve their full
 * public limit; runtime results use their persisted representation's bound. */
export function planCodingSettlement(input: unknown) {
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
  if (fits(maximum)) return { kind: "admit" } as const;
  const cancelled = pending.slots.map(slot => slot.kind === "settled" ? slot.result : codingToolResult.parse({
    role: "toolResult", toolCallId: slot.nativeCallId, toolName: slot.toolName, timestamp: Number.MIN_SAFE_INTEGER,
    isError: true, content: [{ type: "text", text: codingCapacityCancellation }],
  }));
  return fits(cancelled) ? { kind: "cancel" } as const : { kind: "reject" } as const;
}
