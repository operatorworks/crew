import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { brokerInventoryPolicy } from "../../src/service/job-broker-process-contract.ts";

/** Complete physical enumeration only. These owned empty test scopes have no
 * journal ownership and cannot qualify adoption or successful quiescence. */
export async function qualifyBrokerInventoryBound() {
  assert.equal(process.getuid?.(), 0);
  const root = "/sys/fs/cgroup/crew-broker-inventory-bound-fixture", paths: string[] = [];
  await mkdir(root, { mode: 0o700 });
  let processes: BrokerProcesses | null = null;
  try {
    processes = await BrokerProcesses.open({ cgroupRoot: root, credentialUid: 2000 });
    const fds = (await readdir("/proc/self/fd")).length;
    const identities = new Map<string, string>();
    for (let count = 0; count < brokerInventoryPolicy.scopes; count++) {
      const id = randomUUID(), path = join(root, "crew-attempt-" + id); await mkdir(path, { mode: 0o700 }); paths.push(path);
      identities.set(id, (await lstat(path, { bigint: true })).ino.toString());
    }
    const captured = await processes.inventory();
    assert.equal(captured.length, brokerInventoryPolicy.scopes);
    for (const entry of captured) {
      assert.equal(entry.cgroupInode, identities.get(entry.attemptId)); assert.equal(entry.populated, false); assert.deepEqual(entry.pids, []);
      identities.delete(entry.attemptId);
    }
    assert.equal(identities.size, 0); assert.equal((await readdir("/proc/self/fd")).length, fds);
    const extra = join(root, "crew-attempt-" + randomUUID()); await mkdir(extra, { mode: 0o700 }); paths.push(extra);
    await assert.rejects(processes.inventory(), /broker_process_unproven/);
    assert.equal((await readdir("/proc/self/fd")).length, fds);
    assert.ok((await lstat(extra)).isDirectory());
    return { exactKernelScopeCount: brokerInventoryPolicy.scopes, allNamedInodesCaptured: true,
      overflowRefusedWithoutPrefix: true, overflowObjectPreserved: true, allDescriptorsClosed: true,
      journalOwnershipQualified: false };
  } finally {
    try { await processes?.close(); }
    finally { for (const path of paths.reverse()) await rmdir(path); await rmdir(root); }
  }
}
