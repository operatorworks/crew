import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { watch } from "node:fs";
import { chmod, link, lstat, mkdir, readFile, readdir, rm, statfs, symlink, unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerTarget } from "../../src/service/job-broker-contract.ts";
import { brokerPrivateRegistry } from "../../src/service/job-broker-history-contract.ts";
import { brokerArchiveReserve } from "../../src/service/job-broker-archive.ts";
import { syntheticBrokerHistory } from "../service/job-broker-history-fixture.ts";

/** Real Root filesystem/flock/process recovery; receipt/death/SQL eligibility
 * metadata is explicitly controlled. No original resource removal is exercised. */
export async function qualifyBrokerArchive(input: { root: string; node: string; binary: string; driver: string }) {
  assert.equal(process.getuid?.(), 0);
  const directory = input.root + "/archive-state", configPath = input.root + "/archive-config.json";
  await mkdir(directory, { mode: 0o700 });
  const { receipt } = syntheticBrokerHistory(), target = brokerTarget.strip().parse(receipt.attempt);
  const config = { ...receipt.identity, directory, create: false, archive: true };
  const identity = receipt.identity;
  const registry = brokerPrivateRegistry.parse({ ...identity, version: 2, revision: 0,
    jobs: [{ jobId: target.jobId, generation: target.generation, adoptionId: randomUUID(), phase: "quiesced" }],
    attempts: [receipt.attempt], retiring: [{ target, phase: { kind: "publishing", certificate: receipt.certificate,
      neverLaunched: receipt.neverLaunched, archiveDigest: canonicalDigest(receipt) } }] });
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await writeFile(directory + "/broker-instance.json", JSON.stringify(identity), { mode: 0o600 });
  await writeFile(directory + "/broker.json", JSON.stringify(registry), { mode: 0o600 });
  const tracked: Array<{ child: ReturnType<typeof spawn>; closed: Promise<void> }> = [];
  async function connect(location = { directory, configPath }) {
    const child = spawn(input.binary, [location.directory, input.node, input.driver, location.configPath], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    let error = ""; child.stderr?.on("data", bytes => { error += bytes.toString(); });
    const closed = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
    tracked.push({ child, closed }); assert.ok(child.stdout); assert.ok(child.stdin);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.deepEqual(await lines.next(), { value: '{"ready":true}', done: false }, error);
    return { child, closed, async call(action: string, value: unknown, extra?: unknown) {
      child.stdin?.write(JSON.stringify({ action, value, extra }) + "\n"); const line = await lines.next(); assert.equal(line.done, false, error);
      return z.union([z.strictObject({ result: z.unknown() }), z.strictObject({ code: z.string() })]).parse(JSON.parse(line.value));
    }, async kill() { child.kill("SIGKILL"); await closed; } };
  }
  const address = (namespace: string, id: string) => `${directory}/history/${namespace}/${id.slice(0, 2)}/${id}.json`;
  const receiptPath = address("receipts", target.operationId), operationPath = address("operations", target.operationId), physicalPath = address("physical", target.attemptId);
  const result = (value: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>["call"]>>) => {
    assert.ok("result" in value, JSON.stringify(value)); return value.result;
  };
  let manager: Awaited<ReturnType<typeof connect>> | null = null;
  try {
    manager = await connect();
    assert.deepEqual(await manager.call("archive-second", null), { code: "broker_recovery_required" });
    assert.deepEqual(await manager.call("archive-operation", "../broker.json"), { code: "invalid_input" });
    assert.equal(result(await manager.call("archive-operation", target.operationId)), null);
    assert.equal(result(await manager.call("archive-physical", target.attemptId)), null);
    const beforeMissing = await readFile(directory + "/broker.json");
    assert.deepEqual(await manager.call("archive-publish", { ...target, operationId: randomUUID() }), { code: "broker_recovery_required" });
    assert.deepEqual(await readFile(directory + "/broker.json"), beforeMissing);
    assert.deepEqual((await readdir(directory)).sort(), ["broker-instance.json", "broker.json"]);
    await manager.kill(); manager = null;

    // Observe the actual receipt rename, stop the real writer, and kill it
    // before publication has completed. No synthetic kill/publication receipt.
    await mkdir(receiptPath.slice(0, receiptPath.lastIndexOf("/")), { recursive: true, mode: 0o700 });
    manager = await connect();
    const observed = Promise.withResolvers<void>(), active = manager;
    const watcher = watch(receiptPath.slice(0, receiptPath.lastIndexOf("/")), (event, name) => {
      if (event === "rename" && name === target.operationId + ".json") {
        active.child.kill("SIGSTOP"); observed.resolve();
      }
    });
    const reply = manager.call("archive-publish", target).then(value => ({ kind: "reply", value }), () => ({ kind: "closed" }));
    try {
      await Promise.race([observed.promise, delay(10000).then(() => { throw new Error("Archive rename was not observed"); })]);
      for (let count = 0;; count++) {
        const processStat = await readFile(`/proc/${manager.child.pid}/stat`, "utf8");
        if (processStat.slice(processStat.lastIndexOf(")") + 2).startsWith("T ")) break;
        assert.ok(count < 100); await delay(5);
      }
      assert.equal(canonicalDigest(JSON.parse(await readFile(receiptPath, "utf8"))), canonicalDigest(receipt));
      await assert.rejects(lstat(physicalPath), error => error instanceof Error && "code" in error && error.code === "ENOENT");
      await manager.kill(); manager = null; assert.equal((await reply).kind, "closed");
    } finally { watcher.close(); }
    manager = await connect();
    const beforeReplay = await readFile(directory + "/broker.json");
    assert.deepEqual(result(await manager.call("archive-publish", target)), receipt);
    assert.deepEqual(await readFile(directory + "/broker.json"), beforeReplay, "Storage publication cannot evict or modify hot records");
    const expectedLookup = { receipt, alias: JSON.parse(await readFile(operationPath, "utf8")) };
    assert.deepEqual(result(await manager.call("archive-operation", target.operationId)), expectedLookup);
    assert.deepEqual(result(await manager.call("archive-physical", target.attemptId)), expectedLookup);
    const pins = await Promise.all([receiptPath, operationPath, physicalPath].map(async path => {
      const info = await lstat(path); assert.equal(info.uid, 0); assert.equal(info.gid, 0); assert.equal(info.mode & 0o7777, 0o400); assert.equal(info.nlink, 1);
      return info.ino;
    }));
    assert.deepEqual(result(await manager.call("archive-publish", target)), receipt);
    assert.deepEqual(await Promise.all([receiptPath, operationPath, physicalPath].map(async path => (await lstat(path)).ino)), pins);
    const unrelated = { jobId: randomUUID(), generation: 1 };
    assert.equal(result(await manager.call("adopt", { jobId: unrelated.jobId, previousGeneration: 0, adoptionId: randomUUID() })), 1);
    result(await manager.call("seal", unrelated));
    const beforeConcurrent = brokerPrivateRegistry.parse(result(await manager.call("private-snapshot", null)));
    const concurrent = z.strictObject({ publication: z.unknown(), writes: z.int().positive(), published: z.int().nonnegative() })
      .parse(result(await manager.call("archive-concurrent", target, unrelated)));
    assert.deepEqual(concurrent.publication, { kind: "published", evidenceDigest: receipt.evidenceDigest });
    assert.equal(concurrent.published, 64);
    const afterConcurrent = brokerPrivateRegistry.parse(result(await manager.call("private-snapshot", null)));
    assert.equal(afterConcurrent.revision - beforeConcurrent.revision, concurrent.writes);
    assert.deepEqual(afterConcurrent.attempts, beforeConcurrent.attempts); assert.deepEqual(afterConcurrent.retiring, beforeConcurrent.retiring);
    assert.deepEqual(await Promise.all([receiptPath, operationPath, physicalPath].map(async path => (await lstat(path)).ino)), pins);
    await manager.kill(); manager = null;

    const operationBytes = await readFile(operationPath), receiptBytes = await readFile(receiptPath), physicalBytes = await readFile(physicalPath);
    // Resume after a partial owned alias write without scanning any history.
    await unlink(physicalPath);
    const temporary = physicalPath.slice(0, physicalPath.lastIndexOf("/")) + `/.${target.attemptId}.next`;
    await writeFile(temporary, "partial", { mode: 0o600 });
    manager = await connect(); assert.deepEqual(result(await manager.call("archive-publish", target)), receipt);
    await assert.rejects(lstat(temporary), error => error instanceof Error && "code" in error && error.code === "ENOENT");
    assert.deepEqual(await readFile(physicalPath), physicalBytes); await manager.kill(); manager = null;

    async function replace(path: string, bytes: string | Buffer) { await chmod(path, 0o600); await writeFile(path, bytes); await chmod(path, 0o400); }
    for (const malformed of ["null", '{"version":1}']) {
      await replace(operationPath, malformed); manager = await connect();
      assert.deepEqual(await manager.call("archive-operation", target.operationId), { code: "broker_recovery_required" });
      assert.equal(await readFile(operationPath, "utf8"), malformed); await manager.kill(); manager = null;
      await replace(operationPath, operationBytes);
    }
    for (const malformed of ["null", "partial"]) {
      await replace(receiptPath, malformed); manager = await connect();
      assert.deepEqual(await manager.call("archive-operation", target.operationId), { code: "broker_recovery_required" });
      await manager.kill(); manager = null; await replace(receiptPath, receiptBytes);
    }
    await unlink(receiptPath); manager = await connect();
    assert.deepEqual(await manager.call("archive-physical", target.attemptId), { code: "broker_recovery_required" });
    await manager.kill(); manager = null; await writeFile(receiptPath, receiptBytes, { mode: 0o400 });

    const conflicting = JSON.stringify({ ...JSON.parse(operationBytes.toString()), archiveDigest: "0".repeat(64) });
    await replace(operationPath, conflicting); manager = await connect();
    assert.deepEqual(await manager.call("archive-publish", target), { code: "broker_recovery_required" });
    assert.equal(await readFile(operationPath, "utf8"), conflicting); await manager.kill(); manager = null;
    await replace(operationPath, operationBytes);
    await symlink(receiptPath, temporary); manager = await connect();
    assert.deepEqual(await manager.call("archive-publish", target), { code: "broker_recovery_required" });
    assert.ok((await lstat(temporary)).isSymbolicLink()); assert.deepEqual(await readFile(receiptPath), receiptBytes);
    await manager.kill(); manager = null; await unlink(temporary);
    await link(receiptPath, receiptPath + ".duplicate"); manager = await connect();
    assert.deepEqual(await manager.call("archive-operation", target.operationId), { code: "broker_recovery_required" });
    assert.equal((await lstat(receiptPath)).nlink, 2); await manager.kill(); manager = null; await unlink(receiptPath + ".duplicate");
    manager = await connect(); assert.deepEqual(result(await manager.call("archive-publish", target)), receipt);
    const limited = input.root + "/archive-capacity", limitedConfig = input.root + "/archive-capacity.json";
    await mkdir(limited, { mode: 0o700 });
    try {
      for (const limit of ["bytes", "inodes"]) {
        execFileSync("/bin/mount", ["-t", "tmpfs", "-o", limit === "bytes" ? "size=128m,nr_inodes=1024,mode=0700" : "size=512m,nr_inodes=32,mode=0700", "tmpfs", limited]);
        let peer: Awaited<ReturnType<typeof connect>> | null = null;
        try {
          await writeFile(limitedConfig, JSON.stringify({ ...config, directory: limited }), { mode: 0o600 });
          await writeFile(limited + "/broker-instance.json", JSON.stringify(identity), { mode: 0o600 });
          await writeFile(limited + "/broker.json", JSON.stringify(registry), { mode: 0o600 });
          peer = await connect({ directory: limited, configPath: limitedConfig });
          const free = await statfs(limited, { bigint: true });
          if (limit === "bytes") assert.ok(free.bavail * free.bsize < BigInt(brokerArchiveReserve.bytes));
          else { assert.ok(free.bavail * free.bsize > BigInt(brokerArchiveReserve.bytes)); assert.ok(free.ffree < BigInt(brokerArchiveReserve.inodes)); }
          const hot = await readFile(limited + "/broker.json");
          assert.deepEqual(await peer.call("archive-publish", target), { code: "broker_capacity" });
          assert.deepEqual(await readFile(limited + "/broker.json"), hot);
          assert.deepEqual((await readdir(limited)).sort(), ["broker-instance.json", "broker.json"]);
        } finally { await peer?.kill(); execFileSync("/bin/umount", [limited]); }
      }
    } finally { await rm(limited, { recursive: true, force: true }); await rm(limitedConfig, { force: true }); }
    return { actualRootArchiveStorage: true, actualSingletonKernelLock: true, secondInProcessWriterRefused: true, actualSigkillAfterReceiptBeforeAliases: true,
      offlineExactPublicationReplay: true, exactLookupAndIdempotentInodes: true, ownedPartialTemporaryRebuilt: true,
      missingMalformedAndNullReferencesHeld: true, conflictingFinalNeverOverwritten: true, unsafeTemporaryPreserved: true,
      hotRegistryNeverEvictedByStorage: true, noHistoryEnumeration: "static_source_check_required",
      actualFreeByteAndInodeLimitsPreservedHotIntent: true, ownedCapacityMountsRemoved: true,
      archivePublicationDuringRegistryReplacement: true,
      concurrentPublications: concurrent.published, concurrentRegistryCommits: concurrent.writes,
      originalResourceAndSqlEvidence: "controlled_metadata_only", originalRemovalEnabled: false };
  } finally {
    for (const peer of tracked) { peer.child.kill("SIGKILL"); await peer.closed; }
    await rm(directory, { recursive: true, force: true }); await unlink(configPath);
  }
}
