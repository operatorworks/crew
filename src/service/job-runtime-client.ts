import { runtimeCheckoutDispatch, } from "./job-runtime-checkout-contract.ts";
import { runtimeQualificationDispatch } from "./job-qualification-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { request } from "node:http";
import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { workspaceSnapshotRequest, runtimeWorkspaceSnapshotReceipt } from "./job-workspace-snapshot-contract.ts";
import { RuntimeRefused, runtimeAdoption, runtimeDispatch, runtimeTarget, runtimeAcknowledgment, runtimeAttempt, runtimeRefusalCode, runtimeLinkedOperation, runtimeLinkedScope, runtimeProgress } from "./job-runtime-state.ts";
import { runtimeCoverage, runtimeAdoptionReply, runtimeAdoptionMatches, runtimeLifecycleReply, runtimeCoverageSettledFor, maximumRuntimeReplyBytes } from "./job-runtime-api-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { candidateServiceIdentity, candidateServiceCoverage, candidateProxyControl, candidateProxyCapture, candidateAttempt } from "./job-candidate-lifecycle.ts";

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
  inventory() { return this.call("inventory", {}, runtimeCoverage, 60000); }
  provisionCandidates(input: unknown) { return this.call("provision-candidates", z.strictObject({}).parse(input), candidateServiceIdentity, 60000); }
  candidateControl(input: unknown) { return this.call("candidate-control", candidateProxyControl.parse(input), candidateServiceCoverage, 60000); }
  candidateCapture(input: unknown) { return this.call("candidate-capture", candidateProxyCapture.parse(input), candidateAttempt, 180000); }
  async adopt(input: unknown) {
    const request = runtimeAdoption.parse(input), reply = await this.call("adopt", request, runtimeAdoptionReply, 60000);
    if (!runtimeAdoptionMatches(request, reply)) throw hold(); return reply.generation;
  }
  authorizeLinkedOperation(input: unknown) { return this.call("authorize-linked-operation", runtimeLinkedOperation.parse(input), runtimeLinkedOperation); }
  inspectLinkedScope(input: unknown) { return this.call("inspect-linked-scope", runtimeTarget.parse(input), runtimeLinkedScope); }
  captureWorkspace(input: unknown) { return this.call("capture-workspace", workspaceSnapshotRequest.parse(input), runtimeWorkspaceSnapshotReceipt, 45000); }
  dispatchCheckout(input: unknown) { return this.call("dispatch-checkout", runtimeCheckoutDispatch.parse(input), runtimeAttempt, 240000); }
  dispatchQualification(input: unknown) { return this.call("dispatch-qualification", runtimeQualificationDispatch.parse(input), runtimeAttempt, 240000); }
  dispatch(input: unknown) { return this.call("dispatch", runtimeDispatch.parse(input), runtimeAttempt); }
  status(input: unknown) { return this.call("status", runtimeTarget.parse(input), runtimeAttempt); }
  progress(input: unknown) { return this.call("progress", runtimeTarget.parse(input), runtimeProgress); }
  acknowledge(input: unknown) { return this.call("acknowledge", runtimeAcknowledgment.parse(input), runtimeAttempt); }
  async terminate(input: unknown) {
    const scope = effectScope.parse(input), reply = await this.call("terminate", scope, runtimeLifecycleReply, 180000);
    if (canonicalDigest(reply.scope) !== canonicalDigest(scope) || !runtimeCoverageSettledFor(reply.coverage, scope, false)) throw hold();
    return reply.coverage.registry.attempts.filter(attempt => attempt.jobId === scope.jobId);
  }
  async quiesce(input: unknown) {
    const scope = effectScope.parse(input), reply = await this.call("quiesce", scope, runtimeLifecycleReply, 60000);
    if (canonicalDigest(reply.scope) !== canonicalDigest(scope) || !runtimeCoverageSettledFor(reply.coverage, scope, true)) throw hold();
  }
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
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maximumRuntimeReplyBytes) operation.destroy(hold()); else chunks.push(chunk); });
        response.once("error", () => reject(hold()));
        response.once("aborted", () => reject(hold()));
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
