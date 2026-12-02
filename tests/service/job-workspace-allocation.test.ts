import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { WorkspaceAllocator, WorkspaceAllocationRefused } from "../../src/service/job-workspace-allocation.ts";

test("ordinary service users cannot start a privileged allocator or read its configuration first", async () => {
  assert.notEqual(process.getuid?.(), 0, "Run this boundary test as an ordinary service user");
  assert.throws(() => new WorkspaceAllocator({}), error => error instanceof WorkspaceAllocationRefused && error.code === "host_unqualified");
  await assert.rejects(WorkspaceAllocator.fromFile("/this-configuration-must-never-be-opened"), error => error instanceof WorkspaceAllocationRefused && error.code === "host_unqualified");
});

test("native allocator refuses an ordinary caller before opening a supplied filesystem path", async () => {
  const run = promisify(execFile);
  await assert.rejects(run(new URL("../../.proof/bin/job-workspace", import.meta.url).pathname, ["inspect", "/must-not-open", "1"]),
    error => error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.includes('"root_allocator_required"'));
});
