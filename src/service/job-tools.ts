import { z } from "zod";
import { codingToolRequests as requests, codingToolRequest, type CodingToolRequest } from "@birbcrew/client/contract";
export { codingToolRequest, codingToolKind, type CodingToolRequest } from "@birbcrew/client/contract";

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

const tools = {
  read_file: { schema: requests.read.omit({ kind: true }), kind: "read", description: "Read a bounded part of a workspace file. Returns its SHA-256 for guarded edits. Use base64 for binary files." },
  list_files: { schema: requests.list.omit({ kind: true }), kind: "list", description: "List one workspace directory without following symbolic links." },
  search_files: { schema: requests.search.omit({ kind: true }), kind: "search", description: "Search workspace text for a literal string. Symbolic links and Git internals are excluded. Results and work are bounded." },
  write_file: { schema: requests.write.omit({ kind: true }), kind: "write", description: "Atomically write a workspace file. Supply its current SHA-256, or null to create a new file. Parent directories must exist." },
  patch_file: { schema: requests.patch.omit({ kind: true }), kind: "patch", description: "Replace exactly one matching text fragment in a workspace file, guarded by its current SHA-256." },
  run_command: { schema: requests.command.omit({ kind: true }), kind: "command", description: "Run a shell command inside this job's isolated container. Mark test and build commands with their purpose. Output and execution time are bounded." },
} as const;
export const codingToolName = z.enum(["read_file", "list_files", "search_files", "write_file", "patch_file", "run_command"]);
export function codingToolNameFor(kind: CodingToolRequest["kind"]) {
  return codingToolName.parse(Object.entries(tools).find(([, tool]) => tool.kind === kind)?.[0]);
}
export function parseCodingTool(input: unknown): CodingToolRequest {
  const call = z.strictObject({ name: codingToolName, arguments: z.unknown() }).parse(input);
  const tool = tools[call.name];
  return codingToolRequest.parse({ ...tool.schema.parse(call.arguments), kind: tool.kind });
}
/** Inline schemas only. No ambient extensions, skills, or executable host callbacks. */
export const codingToolDefinitions = Object.entries(tools).map(([name, tool]) => {
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(tool.schema, { io: "input" });
  return { name, description: tool.description, parameters };
});
