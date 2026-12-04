import { request } from "node:http";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RuntimeRefused } from "./job-runtime-state.ts";
import { workspaceSnapshotRequest, workspaceSnapshotReceipt } from "./job-workspace-snapshot-contract.ts";
import { candidateCaptureRequest } from "./job-candidate-contract.ts";
import { candidateAttempt, candidateServiceCoverage, candidateControlRequest, candidateControlServiceRequest, candidateCaptureServiceRequest } from "./job-candidate-lifecycle.ts";
import { canonicalDigest } from "./canonical-json.ts";

import { workspaceLease, brokerWorkspaceLease } from "./job-workspace-contract.ts";

const uuid = z.uuid();
export const workspaceClientConfiguration = z.strictObject({ socket: z.string().startsWith("/"), poolPath: z.string().startsWith("/"), poolUuid: uuid,
  device: z.string(), policyDigest: z.string().regex(/^[a-f0-9]{64}$/), executionGid: z.int().min(1000), writableUid: z.int().min(65536), writableGid: z.int().min(65536) });
const hold = () => new RuntimeRefused("host_unqualified");

/** The execution account can request only a job UUID. It cannot set quotas,
 * choose host paths or project IDs, or gain the allocator's root authority. */
export class JobWorkspaces {
  readonly config: z.infer<typeof workspaceClientConfiguration>;
  constructor(input: unknown) { this.config = workspaceClientConfiguration.parse(input); }
  private async call<T extends z.ZodType>(path: string, body: unknown, schema: T, timeoutMs = 10000): Promise<z.output<T>> {
    const { config } = this;
    const parentPath = dirname(config.socket), parent = await lstat(parentPath), socket = await lstat(config.socket);
    if (!parent.isDirectory() || parent.uid !== 0 || parent.gid !== config.executionGid || (parent.mode & 0o7777) !== 0o750 || await realpath(parentPath) !== parentPath ||
        !socket.isSocket() || socket.uid !== 0 || socket.gid !== config.executionGid || (socket.mode & 0o7777) !== 0o660 || await realpath(config.socket) !== config.socket) throw hold();
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new RuntimeRefused("runtime_conflict");
    return new Promise<z.output<T>>((resolve, reject) => {
      const operation = request({ socketPath: config.socket, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(encoded), connection: "close" } }, response => {
        let size = 0; const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 1024 * 1024) operation.destroy(hold()); else chunks.push(chunk); });
        response.once("error", () => reject(hold()));
        response.once("end", () => {
          if (response.statusCode !== 200) {
            try {
              const failure = z.strictObject({ code: z.string() }).parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
              const code = failure.code === "stale_generation" ? "stale_generation" : failure.code === "candidate_conflict" ? "runtime_conflict" :
                failure.code === "candidate_busy" ? "runtime_busy" : response.statusCode === 429 ? "runtime_capacity" : "host_unqualified";
              reject(new RuntimeRefused(code));
            } catch { reject(hold()); }
            return;
          }
          try { resolve(schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))))); } catch { reject(hold()); }
        });
      });
      const timer = setTimeout(() => operation.destroy(hold()), timeoutMs);
      operation.once("close", () => clearTimeout(timer)); operation.once("error", () => reject(hold())); operation.end(encoded);
    });
  }
  async controlCandidates(input: unknown) {
    const request = candidateControlRequest.parse(input);
    const call = candidateControlServiceRequest.parse({ version: 1, expectedPool: this.candidatePool(), input: request });
    const result = await this.call("/v1/candidate-control",call,candidateServiceCoverage,60000);
    if (result.identity.poolUuid !== this.config.poolUuid || result.identity.device !== this.config.device || result.identity.policyDigest !== this.config.policyDigest) throw hold();
    const target = request.action === "synchronize" ? request.authority : request.action === "adopt" ? request.adoption :
      request.action === "acknowledge" ? request.acknowledgment : request.scope;
    const authority = result.registry.authority;
    if (!authority || authority.jobId !== target.jobId) throw hold();
    if (request.action === "adopt") {
      if (authority.generation !== request.adoption.previousGeneration + 1 || authority.adoptionId !== request.adoption.adoptionId) throw hold();
    } else if (request.action === "acknowledge") {
      if (authority.generation < request.acknowledgment.generation) throw hold();
    } else {
      const generation = request.action === "synchronize" ? request.authority.generation :
        request.scope.generation;
      if (authority.generation !== generation) throw hold();
    }
    if (request.action === "synchronize" && authority.adoptionId !== request.authority.adoptionId) throw hold();
    if (request.action === "seal" && authority.phase !== "quiesced") throw hold();
    return result;
  }
  async captureSelected(input: unknown) {
    const request = candidateCaptureRequest.parse(input);
    const call = candidateCaptureServiceRequest.parse({ version: 1, expectedPool: this.candidatePool(), input: request });
    const attempt = await this.call("/v1/capture-candidate",call,candidateAttempt,60000);
    if (attempt.jobId !== request.jobId || attempt.generation !== request.generation || attempt.operationId !== request.operationId ||
        attempt.attemptId !== request.attemptId || attempt.candidateId !== request.candidateId || attempt.requestDigest !== canonicalDigest(request)) throw hold();
    return attempt;
  }
  private candidatePool() { return { poolUuid: this.config.poolUuid, device: this.config.device, policyDigest: this.config.policyDigest }; }
  async capture(input: unknown) {
    const value = workspaceSnapshotRequest.parse(input);
    const saved = await this.call(`/v1/workspaces/${value.jobId}/snapshots/${value.captureId}`, { generation: value.generation }, workspaceSnapshotReceipt, 45000);
    if (saved.jobId !== value.jobId || saved.generation !== value.generation || saved.captureId !== value.captureId || saved.allocatorPolicyDigest !== this.config.policyDigest) throw hold();
    return saved;
  }
  async allocateBroker(input: string) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    const jobId = uuid.parse(input), { config } = this;
    const value = await this.call(`/v1/broker-workspaces/${jobId}`, {}, brokerWorkspaceLease);
    if (value.jobId !== jobId || value.poolUuid !== config.poolUuid || value.device !== config.device || value.policyDigest !== config.policyDigest ||
      value.root !== join(config.poolPath, ".brokers", jobId)) throw hold();
    const metadata = await lstat(value.root, { bigint: true });
    if (!metadata.isDirectory() || metadata.uid !== 0n || (metadata.mode & 0o7777n) !== 0o700n || metadata.ino.toString() !== value.rootInode ||
      metadata.dev.toString() !== value.device || await realpath(value.root) !== value.root) throw hold();
    return value;
  }
  async allocate(input: string) {
    const uid = process.getuid?.(); if (uid === undefined) throw hold();
    return this.workspace(input, uid, "allocate");
  }
  async inspectForBroker(input: string, executionUid: number) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    return this.workspace(input, z.int().min(1000).max(60000).parse(executionUid), "inspect");
  }
  private async workspace(input: string, expectedUid: number, action: "allocate" | "inspect") {
    const jobId = uuid.parse(input), { config } = this;
    const value = await this.call(`/v1/workspaces/${jobId}${action === "inspect" ? "/inspect" : ""}`, {}, workspaceLease);
    if (value.jobId !== jobId || value.poolUuid !== config.poolUuid || value.device !== config.device || value.policyDigest !== config.policyDigest || value.root !== join(config.poolPath, jobId)) throw hold();
    const root = await lstat(value.root);
    if (!root.isDirectory() || root.uid !== expectedUid || root.gid !== config.executionGid || (root.mode & 0o7777) !== 0o700 || String(root.dev) !== value.device || await realpath(value.root) !== value.root) throw hold();
    for (const name of ["workspace", "home", "cache"]) {
      const metadata = await lstat(join(value.root, name));
      if (!metadata.isDirectory() || metadata.uid !== config.writableUid || metadata.gid !== config.writableGid || String(metadata.dev) !== value.device) throw hold();
    }
    return value;
  }
}
