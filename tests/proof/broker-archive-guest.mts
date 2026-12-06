import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { watch } from "node:fs";
import { chmod, link, lstat, mkdir, readFile, readdir, rm, statfs, symlink, unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerIntent, brokerPrepared, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { brokerPrivateRegistry } from "../../src/service/job-broker-history-contract.ts";
import { brokerArchiveReserve } from "../../src/service/job-broker-archive.ts";
import { syntheticBrokerHistory, syntheticAcknowledgedBrokerHistory } from "../service/job-broker-history-fixture.ts";

/** Real Root filesystem/flock/process recovery; receipt/death/SQL eligibility
 * metadata is explicitly controlled. No original resource removal is exercised. */
export async function qualifyBrokerArchive(input: { root: string; node: string; binary: string; driver: string; stateDriver: string }) {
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
  async function connect(location = { directory, configPath }, driver = input.driver) {
    const child = spawn(input.binary, [location.directory, input.node, driver, location.configPath], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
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
    await manager.kill(); manager = null;
    // Controlled post-eviction registry bytes, not physical removal evidence.
    // The production Root factory and all archive reads below are real.
    const coldRegistry = brokerPrivateRegistry.parse({ ...registry, jobs: [], attempts: [], retiring: [] });
    await writeFile(directory + "/broker.json", JSON.stringify(coldRegistry), { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({ ...config, rootHistory: true }), { mode: 0o600 });
    manager = await connect(undefined, input.stateDriver);
    const intent = brokerIntent.strip().parse(receipt.attempt), beforeFacts = await readFile(directory + "/broker.json");
    for (let index = 0; index < 2; index++) {
      assert.deepEqual(result(await manager.call("lookup", intent)), receipt.attempt);
      assert.deepEqual(result(await manager.call("reserve", intent, "cancelled")), { fresh: false, attempt: receipt.attempt });
      assert.deepEqual(result(await manager.call("status", target)), receipt.attempt);
      assert.deepEqual(result(await manager.call("target", target)), { kind: "archived", attempt: receipt.attempt, receipt });
      assert.deepEqual(result(await manager.call("ack", target, receipt.attempt.phase.resultDigest)), receipt.attempt);
      assert.deepEqual(await readFile(directory + "/broker.json"), beforeFacts);
    }
    assert.deepEqual(await manager.call("launch-check", target), { code: "stale_generation" });
    assert.deepEqual(await manager.call("handle", target, receipt.attempt.phase.handle), { code: "stale_generation" });
    assert.deepEqual(await manager.call("lookup", { ...intent, inputDigest: "0".repeat(64) }), { code: "broker_conflict" });
    const jobId = randomUUID();
    result(await manager.call("adopt", { jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    const recipe = receipt.attempt.prepared.recipe; if (recipe.kind !== "fetch") assert.fail();
    const fetchPlan = recipe.plan;
    function fresh(operationId: string = randomUUID(), attemptId: string = randomUUID()) {
      const prepared = brokerPrepared.parse({ ...receipt.attempt.prepared, recipe: { kind: "fetch", plan: { ...fetchPlan, jobId, operationId } } });
      return brokerIntent.parse({ ...intent, jobId, generation: 1, operationId, attemptId, prepared, preparedDigest: canonicalDigest(prepared) });
    }
    const missing = fresh(), beforeFreshMissing = await readFile(directory + "/broker.json");
    assert.equal(result(await manager.call("lookup", missing)), null);
    assert.deepEqual(await manager.call("reserve", missing, "cancelled"), { code: "broker_recovery_required" });
    assert.deepEqual(await manager.call("reserve", fresh(target.operationId)), { code: "broker_conflict" });
    assert.deepEqual(await manager.call("reserve", fresh(randomUUID(), target.attemptId)), { code: "broker_conflict" });
    assert.deepEqual(await readFile(directory + "/broker.json"), beforeFreshMissing);
    const hotIntent = fresh(target.attemptId);
    assert.equal(z.object({ fresh: z.boolean() }).parse(result(await manager.call("reserve", hotIntent))).fresh, true);
    assert.equal(z.object({ fresh: z.boolean() }).parse(result(await manager.call("reserve", fresh(randomUUID(), target.operationId)))).fresh, true);
    await unlink(receiptPath);
    const beforeBrokenLookup = await readFile(directory + "/broker.json");
    assert.deepEqual(await manager.call("lookup", intent), { code: "broker_recovery_required" });
    assert.deepEqual(await manager.call("launch-check", brokerTarget.strip().parse(hotIntent)), { result: null });
    assert.deepEqual(await readFile(directory + "/broker.json"), beforeBrokenLookup);
    await manager.kill(); manager = null;
    await writeFile(receiptPath, receiptBytes, { mode: 0o400 });
    const metadataDirectory = directory + "/settlement-state", metadataConfig = directory + "/settlement-config.json";
    await mkdir(metadataDirectory, { mode: 0o700 });
    await writeFile(metadataDirectory + "/broker-instance.json", JSON.stringify(identity), { mode: 0o600 });
    await writeFile(metadataConfig, JSON.stringify({ ...config, directory: metadataDirectory, rootHistory: true }), { mode: 0o600 });
    const publishing = registry.retiring[0]; assert.ok(publishing);
    for (const kind of ["retained", "removing", "absent", "publishing"]) {
      const retiring = kind === "retained" ? [] : [{ target, phase: kind === "removing" ? { kind, plan: receipt.certificate.plan } :
        kind === "absent" ? { kind, certificate: receipt.certificate } : publishing.phase }];
      const state = brokerPrivateRegistry.parse({ ...registry, retiring });
      await writeFile(metadataDirectory + "/broker.json", JSON.stringify(state), { mode: 0o600 });
      const current = await connect({ directory: metadataDirectory, configPath: metadataConfig }, input.stateDriver);
      try {
        const before = await readFile(metadataDirectory + "/broker.json");
        const expected = kind === "retained" ? { kind, attempt: receipt.attempt } : kind === "removing" ? { kind, attempt: receipt.attempt, plan: receipt.certificate.plan } :
          kind === "absent" ? { kind, attempt: receipt.attempt, certificate: receipt.certificate } : { kind, attempt: receipt.attempt, publication: publishing.phase };
        assert.deepEqual(result(await current.call("target", target)), expected);
        assert.deepEqual(await readFile(metadataDirectory + "/broker.json"), before);
      } finally { await current.kill(); }
    }
    // The certificate and SQL inspection are controlled metadata. State's
    // durable phases, archive writer, alias checks and final eviction are real.
    const original = syntheticAcknowledgedBrokerHistory(), originalTarget = brokerTarget.strip().parse(original.receipt.attempt);
    const publicationDirectory = directory + "/original-publication", publicationConfig = publicationDirectory + "/config.json";
    await mkdir(publicationDirectory, { mode: 0o700 });
    const initial = brokerPrivateRegistry.parse({ ...original.receipt.identity, version: 2, revision: 0,
      jobs: [{ jobId: originalTarget.jobId, generation: originalTarget.generation, adoptionId: randomUUID(), phase: "quiesced" }],
      attempts: [original.receipt.attempt], retiring: [] });
    await writeFile(publicationDirectory + "/broker-instance.json", JSON.stringify(original.receipt.identity), { mode: 0o600 });
    await writeFile(publicationDirectory + "/broker.json", JSON.stringify(initial), { mode: 0o600 });
    await writeFile(publicationConfig, JSON.stringify({ ...original.receipt.identity, directory: publicationDirectory, create: false, rootHistory: true }), { mode: 0o600 });
    let owner = await connect({ directory: publicationDirectory, configPath: publicationConfig }, input.stateDriver);
    const removing = { target: originalTarget, inspection: original.inspection, plan: original.receipt.certificate.plan };
    const absent = { target: originalTarget, certificate: original.receipt.certificate };
    const publish = { target: originalTarget, neverLaunched: original.receipt.neverLaunched };
    try {
      const unchanged = await readFile(publicationDirectory + "/broker.json");
      assert.deepEqual(await owner.call("original-absent", absent), { code: "broker_recovery_required" });
      assert.deepEqual(await owner.call("original-publish", publish), { code: "broker_recovery_required" });
      assert.deepEqual(await owner.call("original-removing", { ...removing,
        inspection: { kind: "held", target: originalTarget, reason: "not_acknowledged" } }), { code: "broker_recovery_required" });
      const { evidenceDigest: _oldPlanDigest, ...wrongPlan } = { ...removing.plan, terminalDigest: "0".repeat(64) };
      assert.deepEqual(await owner.call("original-removing", { ...removing,
        plan: { ...wrongPlan, evidenceDigest: canonicalDigest(wrongPlan) } }), { code: "broker_conflict" });
      assert.deepEqual(await readFile(publicationDirectory + "/broker.json"), unchanged);
      const removingSlot = result(await owner.call("original-removing", removing));
      assert.deepEqual(removingSlot, { target: originalTarget, phase: { kind: "removing", plan: removing.plan } });
      const removingBytes = await readFile(publicationDirectory + "/broker.json");
      assert.deepEqual(result(await owner.call("original-removing", removing)), removingSlot);
      assert.deepEqual(await readFile(publicationDirectory + "/broker.json"), removingBytes);
      assert.deepEqual(result(await owner.call("original-absent", absent)), { target: originalTarget, phase: { kind: "absent", certificate: absent.certificate } });
      const absentBytes = await readFile(publicationDirectory + "/broker.json");
      assert.deepEqual(result(await owner.call("original-absent", absent)), { target: originalTarget, phase: { kind: "absent", certificate: absent.certificate } });
      assert.deepEqual(await readFile(publicationDirectory + "/broker.json"), absentBytes);
      const badAlias = publicationDirectory + `/history/physical/${originalTarget.attemptId.slice(0, 2)}/${originalTarget.attemptId}.json`;
      await mkdir(badAlias.slice(0, badAlias.lastIndexOf("/")), { recursive: true, mode: 0o700 });
      await writeFile(badAlias, "null", { mode: 0o400 });
      assert.deepEqual(await owner.call("original-publish", publish), { code: "broker_recovery_required" });
      const pending = brokerPrivateRegistry.parse(result(await owner.call("private-snapshot", null)));
      assert.deepEqual(pending.attempts, initial.attempts); assert.equal(pending.retiring[0].phase.kind, "publishing");
      assert.equal(await readFile(badAlias, "utf8"), "null");
      const durable = pending.retiring[0];
      assert.deepEqual(durable, { target: originalTarget, phase: { kind: "publishing", certificate: absent.certificate,
        neverLaunched: publish.neverLaunched, archiveDigest: canonicalDigest(original.receipt) } });
      await owner.kill(); await unlink(badAlias);
      owner = await connect({ directory: publicationDirectory, configPath: publicationConfig }, input.stateDriver);
      assert.deepEqual(result(await owner.call("original-publish", publish)), original.receipt);
      const evicted = brokerPrivateRegistry.parse(result(await owner.call("private-snapshot", null)));
      assert.deepEqual(evicted.attempts, []); assert.deepEqual(evicted.retiring, []); assert.deepEqual(evicted.jobs, initial.jobs);
      const committed = await readFile(publicationDirectory + "/broker.json");
      assert.deepEqual(result(await owner.call("status", originalTarget)), original.receipt.attempt);
      assert.deepEqual(result(await owner.call("target", originalTarget)), { kind: "archived", attempt: original.receipt.attempt, receipt: original.receipt });
      assert.deepEqual(result(await owner.call("original-publish", publish)), original.receipt);
      assert.deepEqual(result(await owner.call("ack", originalTarget, original.receipt.attempt.phase.resultDigest)), original.receipt.attempt);
      assert.deepEqual(await readFile(publicationDirectory + "/broker.json"), committed);
      await owner.kill(); owner = await connect({ directory: publicationDirectory, configPath: publicationConfig }, input.stateDriver);
      const offline = await readFile(publicationDirectory + "/broker.json");
      assert.deepEqual(result(await owner.call("original-publish", publish)), original.receipt);
      assert.deepEqual(await readFile(publicationDirectory + "/broker.json"), offline);
    } finally { await owner.kill(); await rm(publicationDirectory, { recursive: true, force: true }); }
    for (const [missingPath, bytes] of [[operationPath, operationBytes], [physicalPath, physicalBytes]] satisfies Array<[string, Buffer]>) {
      await unlink(missingPath);
      await writeFile(directory + "/broker.json", JSON.stringify(coldRegistry), { mode: 0o600 });
      manager = await connect(undefined, input.stateDriver);
      const held = await readFile(directory + "/broker.json");
      assert.deepEqual(await manager.call("lookup", intent), { code: "broker_recovery_required" });
      assert.deepEqual(await manager.call("reserve", intent), { code: "broker_recovery_required" });
      assert.deepEqual(await readFile(directory + "/broker.json"), held);
      await manager.kill(); manager = null;
      // A partial closure belongs only to the exact still-hot publishing slot.
      await writeFile(directory + "/broker.json", JSON.stringify(registry), { mode: 0o600 });
      manager = await connect(undefined, input.stateDriver);
      const frozen = await readFile(directory + "/broker.json");
      assert.deepEqual(result(await manager.call("lookup", intent)), receipt.attempt);
      assert.deepEqual(result(await manager.call("reserve", intent)), { fresh: false, attempt: receipt.attempt });
      assert.deepEqual(await readFile(directory + "/broker.json"), frozen);
      await manager.kill(); manager = null;
      await writeFile(missingPath, bytes, { mode: 0o400 });
    }
    await writeFile(directory + "/broker.json", JSON.stringify(coldRegistry), { mode: 0o600 });
    await unlink(receiptPath); manager = await connect(undefined, input.stateDriver);
    const dangling = await readFile(directory + "/broker.json");
    assert.deepEqual(await manager.call("lookup", intent), { code: "broker_recovery_required" });
    assert.deepEqual(await readFile(directory + "/broker.json"), dangling);
    await manager.kill(); manager = null;
    await writeFile(receiptPath, receiptBytes, { mode: 0o400 });
    return { actualRootArchiveStorage: true, actualSingletonKernelLock: true, secondInProcessWriterRefused: true, actualSigkillAfterReceiptBeforeAliases: true,
      offlineExactPublicationReplay: true, exactLookupAndIdempotentInodes: true, ownedPartialTemporaryRebuilt: true,
      missingMalformedAndNullReferencesHeld: true, conflictingFinalNeverOverwritten: true, unsafeTemporaryPreserved: true,
      hotRegistryNeverEvictedByStorage: true, noHistoryEnumeration: "static_source_check_required",
      statePublication: { durableOriginalTransitions: true, exactAliasClosureBeforeEviction: true, publishingFailureRetainedHot: true,
        offlineResumeEvictedLast: true, exactReplayReadOnly: true, physicalAndSqlEvidence: "controlled" },
      actualFreeByteAndInodeLimitsPreservedHotIntent: true, ownedCapacityMountsRemoved: true,
      archivePublicationDuringRegistryReplacement: true,
      concurrentPublications: concurrent.published, concurrentRegistryCommits: concurrent.writes,
      concurrentRegistryWriter: "controlled_fixture_atomic_replacement",
      stateHistory: { actualRootOwnedArchive: true, exactOfflineReplay: true, readOnlyRevisionAndBytes: true,
        permanentOriginalIds: true, operationAndPhysicalNamespacesSeparate: true, evictedPartialClosureHeld: true,
        exactHotPublishingPartialClosureAllowed: true, danglingReceiptHeld: true, staleLaunchRefused: true, hotLaunchIndependentOfBrokenArchive: true,
        settlementStates: "all_five_read_only", retirementAndSqlMetadata: "controlled", evictionEnabled: false },
      originalResourceAndSqlEvidence: "controlled_metadata_only", originalRemovalEnabled: false };
  } finally {
    for (const peer of tracked) { peer.child.kill("SIGKILL"); await peer.closed; }
    await rm(directory, { recursive: true, force: true }); await unlink(configPath);
  }
}
