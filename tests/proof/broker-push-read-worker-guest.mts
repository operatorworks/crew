import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, readlink, rmdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { z } from "zod";
import type { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import type { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { brokerLaunchReceipt } from "../../src/service/job-broker-launch-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { pushReadPermission, pushReadPermissionTarget } from "../../src/service/job-publication-readback-contract.ts";
import { pushReadWorkerInput, pushReadWorkerOutput, pushReadWorkerOutputMatches } from "../../src/service/job-push-read-worker-contract.ts";
import { pushReadWorkerFrame } from "../../src/service/job-broker-wire.ts";
import { qualifyReadRemoval } from "./broker-read-removal-guest.mts";

async function repositoryDigest(root: string) {
  const entries: object[] = [];
  async function visit(path: string, relative: string) {
    const info = await lstat(path);
    entries.push({ relative, mode: info.mode, ...(info.isFile() ? { digest: createHash("sha256").update(await readFile(path)).digest("hex") } :
      info.isSymbolicLink() ? { link: await readlink(path) } : {}) });
    if (info.isDirectory()) for (const name of (await readdir(path)).sort()) await visit(join(path, name), relative + "/" + name);
  }
  await visit(root, ""); return canonicalDigest(entries);
}

/** Actual native read-only workers and SSH, with controlled permission metadata.
 * This does not qualify SQL claims, Root persistence or interrupted push recovery. */
export async function qualifyPushReadWorker(input: { lease: z.infer<typeof brokerWorkspaceLease>; processes: BrokerProcesses;
  worker: z.infer<typeof pushReadWorkerInput>; prior: z.infer<typeof pushReadWorkerInput>["permission"]["plan"]["target"] }) {
  const { lease, processes, worker, prior } = input, prefix = "/opt/crew-broker-scope", cgroupRoot = "/sys/fs/cgroup/crew-broker-fixture";
  const snapshot = await repositoryDigest(join(lease.root, "work/repository")), receipts: object[] = [], removals: object[] = [];
  assert.equal(worker.credentials.kind, "ssh"); if (worker.credentials.kind !== "ssh") assert.fail();
  for (const kind of ["verified", "unchanged", "conflict", "absent", "authentication", "transport"] as const) {
    const plan = { ...worker.permission.plan,
      ...(kind === "absent" ? { jobId: randomUUID() } : {}),
      ...(kind === "unchanged" ? { expectedOld: worker.permission.plan.target, target: prior } : {}),
      ...(kind === "conflict" ? { expectedOld: null, target: prior } : {}) };
    const permission = pushReadPermission.parse({ ...worker.permission, probeId: randomUUID(), plan,
      original: { ...worker.permission.original, jobId: plan.jobId } });
    const selected = pushReadWorkerInput.parse({ ...worker, permission, credentials: { ...worker.credentials,
      ...(kind === "authentication" ? { privateKey: "synthetic invalid selected key\n" } : {}),
      ...(kind === "transport" ? { knownHosts: "github.com ssh-ed25519 AAAA\n" } : {}) } });
    const attemptId = permission.probeId, nonce = randomBytes(32).toString("hex"), scope = join(cgroupRoot, `crew-attempt-${attemptId}`);
    const child = spawn(prefix + "/bin/job-broker-launch", [cgroupRoot, attemptId, "2000", "2000", prefix + "/bin/node",
      prefix + "/src/service/job-push-read-worker.ts", nonce, lease.root, String(lease.projectId), lease.rootInode, "read_only", String(process.pid)],
    { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {}); const closed = once(child, "close"); let diagnosticBytes = 0;
    child.stderr.on("data", bytes => { diagnosticBytes += bytes.length; assert.ok(diagnosticBytes <= 16384); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      const first = await lines.next(); assert.equal(first.done, false);
      const ready = brokerLaunchReceipt.parse(JSON.parse(first.value)); assert.equal(ready.pid, child.pid); assert.equal(ready.nonce, nonce);
      const handle = await processes.observeReady(ready, { lease, mode: "read_only" }); assert.equal(handle.attemptId, attemptId);
      // A controlled one-shot handoff, deliberately not an SQL claim.
      const handedAt = new Date().toISOString();
      child.stdin.write(nonce + "\n"); await pipeline(Readable.from(pushReadWorkerFrame(selected)), child.stdin);
      const [code, signal] = await closed; assert.equal(code, 0); assert.equal(signal, null);
      const death = await processes.proveDeath(handle);
      const path = join(lease.root, "output", attemptId, "result.json"), metadata = await lstat(path);
      assert.equal(metadata.mode & 0o7777, 0o400); assert.equal(metadata.uid, 2000); assert.equal(metadata.nlink, 1); assert.ok(metadata.size < 65536);
      const bytes = await readFile(path), output = pushReadWorkerOutput.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      assert.equal(pushReadWorkerOutputMatches(selected, output), true);
      assert.equal(output.observation.kind, kind === "authentication" || kind === "transport" ? "unavailable" : kind);
      if (kind === "authentication" || kind === "transport") {
        assert.equal(output.observation.kind, "unavailable"); if (output.observation.kind !== "unavailable") assert.fail();
        assert.equal(output.observation.reason, kind === "authentication" ? "authentication_unproven" : "transport_unproven");
      }
      assert.equal(await repositoryDigest(join(lease.root, "work/repository")), snapshot);
      const home = join(lease.root, "home", attemptId);
      for (const name of await readdir(home)) assert.equal((await readFile(join(home, name), "utf8")).includes(worker.credentials.privateKey), false);
      const receipt = { permission, handle, start: { ...pushReadPermissionTarget(permission), version: 1,
        installationId: permission.installationId, instanceId: permission.instanceId, nonce, readEpoch: permission.readEpoch,
        installationReadEpoch: permission.installationReadEpoch, claimedAt: handedAt },
        exit: { kind: "exit", code }, death, outputDigest: createHash("sha256").update(bytes).digest("hex"), observation: output.observation };
      receipts.push(receipt);
      if (kind === "verified") removals.push(await qualifyReadRemoval({ lease, processes, receipt: { version: 1, ...receipt } }));
    } finally {
      child.stdin.destroy(); child.kill("SIGKILL"); await closed;
      try { await writeFile(join(scope, "cgroup.kill"), "1"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      try { await rmdir(scope); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    }
  }
  return { receipts, removals };
}
