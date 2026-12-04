import { createHash } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { codingToolRequests, codingToolRequest, questionCardSchema } from "@birbcrew/client/contract";
import { physicalBackend } from "./job-operation-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";

function workspaceTool<Kind extends keyof typeof codingToolRequests, const Name extends string, Schema extends z.ZodObject<z.ZodRawShape>>(
  kind: Kind, name: Name, request: Schema, description: string, capability: "workspace_read" | "workspace_write" | "workspace_command",
) {
  return { kind, name, description, request, arguments: request.omit({ kind: true }), family: "operation", backend: "runtime",
    capability, reconciliation: "container_receipt", reservation: "native_result", ownerLinkedRecovery: "same_scope" } as const;
}

export const workspaceToolCatalog = {
  read: workspaceTool("read", "read_file", codingToolRequests.read, "Read a bounded part of a workspace file. Returns its SHA-256 for guarded edits. Use base64 for binary files.", "workspace_read"),
  list: workspaceTool("list", "list_files", codingToolRequests.list, "List one workspace directory without following symbolic links.", "workspace_read"),
  search: workspaceTool("search", "search_files", codingToolRequests.search, "Search workspace text for a literal string. Symbolic links and Git internals are excluded. Results and work are bounded.", "workspace_read"),
  write: workspaceTool("write", "write_file", codingToolRequests.write, "Atomically write a workspace file. Supply its current SHA-256, or null to create a new file. Parent directories must exist.", "workspace_write"),
  patch: workspaceTool("patch", "patch_file", codingToolRequests.patch, "Replace exactly one matching text fragment in a workspace file, guarded by its current SHA-256.", "workspace_write"),
  command: workspaceTool("command", "run_command", codingToolRequests.command, "Run a shell command inside this job's isolated container. Mark test and build commands with their purpose. Output and execution time are bounded.", "workspace_command"),
} satisfies { [Kind in keyof typeof codingToolRequests]: { kind: Kind; request: typeof codingToolRequests[Kind] } };

const question = questionCardSchema.pick({ question: true });
export const jobToolCatalog = {
  ...workspaceToolCatalog,
  ask_owner: { kind: "ask_owner", name: "ask_owner", family: "interaction", reservation: "owner_answer",
    description: "Ask the owner a question. This ends the model cycle and waits for a durable owner answer before continuing.",
    arguments: question, request: question.extend({ kind: z.literal("ask_owner") }) },
} as const;

const workspaceTools = Object.values(workspaceToolCatalog);
export const codingToolName = z.enum(workspaceTools.map(tool => tool.name));
export const codingSessionToolName = z.enum(Object.values(jobToolCatalog).map(tool => tool.name));

export function codingToolNameFor(kind: keyof typeof workspaceToolCatalog) {
  return workspaceToolCatalog[kind].name;
}

export function parseCodingTool(input: unknown) {
  const call = z.strictObject({ name: codingToolName, arguments: z.unknown() }).parse(input);
  const tool = workspaceTools.find(tool => tool.name === call.name);
  if (!tool) throw new Error("Coding tool catalog is incomplete");
  return codingToolRequest.parse({ ...tool.arguments.parse(call.arguments), kind: tool.kind });
}

export function parseCodingProposal(input: unknown) {
  const call = z.strictObject({ name: codingSessionToolName, arguments: z.unknown() }).parse(input);
  if (call.name === "ask_owner") return jobToolCatalog.ask_owner.request.parse({ ...question.parse(call.arguments), kind: "ask_owner" });
  return parseCodingTool(call);
}

function definition(tool: typeof jobToolCatalog[keyof typeof jobToolCatalog]) {
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(tool.arguments, { io: "input" });
  return { name: tool.name, description: tool.description, parameters };
}

/** Inline schemas only. No ambient extensions, skills, or executable host callbacks. */
export const codingToolDefinitions = workspaceTools.map(definition);
export const codingSessionTools = Object.values(jobToolCatalog).map(definition);

export const jobOperationDescriptors = workspaceTools.map(tool => ({ kind: tool.kind, descriptor: {
  version: 1, name: tool.name, backend: tool.backend, capability: tool.capability, reconciliation: tool.reconciliation,
  reservation: tool.reservation, ownerLinkedRecovery: tool.ownerLinkedRecovery,
  requestSchemaDigest: canonicalDigest(z.toJSONSchema(tool.request, { io: "input" })),
} })).map(value => ({ ...value, descriptorDigest: canonicalDigest(value.descriptor) })).sort((a, b) => a.kind.localeCompare(b.kind));

export const operationBackend = physicalBackend;
export const operationCapability = z.enum(workspaceTools.map(tool => tool.capability));

export function jobOperationDescriptor(kind: keyof typeof workspaceToolCatalog) {
  const descriptor = jobOperationDescriptors.find(value => value.kind === kind);
  if (!descriptor) throw new Error("Operation descriptor is missing");
  return descriptor;
}

/** Migration and executable schemas must agree before admitting physical work. */
export async function jobToolCatalogMatches(db: PoolClient) {
  const { rows } = await db.query('SELECT kind, descriptor, descriptor_digest AS "descriptorDigest" FROM birbcrew_ts.job_operation_catalog ORDER BY kind');
  return canonicalDigest(rows) === canonicalDigest(jobOperationDescriptors);
}

export const physicalStartCatalogDigest = createHash("sha256").update(jobOperationDescriptors
  .toSorted((a,b) => Buffer.compare(Buffer.from(a.kind),Buffer.from(b.kind)))
  .map(value => `${value.kind}:${value.descriptorDigest}\n`).join("")).digest("hex");
