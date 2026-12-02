import { z } from "zod";
import type { JobOperation } from "./job-operations.ts";

const path = z.string().min(1).max(1024).refine(value =>
  !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") &&
  (value === "." || value.split("/").every(part => part !== "" && part !== "." && part !== "..")), "Use a relative workspace path");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const body = z.string().refine(value => Buffer.byteLength(value) <= 256 * 1024, "File input exceeds 256 KiB");
const requests = {
  read: z.strictObject({ kind: z.literal("read"), path, offset: z.int().min(0).max(8 * 1024 * 1024).default(0), maxBytes: z.int().min(1).max(16384).default(16384), encoding: z.enum(["utf8", "base64"]).default("utf8") }),
  list: z.strictObject({ kind: z.literal("list"), path: path.default("."), limit: z.int().min(1).max(200).default(200) }),
  search: z.strictObject({ kind: z.literal("search"), path: path.default("."), text: z.string().min(1).max(256), limit: z.int().min(1).max(100).default(100) }),
  write: z.strictObject({ kind: z.literal("write"), path, text: body, expectedDigest: digest.nullable() }),
  patch: z.strictObject({ kind: z.literal("patch"), path, oldText: body.refine(value => value.length > 0), newText: body, expectedDigest: digest }),
  command: z.strictObject({ kind: z.literal("command"), cwd: path.default("."), command: z.string().min(1).refine(value => Buffer.byteLength(value) <= 32768 && !value.includes("\0")), purpose: z.enum(["inspect", "test", "build", "other"]), timeoutMs: z.int().min(1).max(600000).default(600000) }),
} satisfies Record<JobOperation["kind"], z.ZodObject>;
export const codingToolRequest = z.discriminatedUnion("kind", [requests.read, requests.list, requests.search, requests.write, requests.patch, requests.command]);
export type CodingToolRequest = z.infer<typeof codingToolRequest>;
export const codingToolKind = z.enum(codingToolRequest.options.map(option => option.shape.kind.value));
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
