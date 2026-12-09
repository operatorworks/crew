import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, chmod, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { withJobWorkerLock } from "../../src/service/job-worker-lock.ts";
import { OperationRefused } from "../../src/service/job-operations.ts";

const helper = fileURLToPath(new URL("../../.proof/bin/job-worker-lock", import.meta.url));
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "crew-job-worker-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const busy = (error: unknown) => error instanceof OperationRefused && error.code === "operation_busy";

test("the kernel lock spans work and closes on success or failure", async t => {
  const directory = await fixture(t);
  await withJobWorkerLock({ directory, helper }, async () => {
    await assert.rejects(withJobWorkerLock({ directory, helper }, async () => {}), busy);
  });
  await assert.rejects(withJobWorkerLock({ directory, helper }, async () => { throw new Error("Execution failed"); }), /Execution failed/);
  assert.equal(await withJobWorkerLock({ directory, helper }, async () => "successor"), "successor");
});

test("different jobs have independent physical execution locks", async t => {
  const root = await fixture(t), a = join(root, "a"), b = join(root, "b");
  await mkdir(a, { mode: 0o700 }); await mkdir(b, { mode: 0o700 });
  await withJobWorkerLock({ directory: a, helper }, () => withJobWorkerLock({ directory: b, helper }, async () => {}));
});

test("private directory ownership and the final path must remain verifiable", async t => {
  const directory = await fixture(t); await chmod(directory, 0o755);
  await assert.rejects(withJobWorkerLock({ directory, helper }, async () => {})); await chmod(directory, 0o700);
  const alias = join(directory, "alias"); await symlink(directory, alias);
  await assert.rejects(withJobWorkerLock({ directory: alias, helper }, async () => {}));
});

test("a helper's reported receipt cannot substitute for the actual kernel lock", async t => {
  const directory = await fixture(t), fake = join(directory, "reported-lock.cjs");
  await writeFile(fake, `#!${process.execPath}\nconst s=require('node:fs').fstatSync(3,{bigint:true});process.stdout.write(JSON.stringify({pid:process.pid,device:s.dev.toString(),inode:s.ino.toString()}));\n`, { mode: 0o700 });
  await assert.rejects(withJobWorkerLock({ directory, helper: fake }, async () => { assert.fail("Unproven lock granted execution"); }),
    error => error instanceof OperationRefused && error.code === "recovery_required");
});

test("a killed worker releases its scope without deleting or stealing a lock file", async t => {
  const directory = await fixture(t), child = spawn(process.execPath, [fileURLToPath(new URL("../fixtures/job-worker-lock.mts", import.meta.url)), directory, helper], {
    env: {}, stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const exit = once(child, "close"); t.after(async () => { child.kill("SIGKILL"); await exit; });
  const ready = await Promise.race([once(child.stdout, "data"), exit.then(() => { throw new Error("Worker did not lock: " + stderr); })]);
  assert.equal(String(ready[0]), "locked\n");
  await assert.rejects(withJobWorkerLock({ directory, helper }, async () => {}), busy);
  child.kill("SIGKILL"); assert.equal((await exit)[1], "SIGKILL");
  await withJobWorkerLock({ directory, helper }, async () => {});
});
