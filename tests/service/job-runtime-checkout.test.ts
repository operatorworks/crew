import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, chmod, realpath, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("checkout runtime joins Stop boundaries and recovers atomic installation without a second start", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "crew-runtime-checkout-"));
  let child: ReturnType<typeof spawn> | undefined, closed: Promise<void> | undefined;
  try {
    await mkdir(join(directory, "state"), { mode: 0o700 });
    await copyFile(await realpath(process.execPath), join(directory, "node")); await chmod(join(directory, "node"), 0o700);
    const root = new URL("../../src/service/", import.meta.url).href;
    const driver = (await readFile(new URL("../proof/runtime-checkout-controlled.mts", import.meta.url), "utf8"))
      .replaceAll('"../../src/service/', '"' + root).replace('"zod"', JSON.stringify(new URL("../../node_modules/zod/index.js", import.meta.url).href));
    await writeFile(join(directory, "driver.mts"), driver, { mode: 0o600 });
    await writeFile(join(directory, "config.json"), JSON.stringify({ directory: join(directory, "state") }), { mode: 0o600 });
    child = spawn(new URL("../../.proof/bin/job-runtime-launch", import.meta.url).pathname,
      [join(directory, "state"), join(directory, "node"), join(directory, "driver.mts"), join(directory, "config.json")], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout?.on("data", bytes => { stdout += bytes.toString(); }); child.stderr?.on("data", bytes => { stderr += bytes.toString(); });
    closed = new Promise<void>((resolve, reject) => { child?.once("error", reject); child?.once("close", () => resolve()); });
    await closed; assert.equal(child.exitCode, 0, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.physicalQualificationClaimed, false);
    for (const key of ["actualNativeLockAndJournal", "actualStreamsAndAtomicRename", "exactInstalledBytes", "dirtyWorkspacePreserved", "lateClaimCannotStart", "streamAbortJoined",
      "renameBeforeOutcomeRecovered", "retainedIntentNeverReauthorized", "sealedGenerationNeverInstalls", "retainedIntentBlocksAdoption", "badReceiptNeverInstalls", "helperRefusalHonest", "closeJoinsClaimBeforePoolClosure", "lateStageCannotStart", "retainedResultRecovered", "lostStartNotRepeated", "lostCreateNotClaimed", "legacyReceiptVersionPreserved"]) assert.equal(result[key], true, key);
  } finally {
    child?.kill("SIGKILL"); if (closed) await closed;
    const writable = async (path: string) => { await chmod(path, 0o700); for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await writable(join(path, entry.name)); };
    await writable(directory); await rm(directory, { recursive: true, force: true });
  }
});
