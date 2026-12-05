import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { CandidateStorage, readCandidateBlob } from "../../src/service/job-candidate-storage.ts";
import { captureCandidate } from "../../src/service/job-candidates.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { materializeCandidate, verifyMaterializedCandidate } from "../../src/service/job-candidate-materialization.ts";
import { gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { gitObjectsFixture } from "./job-git-fixtures.ts";
import { candidateSourceBytes, consumeCandidateStream } from "../../src/service/job-candidate-stream.ts";

async function removeOwned(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isDirectory()) { await chmod(path, 0o700); for (const child of await readdir(path)) await removeOwned(join(path, child)); }
  await rm(path, { force: true, recursive: metadata.isDirectory() });
}
async function fixture(t: TestContext, format: typeof gitObjectFormat.options[number] = "sha1", replacement?: Map<string, Buffer>) {
  const root = await mkdtemp(join(tmpdir(), "crew-candidate-materialize-")); t.after(() => removeOwned(root));
  const workspace = join(root, "workspace"), stage = join(root, "source");
  await mkdir(workspace); await mkdir(join(workspace, "nested")); await mkdir(stage, { mode: 0o700 });
  const bodies = replacement ?? new Map([["binary", Buffer.alloc(128 * 1024, 0xab)], ["nested/run.sh", Buffer.from("#!/bin/sh\nprintf exact\\n\n")],
    ["nested/empty", Buffer.alloc(0)], ["e\u0301 🪶", Buffer.from("\ufeffe\u0301 🪶\n")], ["link", Buffer.from("nested/run.sh")]]);
  for (const [path, bytes] of bodies) {
    await mkdir(dirname(join(workspace, path)), { recursive: true });
    if (path === "link") await symlink(bytes.toString(), join(workspace, path));
    else { await writeFile(join(workspace, path), bytes); if (path.endsWith(".sh")) await chmod(join(workspace, path), 0o775); }
  }
  const parent = prepareCandidateTree({ format, entries: [] }), jobId = randomUUID(), device = String((await lstat(root)).dev);
  // Selection authority and quota are controlled here; bytes are actually
  // captured by production storage, then read from its retained objects.
  const storage = await CandidateStorage.open({ installationId: randomUUID(), lease: { jobId, root, device, projectId: 1000000, phase: "ready",
    policyDigest: "a".repeat(64), bytes: 16 * 1024 ** 2, inodes: 2048, poolUuid: randomUUID() },
    policy: { version: 1, maxBytes: 8 * 1024 ** 2, maxCandidates: 4, reserveBytes: 64 * 1024 ** 2 } });
  let receipt;
  try { receipt = await captureCandidate(storage, { jobId, generation: 1, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(),
    bindingRevision: 1, format, parentTreeDigest: parent.treeDigest, parentGitTree: parent.gitTree, tracked: [...bodies.keys()], newPaths: [] }); }
  finally { await storage.close(); }
  const manifest = candidateManifest.parse(JSON.parse(await readFile(join(root, "candidates", receipt.candidateId + ".json"), "utf8")));
  const source = { manifest, async *blobs() {
    for (const entry of manifest.entries) {
      const file = await open(join(root, "candidates/objects", entry.digest), "r");
      try { yield* readCandidateBlob({ file, uid: process.getuid?.() ?? -1, device, digest: entry.digest, bytes: entry.bytes, format }); }
      finally { await file.close(); }
    }
  } };
  const config = { directory: stage, device };
  return { root, workspace, stage, bodies, receipt, source, config };
}

async function sourceWire(source: Parameters<typeof candidateSourceBytes>[0], signal: AbortSignal) {
  const chunks: Uint8Array[] = []; for await (const bytes of candidateSourceBytes(source,signal)) chunks.push(bytes);
  return Buffer.concat(chunks);
}

for (const chunkSize of [1, 7, 65536]) test(`candidate transport with ${chunkSize}-byte chunks materializes the exact retained source`, async t => {
  const f = await fixture(t), signal = AbortSignal.timeout(15000);
  const wire = await sourceWire(f.source, signal);
  let closed = false;
  const bytes = (async function* () {
    try { for (let offset = 0; offset < wire.length; offset += chunkSize) yield wire.subarray(offset, offset + chunkSize); }
    finally { closed = true; }
  })();
  await writeFile(join(f.workspace, "binary"), "Changes must not become the test source");
  const receipt = await consumeCandidateStream({ bytes, receipt: f.receipt, signal,
    run: source => materializeCandidate({ source, receipt: f.receipt, configuration: f.config, signal }) });
  assert.equal(closed,true); assert.deepEqual(receipt.candidate,f.receipt);
  await verifyMaterializedCandidate({ receipt, manifest: f.source.manifest, configuration: f.config, signal });
  assert.deepEqual(await readFile(join(f.stage,"binary")),f.bodies.get("binary"));
});

for (const corruption of ["length", "manifest", "identity", "truncated", "extra", "blob", "unconsumed"] as const) test(`candidate transport refuses ${corruption} before qualification`, async t => {
  const f = await fixture(t), signal = AbortSignal.timeout(10000), original = await sourceWire(f.source,signal);
  let wire = Buffer.from(original), receipt = f.receipt, closed = false;
  if (corruption === "length") wire.writeUInt32BE(32 * 1024 ** 2 + 1);
  if (corruption === "manifest") wire[4] = 0xff;
  if (corruption === "identity") receipt = { ...receipt, candidateId: randomUUID() };
  if (corruption === "truncated") wire = wire.subarray(0,-1);
  if (corruption === "extra") wire = Buffer.concat([wire,Buffer.from("extra")]);
  if (corruption === "blob") wire[wire.length-1] ^= 1;
  const bytes = (async function* () { try { yield wire; } finally { closed = true; } })();
  await assert.rejects(consumeCandidateStream({ bytes, receipt, signal, run: source => corruption === "unconsumed" ? Promise.resolve(null) :
    materializeCandidate({ source, receipt, configuration: f.config, signal }) }));
  assert.equal(closed,true);
});

for (const format of gitObjectFormat.options) test(`${format} materialization uses frozen bytes and independently matches the exact Git tree`, async t => {
  const f = await fixture(t, format), { git } = await gitObjectsFixture(t, format);
  await writeFile(join(f.workspace, "binary"), "Changed after capture"); await unlink(join(f.workspace, "nested/run.sh"));
  const materialized = await materializeCandidate({ receipt: f.receipt, source: f.source, configuration: f.config, signal: AbortSignal.timeout(10000) });
  assert.equal(JSON.stringify(materialized).includes(f.root), false);
  assert.equal((await lstat(f.stage)).mode & 0o7777, 0o555);
  assert.equal((await lstat(join(f.stage, "nested"))).mode & 0o7777, 0o555);
  for (const [path, bytes] of f.bodies) {
    assert.deepEqual(path === "link" ? Buffer.from(await readlink(join(f.stage, path))) : await readFile(join(f.stage, path)), bytes);
    if (path !== "link") assert.equal((await lstat(join(f.stage, path))).mode & 0o7777, path.endsWith(".sh") ? 0o555 : 0o444);
  }
  git([`--work-tree=${f.stage}`, "-c", "core.bare=false", "-c", "core.fileMode=true", "add", "--all"]);
  assert.equal(git(["write-tree"]).toString().trim(), f.receipt.gitTree.hex);
  assert.deepEqual(await verifyMaterializedCandidate({ receipt: materialized, manifest: f.source.manifest, configuration: f.config, signal: AbortSignal.timeout(10000) }), materialized);
});

for (const mutation of ["bytes", "restored", "extra", "mode", "link", "root"] as const) test(`qualification rejects ${mutation} mutation of materialized source`, async t => {
  const f = await fixture(t), materialized = await materializeCandidate({ receipt: f.receipt, source: f.source, configuration: f.config, signal: AbortSignal.timeout(10000) });
  if (mutation === "bytes" || mutation === "restored") {
    const original = await readFile(join(f.stage, "binary"));
    await chmod(join(f.stage, "binary"), 0o600); await writeFile(join(f.stage, "binary"), Buffer.alloc(original.length, 0xac));
    if (mutation === "restored") await writeFile(join(f.stage, "binary"), original);
    await chmod(join(f.stage, "binary"), 0o444);
  } else if (mutation === "mode") await chmod(join(f.stage, "binary"), 0o644);
  else if (mutation === "root") { await rename(f.stage, join(f.root, "original-source")); await mkdir(f.stage, { mode: 0o555 }); }
  else {
    await chmod(f.stage, 0o700);
    if (mutation === "extra") await writeFile(join(f.stage, "extra"), "Unselected bytes");
    else { await unlink(join(f.stage, "link")); await symlink("binary", join(f.stage, "link")); }
    await chmod(f.stage, 0o555);
  }
  await assert.rejects(verifyMaterializedCandidate({ receipt: materialized, manifest: f.source.manifest, configuration: f.config, signal: AbortSignal.timeout(10000) }));
});

for (const failure of ["digest", "short", "extra", "abort"] as const) test(`${failure} source stream cannot produce a materialization receipt and is joined`, async t => {
  const f = await fixture(t), cancellation = new AbortController(); let joined = false;
  const source = { manifest: f.source.manifest, async *blobs() {
    try {
      let first = true;
      for await (const bytes of f.source.blobs()) {
        if (failure === "short") return;
        const chunk = Buffer.from(bytes); if (failure === "digest" && first) chunk[0] ^= 1;
        yield chunk; if (failure === "abort") cancellation.abort(); first = false;
      }
      if (failure === "extra") yield Buffer.from("extra");
    } finally { joined = true; }
  } };
  await assert.rejects(materializeCandidate({ receipt: f.receipt, source, configuration: f.config, signal: cancellation.signal }));
  assert.equal(joined, true); assert.equal((await lstat(f.stage)).mode & 0o7777, 0o700);
});

test("occupied or mismatched candidate destinations remain unchanged", async t => {
  const f = await fixture(t); await writeFile(join(f.stage, "owner-work"), "Preserve this");
  await assert.rejects(materializeCandidate({ receipt: f.receipt, source: f.source, configuration: f.config, signal: AbortSignal.timeout(10000) }));
  assert.deepEqual(await readdir(f.stage), ["owner-work"]); assert.equal(await readFile(join(f.stage, "owner-work"), "utf8"), "Preserve this");
  await unlink(join(f.stage, "owner-work"));
  await assert.rejects(materializeCandidate({ receipt: { ...f.receipt, candidateId: randomUUID() }, source: f.source, configuration: f.config, signal: AbortSignal.timeout(10000) }));
  assert.deepEqual(await readdir(f.stage), []);
});

test("materializing and verifying many directories fits a 64-descriptor process", async t => {
  const files = new Map(Array.from({ length: 128 }, (_, index) => [`directory-${index}/file`, Buffer.from(`entry ${index}`)]));
  const f = await fixture(t, "sha1", files), module = new URL("../../src/service/job-candidate-materialization.ts", import.meta.url).href;
  const program = `import {materializeCandidate,verifyMaterializedCandidate} from ${JSON.stringify(module)};
    import {readFile} from 'node:fs/promises';const input=JSON.parse(process.argv[1]);
    const source={manifest:input.manifest,async *blobs(){for(const entry of input.manifest.entries)yield await readFile(input.objects+'/'+entry.digest)}};
    const receipt=await materializeCandidate({receipt:input.receipt,source,configuration:input.configuration,signal:AbortSignal.timeout(10000)});
    await verifyMaterializedCandidate({receipt,manifest:input.manifest,configuration:input.configuration,signal:AbortSignal.timeout(10000)});
    process.stdout.write(JSON.stringify({entries:receipt.candidate.entries}));`;
  const result = execFileSync("/bin/bash", ["-c", 'ulimit -n 64; exec "$@"', "crew-candidate-fd-proof", process.execPath, "--input-type=module", "-e", program,
    JSON.stringify({ receipt: f.receipt, manifest: f.source.manifest, configuration: f.config, objects: join(f.root, "candidates/objects") })],
    { env: { PATH: "/usr/bin:/bin", NODE_OPTIONS: "", NODE_PATH: "" }, encoding: "utf8", timeout: 15000 });
  assert.deepEqual(JSON.parse(result), { entries: 128 });
});
