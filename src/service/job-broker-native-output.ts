import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";

const hold = () => new BrokerStateRefused("broker_recovery_required");
/** The caller first proves the whole native scope dead. All paths and bounds
 * are selected by Root; worker output cannot select a file or a descriptor. */
export async function readBrokerNativeOutput(input: { lease: z.infer<typeof brokerWorkspaceLease>; attemptId: string; maximumBytes: number; signal: AbortSignal; cleanupFailed(): void }) {
  const { lease, attemptId, maximumBytes, signal } = input;
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 8 * 1024 ** 2) throw hold();
  const handles: FileHandle[] = [];
  try {
    const root = await open(lease.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(root);
    const info = await root.stat({ bigint: true });
    if (info.uid !== 0n || (info.mode & 0o7777n) !== 0o700n || info.dev.toString() !== lease.device || info.ino.toString() !== lease.rootInode) throw hold();
    let parent = root;
    for (const name of ["output", attemptId]) {
      const child = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(child);
      const metadata = await child.stat({ bigint: true });
      if (metadata.uid !== BigInt(lease.credentialUid) || metadata.gid !== BigInt(lease.credentialGid) || metadata.dev.toString() !== lease.device || (metadata.mode & 0o7777n) !== 0o700n) throw hold();
      parent = child;
    }
    const file = await open(`/proc/self/fd/${parent.fd}/result.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); handles.push(file);
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(lease.credentialUid) || before.gid !== BigInt(lease.credentialGid) || before.nlink !== 1n ||
      (before.mode & 0o7777n) !== 0o400n || before.dev.toString() !== lease.device || before.size < 1n || before.size > BigInt(maximumBytes)) throw hold();
    const chunks: Buffer[] = []; let size = 0;
    for (;;) {
      signal.throwIfAborted(); const buffer = Buffer.alloc(65536), next = await file.read(buffer, 0, buffer.length, null);
      if (!next.bytesRead) break; size += next.bytesRead; if (size > Number(before.size)) throw hold(); chunks.push(buffer.subarray(0, next.bytesRead));
    }
    const after = await file.stat({ bigint: true });
    if (size !== Number(before.size) || after.nlink !== 1n || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.size !== before.size) throw hold();
    const bytes = Buffer.concat(chunks);
    return { bytes, digest: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    const results = await Promise.allSettled(handles.map(file => file.close()));
    if (results.some(result => result.status === "rejected")) { input.cleanupFailed(); throw hold(); }
  }
}
