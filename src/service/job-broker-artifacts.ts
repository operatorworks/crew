import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { brokerArtifactDescriptor } from "./job-broker-artifact-contract.ts";
import { brokerWorkspaceLease } from "./job-workspace-contract.ts";

export class BrokerArtifactCleanupFailed extends Error {
  constructor() { super("broker_artifact_cleanup_unproven"); this.name = "BrokerArtifactCleanupFailed"; }
}
const hold = () => new Error("broker_artifact_unproven");

/** Only retained, ID-derived files are opened. No Git process, credential,
 * pathname supplied by a model, allocation or startup repair is involved. */
export async function* brokerArtifactBytes(input: { lease: z.infer<typeof brokerWorkspaceLease>; descriptor: z.infer<typeof brokerArtifactDescriptor>;
  signal: AbortSignal; ready(): void; verifyAuthority(): Promise<void>; verified(): void; cleanupFailed(): void }) {
  if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
  const { lease, descriptor, signal } = input, handles: FileHandle[] = [];
  try {
    signal.throwIfAborted();
    const root = await open(lease.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(root);
    const rootInfo = await root.stat({ bigint: true });
    if (rootInfo.uid !== 0n || rootInfo.gid !== 0n || (rootInfo.mode & 0o7777n) !== 0o700n || rootInfo.ino.toString() !== lease.rootInode || rootInfo.dev.toString() !== lease.device) throw hold();
    let parent = root;
    for (const name of ["work", "repository"]) {
      signal.throwIfAborted();
      const directory = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(directory);
      const info = await directory.stat({ bigint: true });
      if (info.uid !== BigInt(lease.credentialUid) || info.gid !== BigInt(lease.credentialGid) || info.dev.toString() !== lease.device || (info.mode & 0o7777n) !== 0o700n) throw hold();
      parent = directory;
    }
    const name = descriptor.kind === "bundle" ? `crew-bundle-${descriptor.operationId}.bundle` :
      descriptor.kind === "configuration" ? `crew-config-${descriptor.operationId}.json` : `crew-source-${descriptor.operationId}.json`;
    const file = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); handles.push(file);
    const before = await file.stat({ bigint: true }), mode = descriptor.kind === "bundle" ? 0o400n : 0o444n;
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(lease.credentialUid) || before.gid !== BigInt(lease.credentialGid) ||
        before.dev.toString() !== lease.device || before.size !== BigInt(descriptor.bytes) || (before.mode & 0o7777n) !== mode) throw hold();
    signal.throwIfAborted(); input.ready();
    const hash = createHash("sha256"); let bytes = 0;
    for (;;) {
      signal.throwIfAborted(); const buffer = Buffer.alloc(65536), part = await file.read(buffer, 0, buffer.length, null);
      if (!part.bytesRead) break;
      bytes += part.bytesRead; if (bytes > descriptor.bytes) throw hold();
      const chunk = buffer.subarray(0, part.bytesRead); hash.update(chunk); yield chunk;
    }
    const after = await file.stat({ bigint: true });
    if (bytes !== descriptor.bytes || hash.digest("hex") !== descriptor.digest || after.nlink !== before.nlink || after.uid !== before.uid || after.gid !== before.gid ||
        after.mode !== before.mode || after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) throw hold();
    signal.throwIfAborted(); await input.verifyAuthority(); signal.throwIfAborted();
  } finally {
    const closed = await Promise.allSettled(handles.map(file => file.close()));
    if (closed.some(result => result.status === "rejected")) { input.cleanupFailed(); throw new BrokerArtifactCleanupFailed(); }
  }
  // The terminal HTTP frame is permitted only after all pinned descriptors close.
  signal.throwIfAborted(); input.verified();
}
