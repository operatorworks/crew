import { runCodexApplicationTurn, type CodexProfile } from "./codex.ts";
import type { TrustedNativeInput, TrustedNativeResult } from "./trusted-native-types.ts";

export function runTrustedCodex(input: TrustedNativeInput, profile: CodexProfile): Promise<TrustedNativeResult> {
  return runCodexApplicationTurn({
    threadId: input.threadId, runId: input.runId, text: input.text, context: input.context,
    binding: input.binding, checkpoint: input.checkpoint, signal: input.signal, tools: input.tools,
    dispatch: input.dispatch, withNativeWrite: input.withNativeWrite, beforeToolResults: input.beforeToolResults, onToolDelivered: input.onToolDelivered,
  }, profile);
}
