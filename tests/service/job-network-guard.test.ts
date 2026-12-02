import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

test("ordinary host callers cannot enter a network namespace through the guard", async () => {
  assert.notEqual(process.getuid?.(), 0);
  await assert.rejects(promisify(execFile)(new URL("../../.proof/bin/job-network-guard", import.meta.url).pathname, ["/must-not-be-opened"]),
    error => error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.includes('"rootless_user_namespace_required"'));
});
