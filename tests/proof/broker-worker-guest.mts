import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, readFile, rmdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { brokerLaunchReceipt } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkerInput, brokerWorkerOutput, brokerWorkerOutputMatches } from "../../src/service/job-broker-worker-contract.ts";
import { brokerWorkerFrame } from "../../src/service/job-broker-wire.ts";
import { candidateManifest, candidateReceiptFromManifest } from "../../src/service/job-candidate-contract.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob, encodeGitCommit, gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { brokerRecipe, brokerTarget } from "../../src/service/job-broker-contract.ts";
import type { BrokerState } from "../../src/service/job-broker-state.ts";
import { brokerCredentialMaterial } from "../../src/service/job-broker-credential-contract.ts";
import { brokerSshReceiver } from "./broker-ssh-guest.mts";
import { qualifyPushReadWorker } from "./broker-push-read-worker-guest.mts";
import { pushReadWorkerInput } from "../../src/service/job-push-read-worker-contract.ts";
import { BrokerLaunchSeals } from "../../src/service/job-broker-launch-fence.ts";
import { qualifyOriginalPreparation } from "./broker-original-preparation-guest.mts";
import { qualifyArchivedOriginalSource } from "./broker-original-archive-guest.mts";

/** Metadata is controlled; the gated worker, candidate bytes, Git objects,
 * bundle and kernel death observations are actual. SSH stays on owned loopback;
 * SQL grants and production GitHub requests are not exercised. */
export async function qualifyBrokerWorker(leases: z.infer<typeof brokerWorkspaceLease>[], state: BrokerState) {
  assert.equal(process.getuid?.(), 0); assert.equal(leases.length, 2);
  const prefix = "/opt/crew-broker-scope", cgroupRoot = "/sys/fs/cgroup/crew-broker-fixture";
  const gitVersion = execFileSync("/usr/bin/git", ["--version"], { env: {}, encoding: "utf8" }).trim();
  const programs = { credentialHelper: prefix + "/bin/job-git-credential", hooksDirectory: prefix + "/hooks" };
  const processes = await BrokerProcesses.open({ cgroupRoot, credentialUid: 2000 });
  const registry = await state.snapshot();
  let actualDeathReceipts = 0;
  const readWorkerReceipts: object[] = [];
  const readerPhysicalRemovals: object[] = [];
  const originalPreparations: object[] = [];
  const archivedOriginals: object[] = [];
  let receiver: Awaited<ReturnType<typeof brokerSshReceiver>> | null = null;
  async function run(input: z.infer<typeof brokerWorkerInput>, lease: z.infer<typeof brokerWorkspaceLease>, body: Buffer, succeeds: boolean,
    qualify: { kind: "private" | "archive"; format: z.infer<typeof gitObjectFormat> } | null = null) {
    const attemptId = input.intent.attemptId, token = randomBytes(32).toString("hex"), scope = join(cgroupRoot, `crew-attempt-${attemptId}`);
    const target = brokerTarget.strip().parse(input.intent);
    const fence = new BrokerLaunchSeals().fence({ target: { kind: "original", target }, signal: new AbortController().signal });
    assert.equal((await state.reserve(input.intent, fence)).fresh, true);
    const child = spawn(prefix + "/bin/job-broker-launch", [cgroupRoot, attemptId, "2000", "2000", prefix + "/bin/node", prefix + "/src/service/job-broker-worker.ts", token,
      lease.root, String(lease.projectId), lease.rootInode, "mutation", String(process.pid)], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    const closed = once(child, "close"); let stderr = "";
    child.stderr.on("data", bytes => { stderr += bytes.toString(); assert.ok(stderr.length < 16384); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      const first = await Promise.race([lines.next(), delay(10000).then(() => { throw new Error("worker_ready_timeout"); })]);
      assert.equal(first.done, false, stderr); const ready = brokerLaunchReceipt.parse(JSON.parse(first.value)); assert.equal(ready.pid, child.pid);
      const handle = await processes.observeReady(ready, { lease, mode: "mutation" });
      await state.retainHandle(target, handle);
      // Controlled grant metadata: this proof qualifies the actual persisted
      // handoff and worker, not an SQL claim or journal admission.
      await state.spendGate(target, { kind: "claimed", receipt: { ...target, version: 1, installationId: registry.installationId,
        instanceId: registry.instanceId, nonce: token, catalogDigest: "f".repeat(64), claimedAt: new Date().toISOString() } });
      await state.openGate(target, child.stdin);
      await pipeline(Readable.from((async function* () { yield* brokerWorkerFrame(input, (async function* () {
        for (let start = 0; start < body.length; start += 3) yield body.subarray(start, start + 3);
      })()); })()), child.stdin);
      await closed; assert.equal(child.exitCode, succeeds ? 0 : 1, stderr + "\n" + (receiver?.diagnostics() ?? ""));
      const death = await processes.proveDeath(handle); actualDeathReceipts++;
      const resultPath = join(lease.root, "output", attemptId, "result.json");
      if (!succeeds) { await assert.rejects(readFile(resultPath), { code: "ENOENT" }); await state.recordDeath(target, death); return null; }
      const before = await lstat(resultPath); assert.equal(before.uid, 2000); assert.equal(before.mode & 0o7777, 0o400); assert.equal(before.nlink, 1);
      const bytes = await readFile(resultPath); assert.ok(bytes.length < 8 * 1024 ** 2);
      const output = brokerWorkerOutput.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      assert.equal(brokerWorkerOutputMatches(input, output), true);
      assert.equal(child.exitCode, 0);
      const completed = await state.complete(target, { result: output.result, exit: { kind: "exit", code: child.exitCode }, death,
        outputDigest: createHash("sha256").update(bytes).digest("hex"), worker: { version: 1, recipeDigest: output.recipeDigest,
          factsDigest: canonicalDigest(output.facts), facts: output.facts } });
      if (qualify?.kind === "private") originalPreparations.push(await qualifyOriginalPreparation({ lease, processes, state, attempt: completed, format: qualify.format }));
      if (qualify?.kind === "archive") archivedOriginals.push(await qualifyArchivedOriginalSource({ lease, processes, state, attempt: completed, format: qualify.format }));
      return output;
    } finally {
      child.stdin.destroy(); child.kill("SIGKILL"); await closed;
      try { await writeFile(join(scope, "cgroup.kill"), "1"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      try { await rmdir(scope); } catch (error) {
        if (!qualify || !(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
  }
  try {
    receiver = await brokerSshReceiver({ publicationWitness: true });
    for (const [index, format] of gitObjectFormat.options.entries()) {
      const lease = leases[index]; assert.ok(lease);
      await state.adopt({ jobId: lease.jobId, previousGeneration: 0, adoptionId: randomUUID() });
      const files = new Map([["binary", Buffer.from([0, 255, 1, 0, 10])], ["dir/run e\u0301 🪶.sh", Buffer.from("#!/bin/sh\nprintf exact\n")], ["link", Buffer.from("binary")]]);
      const tree = prepareCandidateTree({ format, entries: [...files].map(([path, bytes]) => ({
        ...(path === "link" ? { kind: "symlink", mode: "120000", target: "binary" } : { kind: "file", mode: path.endsWith(".sh") ? "100755" : "100644" }),
        path, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), gitBlob: encodeGitBlob({ format, bytes }).id,
      })) });
      const request = { jobId: lease.jobId, generation: 1, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(), bindingRevision: 1,
        parentTreeDigest: "a".repeat(64), parentGitTree: tree.gitTree, format, tracked: [], newPaths: [...files.keys()] };
      const manifest = candidateManifest.parse({ version: 1, request, requestDigest: canonicalDigest(request), installationId: randomUUID(), policyDigest: "b".repeat(64),
        leaseDigest: "c".repeat(64), selectionDigest: "d".repeat(64), entries: tree.entries, treeDigest: tree.treeDigest, gitTree: tree.gitTree,
        bytes: [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0), capturedAt: new Date().toISOString() });
      const author = { name: "Owned worker fixture", email: "fixture@example.invalid", unixSeconds: 1700000000 };
      const plan = { format, tree: tree.gitTree, parent: null, author, committer: author, message: "Exact frozen bytes e\u0301 🪶 without final newline" };
      function inputFor(recipeInput: unknown, kind: "candidate_commit" | "recipe", credentials: z.infer<typeof brokerCredentialMaterial> = { kind: "none" }) {
        const recipe = brokerRecipe.parse(recipeInput), operationId = recipe.kind === "fetch" || recipe.kind === "push" ? recipe.plan.operationId : randomUUID();
        const prepared = { version: 1, backend: "broker", kind: kind === "candidate_commit" ? "commit_candidate" : recipe.kind === "push" ? "push_commit" : recipe.kind === "export_bundle" ? "export_bundle" : "fetch_repository", descriptorDigest: "1".repeat(64),
          bindingRevision: 1, authorizationDigest: "2".repeat(64), workspaceLeaseDigest: canonicalDigest(lease), recipe };
        return brokerWorkerInput.parse({ version: 1, kind, ...(kind === "candidate_commit" ? { manifest } : {}), credentials, programs, maxBytes: lease.bytes,
          intent: { ownerId: "owned-worker-fixture", jobId: lease.jobId, generation: 1, operationId, attemptId: randomUUID(), backend: "broker", inputDigest: "3".repeat(64), preparedDigest: canonicalDigest(prepared), prepared } });
      }
      const body = Buffer.concat(manifest.entries.map(entry => { const bytes = files.get(entry.path); assert.ok(bytes); return bytes; }));
      const committed = await run(inputFor({ kind: "commit", candidate: candidateReceiptFromManifest(manifest), plan }, "candidate_commit"), lease, body, true, { kind: "private", format });
      assert.ok(committed?.facts.kind === "commit"); const expected = encodeGitCommit(plan); assert.deepEqual(committed.facts.commit, expected.id);
      const git = (...args: string[]) => execFileSync("/usr/bin/git", ["--no-replace-objects", `--git-dir=${lease.root}/work/repository`, "-c", `safe.directory=${lease.root}/work/repository`, ...args],
        { env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, maxBuffer: 1048576 });
      assert.deepEqual(git("cat-file", "commit", expected.id.hex), expected.bytes);
      for (const entry of manifest.entries) assert.deepEqual(git("cat-file", "blob", entry.gitBlob.hex), files.get(entry.path));
      const nextPlan = { ...plan, message: "must not be committed from corrupt bytes" }, corrupt = Buffer.from(body); corrupt[0] ^= 1;
      await run(inputFor({ kind: "commit", candidate: candidateReceiptFromManifest(manifest), plan: nextPlan }, "candidate_commit"), lease, corrupt, false);
      assert.throws(() => git("cat-file", "-e", encodeGitCommit(nextPlan).id.hex));
      const bundleId = randomUUID(), exported = await run(inputFor({ kind: "export_bundle", bundleId, tip: expected.id }, "recipe"), lease, Buffer.alloc(0), true);
      assert.ok(exported?.facts.kind === "export_bundle");
      const bundle = await readFile(join(lease.root, "work/repository", `crew-bundle-${bundleId}.bundle`));
      assert.equal(bundle.length, exported.facts.bundle.bytes); assert.equal(createHash("sha256").update(bundle).digest("hex"), exported.facts.bundle.digest);
      await receiver.seed(format, bundle, expected.id);
      const fetch = { kind: "fetch", plan: { jobId: lease.jobId, operationId: randomUUID(), repository: { host: "github.com", owner: "fixture", name: "repository" },
        transport: "ssh", branch: "main", ...(format === "sha256" ? { expected: expected.id } : {}) } };
      const selected = await receiver.load(fetch); assert.equal(selected.kind, "ssh");
      const fetched = await run(inputFor(fetch, "recipe", selected), lease, Buffer.alloc(0), true, { kind: "archive", format });
      assert.ok(fetched?.facts.kind === "fetch"); assert.deepEqual(fetched.facts.commit, expected.id);
      assert.deepEqual(fetched.facts.jobBranch,{ref:`refs/heads/codex/crew-${lease.jobId}`,tip:null});
      assert.ok(fetched.facts.sourceTree); assert.equal(fetched.facts.sourceTree.sourceId, fetch.plan.operationId); assert.deepEqual(fetched.facts.sourceTree.gitTree, tree.gitTree);
      assert.equal(fetched.facts.sourceTree.treeDigest, tree.treeDigest);
      const parentBytes = await readFile(join(lease.root, "work/repository", `crew-source-${fetched.facts.sourceTree.sourceId}.json`));
      assert.equal(createHash("sha256").update(parentBytes).digest("hex"), fetched.facts.sourceTree.manifestDigest);
      const parentSource = JSON.parse(parentBytes.toString("utf8")); assert.deepEqual(parentSource.entries, tree.entries);
      const descendant = { ...plan, parent: expected.id, message: "Owned authenticated SSH descendant" };
      const next = await run(inputFor({ kind: "commit", candidate: candidateReceiptFromManifest(manifest), plan: descendant }, "candidate_commit"), lease, body, true);
      assert.ok(next?.facts.kind === "commit");
      const push = { kind: "push", plan: { jobId: lease.jobId, operationId: randomUUID(), repository: fetch.plan.repository, transport: "ssh", expectedOld: null, target: next.facts.commit } };
      const pushedInput = inputFor(push, "recipe", await receiver.load(push)), beforePush = await receiver.receivePackInvocations();
      const barrier = await receiver.armPushBarrier(); let pushFinished = false;
      const pendingPush = run(pushedInput, lease, Buffer.alloc(0), true).finally(() => { pushFinished = true; });
      void pendingPush.catch(() => {});
      try {
        const mutation = await barrier.observed();
        assert.equal(mutation.target, next.facts.commit.hex); assert.equal(mutation.ref, `refs/heads/codex/crew-${lease.jobId}`);
        assert.equal(mutation.receivePackInvocations, beforePush + 1); assert.equal(pushFinished, false);
      } finally { await barrier.release(); }
      const pushed = await pendingPush;
      assert.ok(pushed?.facts.kind === "push");
      assert.equal(await receiver.branch(`refs/heads/codex/crew-${lease.jobId}`), next.facts.commit.hex);
      const now = Date.now();
      const { receipts: reads, removals } = await qualifyPushReadWorker({ lease, processes, prior: expected.id, worker: pushReadWorkerInput.parse({
        version: 1, credentials: await receiver.load(push), programs, maxBytes: lease.bytes, permission: {
          version: 1, kind: "push_readback", probeId: randomUUID(), ordinal: 1, original: brokerTarget.strip().parse(pushedInput.intent),
          originalEvidenceDigest: canonicalDigest({ controlled: true }), plan: push.plan, bindingRevision: 1,
          authorizationDigest: pushedInput.intent.prepared.authorizationDigest, workspaceLeaseDigest: canonicalDigest(lease),
          installationId: registry.installationId, instanceId: registry.instanceId, readEpoch: 1, installationReadEpoch: 1,
          reservedAt: new Date(now).toISOString(), claimBy: new Date(now + 150000).toISOString(), windowDeadline: new Date(now + 600000).toISOString() } }) });
      readWorkerReceipts.push(...reads); actualDeathReceipts += reads.length;
      readerPhysicalRemovals.push(...removals);
      assert.equal(await receiver.receivePackInvocations(), beforePush + 1, "Read-only probes cannot send another receive-pack request");
      const home = join(lease.root, "home", pushedInput.intent.attemptId);
      assert.ok((await readFile(join(home, "identity.pub"), "utf8")).startsWith("ssh-ed25519 "));
      for (const name of ["identity.pub", "known_hosts"]) assert.equal((await readFile(join(home, name), "utf8")).includes(receiver.privateKey), false);
      const stalePush = { ...push, plan: { ...push.plan, operationId: randomUUID() } };
      await run(inputFor(stalePush, "recipe", await receiver.load(stalePush)), lease, Buffer.alloc(0), false);
      assert.equal(await receiver.receivePackInvocations(), beforePush + 2, "The legacy pre-push guard refuses after receive-pack advertisement; that invocation must count");
      assert.equal(await receiver.branch(`refs/heads/codex/crew-${lease.jobId}`), next.facts.commit.hex);
      const noop = { kind: "push", plan: { ...push.plan, operationId: randomUUID(), expectedOld: next.facts.commit } };
      const unchanged = await run(inputFor(noop, "recipe", await receiver.load(noop)), lease, Buffer.alloc(0), true);
      assert.ok(unchanged?.facts.kind === "push");
      assert.equal(await receiver.branch(`refs/heads/codex/crew-${lease.jobId}`), next.facts.commit.hex);
      assert.equal(await receiver.receivePackInvocations(), beforePush + 3, "The counter detects receive-pack even when no ref changes");
    }
    assert.ok(receiver.authenticated() >= 6);
    return { privateWorker: "passed", gitVersion, actualNativeGatedWorkers: 16 + readWorkerReceipts.length, actualDeathReceipts, formats: ["sha1", "sha256"],
      separateReadOnlyWorkers: readWorkerReceipts.length, readOnlyRepositoryUnchanged: true, readWorkerReceipts, readerPhysicalRemovals, originalPreparations, archivedOriginals,
      postReceiveMutationBarriers: 2, receivePackInvocations: await receiver.receivePackInvocations(), noOpReceivePacksCounted: true, refusedReceivePacksCounted: true, readbacksSentNoReceivePack: true,
      exactFrozenBytesModesAndCommit: true, corruptBlobRefusedBeforeCommit: true, immutableBundleBytes: true,
      actualAuthenticatedSsh: true, onlySelectedKeyInMemoryAgent: true, mismatchedRemoteTipRefused: true,
      candidateMetadata: "controlled", sqlStartAndGitHubNetwork: "not_exercised" };
  } finally { try { await receiver?.close(); } finally { await processes.close(); } }
}
