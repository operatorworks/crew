import { effectScope } from "./job-operation-contract.ts";
import { request } from "node:http";
import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { workspaceSnapshotRequest, runtimeWorkspaceSnapshotReceipt } from "./job-workspace-snapshot-contract.ts";
import { RuntimeRefused, runtimeAdoption, runtimeDispatch, runtimeTarget, runtimeAcknowledgment, runtimeAttempt, runtimeRefusalCode, runtimeLinkedOperation, runtimeLinkedScope, runtimeProgress } from "./job-runtime-state.ts";

export const runtimeClientConfiguration = z.strictObject({ socket: z.string().startsWith("/"), executionUid: z.int().min(1000), executionGid: z.int().min(1000), clientGid: z.int().min(1000) })
  .refine(value => value.clientGid !== value.executionGid);
const refused = z.strictObject({ code: runtimeRefusalCode });
const hold = () => new RuntimeRefused("runtime_recovery_required");

/** Workers receive access to this Unix API, never the Docker socket. A transport
 * error is an unknown reply. Callers reconcile the original persisted attempt;
 * this client performs no automatic retry of a mutation. */
export class JobRuntimeClient {
  readonly config: z.infer<typeof runtimeClientConfiguration>;
  constructor(input: unknown) { this.config = runtimeClientConfiguration.parse(input); }
  adopt(input: unknown) { return this.call("adopt", runtimeAdoption.parse(input), z.strictObject({ generation: z.int().positive() })).then(value => value.generation); }
  authorizeLinkedOperation(input: unknown) { return this.call("authorize-linked-operation", runtimeLinkedOperation.parse(input), runtimeLinkedOperation); }
  inspectLinkedScope(input: unknown) { return this.call("inspect-linked-scope", runtimeTarget.parse(input), runtimeLinkedScope); }
  captureWorkspace(input: unknown) { return this.call("capture-workspace", workspaceSnapshotRequest.parse(input), runtimeWorkspaceSnapshotReceipt, 45000); }
  dispatch(input: unknown) { return this.call("dispatch", runtimeDispatch.parse(input), runtimeAttempt); }
  status(input: unknown) { return this.call("status", runtimeTarget.parse(input), runtimeAttempt); }
  progress(input: unknown) { return this.call("progress", runtimeTarget.parse(input), runtimeProgress); }
  acknowledge(input: unknown) { return this.call("acknowledge", runtimeAcknowledgment.parse(input), runtimeAttempt); }
  terminate(input: unknown) { return this.call("terminate", effectScope.parse(input), z.strictObject({ attempts: z.array(runtimeAttempt), noDescendants: z.literal(true) })).then(value => value.attempts); }
  quiesce(input: unknown) { return this.call("quiesce", effectScope.parse(input), z.strictObject({})).then(() => {}); }
  private async call<T extends z.ZodType>(action: string, body: unknown, schema: T, timeoutMs = 15000): Promise<z.output<T>> {
    const { config } = this, parentPath = dirname(config.socket), parent = await lstat(parentPath), socket = await lstat(config.socket);
    if (!parent.isDirectory() || parent.uid !== config.executionUid || parent.gid !== config.clientGid || (parent.mode & 0o7777) !== 0o750 || await realpath(parentPath) !== parentPath ||
        !socket.isSocket() || socket.uid !== config.executionUid || socket.gid !== config.clientGid || (socket.mode & 0o7777) !== 0o660 || await realpath(config.socket) !== config.socket) throw hold();
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > 600000) throw new RuntimeRefused("runtime_conflict");
    return new Promise((resolve, reject) => {
      const operation = request({ socketPath: config.socket, method: "POST", path: `/v1/${action}`, headers: {
        "content-type": "application/json", "content-length": Buffer.byteLength(encoded), connection: "close",
      } }, response => {
        const chunks: Buffer[] = []; let size = 0;
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 256 * 1024) operation.destroy(hold()); else chunks.push(chunk); });
        response.once("error", () => reject(hold()));
        response.once("end", () => {
          try {
            const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
            if (response.statusCode !== 200) { const error = refused.safeParse(value); reject(error.success ? new RuntimeRefused(error.data.code) : hold()); return; }
            const result = schema.safeParse(value); if (!result.success) throw hold(); resolve(result.data);
          } catch { reject(hold()); }
        });
      });
      const timer = setTimeout(() => operation.destroy(hold()), timeoutMs);
      operation.once("close", () => clearTimeout(timer)); operation.once("error", () => reject(hold())); operation.end(encoded);
    });
  }
}
