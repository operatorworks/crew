import { z } from "zod";

export const jobWatchBudgetResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reserved") }),
  z.strictObject({ kind: z.literal("held") }),
  z.strictObject({ kind: z.literal("exhausted"), reason: z.enum(["timed_out", "token_limit", "tool_limit", "push_limit"]) }),
]);
export const jobWatchScopeBudgetResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reserved") }),
  z.strictObject({ kind: z.literal("refused"), reason: z.enum(["timed_out", "token_limit", "tool_limit", "cancelled"]) }),
]);
export const jobWatchControls = z.strictObject({ version: z.literal(1), enabled: z.literal(true) });
