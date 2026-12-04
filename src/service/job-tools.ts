import { z } from "zod";
import { workspaceToolRequest as codingToolRequest, type WorkspaceToolRequest as CodingToolRequest } from "@birbcrew/client/contract";
export { workspaceToolRequest as codingToolRequest, workspaceToolKind as codingToolKind, type WorkspaceToolRequest as CodingToolRequest } from "@birbcrew/client/contract";

const outcomeKind = z.enum([...codingToolRequest.options.map(option => option.shape.kind.value), "failed"]);
export function codingToolOutcome(input: unknown, expected: CodingToolRequest["kind"], containerExit: number) {
  const { kind } = z.object({ kind: outcomeKind }).parse(input);
  if (kind === "failed") {
    z.object({ code: z.string().min(1).max(128) }).parse(input);
    if (containerExit !== 1) throw new Error("Tool failure has no matching helper exit");
    return { isError: true };
  }
  if (kind !== expected || containerExit !== 0) throw new Error("Tool result does not match its attempt");
  if (kind !== "command") return { isError: false };
  const result = z.object({ exitCode: z.int().min(0).max(255).nullable(), signal: z.string().nullable(), timedOut: z.boolean() }).parse(input);
  return { isError: result.exitCode !== 0 || result.signal !== null || result.timedOut };
}
