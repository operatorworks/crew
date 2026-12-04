import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { candidateEntry, prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { gitObjectId, gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { gitSourceTree, gitSourceTreeReceiptFor, gitSourceTreeRequest } from "../../src/service/job-git-source-tree.ts";
import { gitBundleReceipt, gitBundleRef, gitBundleHeader } from "../../src/service/job-git-bundle-contract.ts";
import { importCheckout } from "../../src/service/job-checkout-import.ts";
import { checkoutImport } from "../../src/service/job-checkout-contract.ts";

async function fixture(t: TestContext, format: z.infer<typeof gitObjectFormat> = "sha1", replacement?: Map<string, Buffer>) {
  const root = await mkdtemp(join(tmpdir(), "crew-checkout-")); t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "source.git"), inputs = join(root, "inputs"), stage = join(root, "stage");
  await mkdir(inputs, { mode: 0o755 }); await mkdir(stage, { mode: 0o700 });
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" };
  const git = (args: string[], input?: Buffer | string) => execFileSync("/usr/bin/git", [`--git-dir=${repository}`, ...args], { env, input, encoding: "utf8", stdio: "pipe" }).trim();
  git(["init", "--bare", "--quiet", "--template=", `--object-format=${format}`, repository]);
  const files = replacement ?? new Map([[".gitattributes", Buffer.from("* text eol=crlf filter=hostile ident working-tree-encoding=UTF-16\n")],
    ["nested/é 🪶.txt", Buffer.from("\ufeffé 🪶\n$Id$\n")], ["run.sh", Buffer.from("#!/bin/sh\nprintf exact\\n\n")], ["binary", Buffer.from([0, 255, 10, 13, 0])], ["link", Buffer.from("binary")]]);
  const entries = [...files].map(([path, bytes]) => {
    const object = gitObjectId.parse({ format, hex: git(["hash-object", "-w", "--stdin"], bytes) });
    const common = { path, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), gitBlob: object };
    return candidateEntry.parse(path === "link" ? { ...common, kind: "symlink", mode: "120000", target: bytes.toString("utf8") } :
      { ...common, kind: "file", mode: path.endsWith(".sh") ? "100755" : "100644" });
  });
  // Construct peer input with independent Git, including paths our producer
  // refuses. Running it through the producer validator would hide bad inputs.
  for (const entry of entries) git(["-c", "core.protectHFS=false", "-c", "core.protectNTFS=false", "update-index", "--add", "--cacheinfo", entry.mode, entry.gitBlob.hex, entry.path]);
  const tree = { entries: entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))),
    gitTree: gitObjectId.parse({ format, hex: git(["write-tree"]) }),
    treeDigest: canonicalDigest(entries.map(entry => ({ path: entry.path, mode: entry.mode, bytes: entry.bytes, digest: entry.digest }))) };
  const parent = git(["commit-tree", tree.gitTree.hex], "Parent\n"), hex = git(["commit-tree", tree.gitTree.hex, "-p", parent], "Imported tip\n"), commit = gitObjectId.parse({ format, hex });
  const producerId = randomUUID(), bundlePath = join(inputs, "repository.bundle");
  git(["update-ref", gitBundleRef({ bundleId: producerId, commit }), hex]); git(["bundle", "create", "--version=3", bundlePath, gitBundleRef({ bundleId: producerId, commit })]); await chmod(bundlePath, 0o444);
  const bytes = await readFile(bundlePath), bundle = gitBundleReceipt.parse({ version: 1, bundleId: producerId, commit, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") });
  const source = { version: 1, commit, gitTree: tree.gitTree, treeDigest: tree.treeDigest, entries: tree.entries,
    bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) } satisfies z.infer<typeof gitSourceTree>;
  const sourceId = gitSourceTreeRequest.shape.sourceId.parse(producerId), receipt = gitSourceTreeReceiptFor({ sourceId, source });
  await writeFile(join(inputs, "source.json"), canonical(source), { mode: 0o444 });
  const request = checkoutImport.parse({ version: 1, operationId: randomUUID(), bundle, source: receipt });
  return { root, inputs, stage, files, request, source, bundlePath, config: { directory: stage, inputDirectory: inputs, inputOwnerUid: process.getuid?.() ?? -1 },
    local(args: string[]) { return execFileSync("/usr/bin/git", ["-C", stage, ...args], { env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, stdio: "pipe" }); } };
}

for (const format of gitObjectFormat.options) test(`independent ${format} checkout preserves raw bytes, executable modes, safe links and history despite attributes`, async t => {
  const f = await fixture(t, format), receipt = await importCheckout(f.request, f.config, AbortSignal.timeout(10000));
  assert.equal(receipt.treeDigest, f.source.treeDigest); assert.equal(receipt.entries, f.files.size);
  for (const [path, bytes] of f.files) assert.deepEqual(path === "link" ? Buffer.from(await readlink(join(f.stage, path))) : await readFile(join(f.stage, path)), bytes);
  assert.equal((await lstat(join(f.stage, "run.sh"))).mode & 0o7777, 0o755);
  assert.equal(f.local(["log", "--format=%s"]).toString(), "Imported tip\nParent\n");
  assert.equal(f.local(["status", "--porcelain=v1"]).length, 0); assert.equal(f.local(["remote"]).length, 0);
  assert.equal(f.local(["config", "core.hooksPath"]).toString().trim(), "/dev/null"); assert.equal(f.local(["config", "protocol.allow"]).toString().trim(), "never");
  await assert.rejects(importCheckout(f.request, f.config, AbortSignal.timeout(1000))); assert.deepEqual(await readFile(join(f.stage, "binary")), f.files.get("binary"));
});

test("checkout refuses a dirty stage and never replaces its existing contents", async t => {
  const f = await fixture(t); await writeFile(join(f.stage, "owner-work"), "Keep this exact work");
  await assert.rejects(importCheckout(f.request, f.config, AbortSignal.timeout(1000))); assert.deepEqual(await readdir(f.stage), ["owner-work"]);
  assert.equal(await readFile(join(f.stage, "owner-work"), "utf8"), "Keep this exact work");
});

test("checkout refuses changed, linked or differently owned input before creating a clone", async t => {
  const f = await fixture(t);
  await assert.rejects(importCheckout(f.request, { ...f.config, inputOwnerUid: f.config.inputOwnerUid + 1 }, AbortSignal.timeout(1000)));
  await link(f.bundlePath, join(f.root, "linked-bundle"));
  await assert.rejects(importCheckout(f.request, f.config, AbortSignal.timeout(1000))); assert.deepEqual(await readdir(f.stage), []);
  await rm(join(f.root, "linked-bundle"));
  const source = join(f.inputs, "source.json"), original = await readFile(source); await chmod(source, 0o600); await writeFile(source, "{}"); await chmod(source, 0o444);
  await assert.rejects(importCheckout(f.request, f.config, AbortSignal.timeout(1000))); assert.deepEqual(await readdir(f.stage), []);
  await chmod(source, 0o600); await writeFile(source, original); await chmod(source, 0o444);
  await rm(f.bundlePath); await symlink(join(f.root, "absent"), f.bundlePath);
  await assert.rejects(importCheckout(f.request, f.config, AbortSignal.timeout(1000))); assert.deepEqual(await readdir(f.stage), []);
});

test("checkout independently rejects a corrupt pack even with a matching outer digest", async t => {
  const f = await fixture(t), bytes = await readFile(f.bundlePath); bytes[bytes.length - 1] ^= 1;
  await chmod(f.bundlePath, 0o600); await writeFile(f.bundlePath, bytes); await chmod(f.bundlePath, 0o444);
  const request = { ...f.request, bundle: { ...f.request.bundle, digest: createHash("sha256").update(bytes).digest("hex") } };
  await assert.rejects(importCheckout(request, f.config, AbortSignal.timeout(1000))); assert.ok(!(await readdir(f.stage)).includes("binary"));
});

test("checkout rejects portable directory/path aliases before creating any source file", async t => {
  for (const paths of [["Dir/one", "dir/two"], ["é", "é"], ["one", "ONE"]]) {
    const f = await fixture(t, "sha1", new Map(paths.map(path => [path, Buffer.from(path)])));
    await assert.rejects(importCheckout(f.request, f.config, AbortSignal.timeout(1000))); assert.deepEqual(await readdir(f.stage), []);
  }
});

test("an already cancelled checkout opens no clone or child process", async t => {
  const f = await fixture(t), cancellation = new AbortController(); cancellation.abort();
  await assert.rejects(importCheckout(f.request, f.config, cancellation.signal)); assert.deepEqual(await readdir(f.stage), []);
});

test("checkout keeps descriptor use bounded across many source directories", async t => {
  const files = new Map(Array.from({ length: 128 }, (_, index) => [`directory-${index}/file`, Buffer.from(`entry ${index}\n`)]));
  const f = await fixture(t, "sha1", files), module = new URL("../../src/service/job-checkout-import.ts", import.meta.url).href;
  const program = `import {importCheckout} from ${JSON.stringify(module)};const input=JSON.parse(process.argv[1]);const receipt=await importCheckout(input.request,input.config,AbortSignal.timeout(10000));console.log(JSON.stringify({entries:receipt.entries}));`;
  const output = execFileSync("/bin/bash", ["-c", 'ulimit -n 64; exec "$@"', "crew-checkout-fd-proof", process.execPath, "--input-type=module", "-e", program, JSON.stringify({ request: f.request, config: f.config })],
    { env: { PATH: "/usr/bin:/bin", NODE_OPTIONS: "" }, encoding: "utf8", stdio: "pipe", timeout: 15000 });
  assert.deepEqual(JSON.parse(output), { entries: 128 });
});

test("checkout rejects extra advertised refs and checksum-valid packs missing the expected history", async t => {
  for (const kind of ["extra_ref", "missing_tip", "trailing_bytes"]) {
    const f = await fixture(t), header = gitBundleHeader(f.request.bundle), original = await readFile(f.bundlePath);
    const packHeader = Buffer.from("5041434b0000000200000001", "hex"), blob = Buffer.from("unrelated"), object = Buffer.concat([Buffer.of(0x30 | blob.length), deflateSync(blob)]);
    const pack = Buffer.concat([packHeader, object]), trailer = createHash("sha1").update(pack).digest();
    const bytes = kind === "extra_ref" ? Buffer.concat([header.subarray(0, -1), Buffer.from(`${f.request.bundle.commit.hex} refs/heads/unapproved\n\n`), original.subarray(header.length)]) :
      kind === "trailing_bytes" ? Buffer.concat([original, Buffer.from("unconsumed bytes")]) : Buffer.concat([header, pack, trailer]);
    await chmod(f.bundlePath, 0o600); await writeFile(f.bundlePath, bytes); await chmod(f.bundlePath, 0o444);
    const request = { ...f.request, bundle: { ...f.request.bundle, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") } };
    await assert.rejects(importCheckout(request, f.config, AbortSignal.timeout(2000))); assert.ok(!(await readdir(f.stage)).includes("binary"));
  }
});

test("checkout refuses a source manifest for another tree even when its receipt and bytes agree", async t => {
  const f = await fixture(t), empty = prepareCandidateTree({ format: "sha1", entries: [] });
  const source = gitSourceTree.parse({ ...f.source, gitTree: empty.gitTree, treeDigest: empty.treeDigest, entries: [], bytes: 0 });
  const receipt = gitSourceTreeReceiptFor({ sourceId: f.request.source.sourceId, source }), path = join(f.inputs, "source.json");
  await chmod(path, 0o600); await writeFile(path, canonical(source)); await chmod(path, 0o444);
  await assert.rejects(importCheckout({ ...f.request, source: receipt }, f.config, AbortSignal.timeout(2000))); assert.ok(!(await readdir(f.stage)).includes("binary"));
});

test("inherited Git configuration cannot execute a hook during independent import", async t => {
  const f = await fixture(t), hooks = join(f.root, "hostile-hooks"), canary = join(f.root, "hook-ran"); await mkdir(hooks);
  const quoted = "'" + canary.replaceAll("'", "'\\''") + "'";
  await writeFile(join(hooks, "reference-transaction"), `#!/bin/sh\nprintf ran > ${quoted}\nexit 79\n`, { mode: 0o755 });
  const overrides = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks }, previous = new Map(Object.keys(overrides).map(key => [key, process.env[key]]));
  try { Object.assign(process.env, overrides); await importCheckout(f.request, f.config, AbortSignal.timeout(2000)); }
  finally { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  await assert.rejects(readFile(canary), error => error instanceof Error && "code" in error && error.code === "ENOENT");
});
