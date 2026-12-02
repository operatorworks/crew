import { request } from "node:http";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RuntimeRefused } from "./job-runtime-state.ts";

const uuid = z.uuid();
export const workspaceLease = z.strictObject({ jobId: uuid, projectId: z.int().min(1000000).max(2147483647), phase: z.literal("ready"),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.int().min(1048576).max(5 * 1024 ** 3), inodes: z.int().min(8).max(1000000),
  poolUuid: uuid, device: z.string().regex(/^[1-9][0-9]{0,19}$/), root: z.string().startsWith("/") });
export const workspaceClientConfiguration = z.strictObject({ socket: z.string().startsWith("/"), poolPath: z.string().startsWith("/"), poolUuid: uuid,
  device: z.string(), policyDigest: z.string().regex(/^[a-f0-9]{64}$/), executionGid: z.int().min(1000), writableUid: z.int().min(65536), writableGid: z.int().min(65536) });
export type WorkspaceLease = z.infer<typeof workspaceLease>;
const hold = () => new RuntimeRefused("host_unqualified");

/** The execution account can request only a job UUID. It cannot set quotas,
 * choose host paths or project IDs, or gain the allocator's root authority. */
export class JobWorkspaces {
  readonly config: z.infer<typeof workspaceClientConfiguration>;
  constructor(input: unknown) { this.config = workspaceClientConfiguration.parse(input); }
  async allocate(input: string) {
    const jobId = uuid.parse(input), { config } = this;
    const parentPath = dirname(config.socket), parent = await lstat(parentPath), socket = await lstat(config.socket);
    if (!parent.isDirectory() || parent.uid !== 0 || parent.gid !== config.executionGid || (parent.mode & 0o7777) !== 0o750 || await realpath(parentPath) !== parentPath ||
        !socket.isSocket() || socket.uid !== 0 || socket.gid !== config.executionGid || (socket.mode & 0o7777) !== 0o660 || await realpath(config.socket) !== config.socket) throw hold();
    const value = await new Promise<WorkspaceLease>((resolve, reject) => {
      const operation = request({ socketPath: config.socket, path: `/v1/workspaces/${jobId}`, method: "POST", headers: { "content-type": "application/json", "content-length": 2, connection: "close" } }, response => {
        let size = 0; const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 4096) operation.destroy(hold()); else chunks.push(chunk); });
        response.once("error", () => reject(hold()));
        response.once("end", () => {
          if (response.statusCode !== 200) { reject(new RuntimeRefused(response.statusCode === 429 ? "runtime_capacity" : "host_unqualified")); return; }
          try { resolve(workspaceLease.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))); } catch { reject(hold()); }
        });
      });
      const timer = setTimeout(() => operation.destroy(hold()), 10000);
      operation.once("close", () => clearTimeout(timer)); operation.once("error", () => reject(hold())); operation.end("{}");
    });
    if (value.jobId !== jobId || value.poolUuid !== config.poolUuid || value.device !== config.device || value.policyDigest !== config.policyDigest || value.root !== join(config.poolPath, jobId)) throw hold();
    const root = await lstat(value.root);
    if (!root.isDirectory() || root.uid !== process.getuid?.() || root.gid !== config.executionGid || (root.mode & 0o7777) !== 0o700 || String(root.dev) !== value.device) throw hold();
    for (const name of ["workspace", "home", "cache"]) {
      const metadata = await lstat(join(value.root, name));
      if (!metadata.isDirectory() || metadata.uid !== config.writableUid || metadata.gid !== config.writableGid || String(metadata.dev) !== value.device) throw hold();
    }
    return value;
  }
}
