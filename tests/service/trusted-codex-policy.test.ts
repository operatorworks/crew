import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import test from "node:test";
import { codexExecutable } from "../../src/service/codex-executable.ts";
import { codexModelPolicy } from "../../src/service/codex-model-policy.ts";

const exec = promisify(execFile);
test("locked native catalog produces immutable restricted bytes", async t => {
  const policy = await codexModelPolicy(t.signal);
  assert.equal(Buffer.byteLength(policy.contents), 744955);
  assert.equal(policy.sha256, "867e480d92be38bbf2662b348ace5c4700bb5eac3805b1df0e0b7371d07ea6d6");
  assert.ok(Object.isFrozen(policy));
  assert.equal(await codexModelPolicy(t.signal), policy);
  const stopped = AbortSignal.abort();
  await assert.rejects(codexModelPolicy(stopped));
});

test("trusted native package version requires explicit requalification", () => {
  assert.equal(codexExecutable("0.169.0"),codexExecutable());
  assert.throws(() => codexExecutable("0.170.0"),/requires policy requalification/);
});

test("native launcher enforces exact sealed bytes and preserves ordinary descriptor closure", { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "crew-catalog-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, "fixture");
  await exec("cc", ["-static", "-Wall", "-Wextra", "-Werror", "tests/fixtures/engines/codex/catalog-fixture.c", "-o", binary]);
  async function run(length: string | undefined, bytes: string, options: { ordinary?: boolean; wrongType?: boolean; wrongEngine?: boolean; keepOpen?: boolean } = {}) {
    const child = spawn(".proof/bin/member-launch", options.wrongEngine ? [String(process.pid), binary] : options.ordinary ? ["ordinary"] : [], {
      cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe", options.wrongType ? "ignore" : "pipe"],
      env: { PATH: "", HOME: directory, CODEX_HOME: directory,
        ...(options.wrongEngine ? {} : { BIRBCREW_NATIVE_BINARY: binary, BIRBCREW_NATIVE_PARENT: String(process.pid) }),
        BIRBCREW_NATIVE_WORKSPACE: directory, BIRBCREW_NATIVE_PROVIDER_PORT: "1",
        ...(length !== undefined && { BIRBCREW_NATIVE_CATALOG_BYTES: length }),
      },
    });
    let output = "";
    assert.ok(child.stdout && child.stderr);
    child.stdout.on("data", bytes => { output += bytes; }); child.stderr.on("data", bytes => { output += bytes; });
    const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
    const pipe = child.stdio[3];
    if (pipe instanceof Writable) {
      pipe.on("error", () => {});
      if (options.keepOpen) pipe.write(bytes); else pipe.end(bytes);
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), options.keepOpen ? 100 : 5000);
    try { return { ...await result, output }; } finally { clearTimeout(timer); }
  }
  assert.deepEqual(await run("19", "SEALED-CREW-POLICY!"), { code: 0, signal: null, output: "sealed-policy-exact\n" });
  assert.deepEqual(await run(undefined, "", { ordinary: true }), { code: 0, signal: null, output: "ordinary-closed\n" });
  for (const [length, bytes] of [["", ""], ["0", ""], ["+19", ""], [" 19", ""], ["19x", ""], ["2097153", ""], ["19", "short"], ["19", "SEALED-CREW-POLICY!extra"]]) {
    assert.equal((await run(length, bytes)).code, 126, length);
  }
  assert.equal((await run("19", "", { wrongType: true })).code, 126);
  assert.equal((await run("19", "", { wrongEngine: true })).code, 126);
  assert.equal((await run("19", "SEALED-CREW-POLICY!", { keepOpen: true })).signal, "SIGKILL");
});

test("actual Codex refuses invalid sealed catalog before inference", { timeout: 10_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "crew-invalid-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const child = spawn(".proof/bin/member-launch", ["app-server", "--stdio", "-c", 'model_catalog_json="/proc/self/fd/3"'], {
    stdio: ["ignore", "ignore", "pipe", "pipe"],
    env: { HOME: home, CODEX_HOME: home, TMPDIR: home, PATH: "", BIRBCREW_NATIVE_BINARY: codexExecutable(),
      BIRBCREW_NATIVE_PARENT: String(process.pid), BIRBCREW_NATIVE_WORKSPACE: home, BIRBCREW_NATIVE_PROVIDER_PORT: "1", BIRBCREW_NATIVE_CATALOG_BYTES: "2" },
  });
  assert.ok(child.stderr);
  let diagnostic = ""; child.stderr.on("data", bytes => { diagnostic += bytes; });
  const exit = new Promise<number | null>(resolve => child.once("close", resolve));
  const pipe = child.stdio[3]; assert.ok(pipe instanceof Writable);
  pipe.on("error", () => {}); pipe.end("{}");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    assert.equal(await exit, 1);
    assert.match(diagnostic, /model catalog|model_catalog|models/i);
  } finally { clearTimeout(timer); child.kill("SIGKILL"); }
});
