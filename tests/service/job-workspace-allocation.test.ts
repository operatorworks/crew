import { JobWorkspaces } from "../../src/service/job-workspace-client.ts";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { WorkspaceAllocator, WorkspaceAllocationRefused, workspaceAllocatorConfig, workspaceAllocatorPolicyDigest } from "../../src/service/job-workspace-allocation.ts";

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


test("broker storage requires explicit versioned policy and a distinct credential identity", () => {
  const legacy = workspaceAllocatorConfig.parse({ version: 1, installationId: randomUUID(), pool: { path: "/pool", device: "7", uuid: randomUUID() },
    backing: { path: "/backing", loopDevice: "/dev/loop0", bytes: 256 * 1024 ** 2 }, stateDirectory: "/state", helper: "/helper", serviceDataPath: "/service",
    execution: { uid: 1000, gid: 1000, writableUid: 65536, writableGid: 65536 },
    limits: { bytes: 8 * 1024 ** 2, inodes: 512, reserveBytes: 64 * 1024 ** 2, reserveInodes: 32, maxJobs: 4 } });
  assert.equal("broker" in legacy, false);
  assert.equal(workspaceAllocatorConfig.safeParse({ ...legacy, broker: { uid: 2000, gid: 2000 } }).success, false);
  assert.equal(workspaceAllocatorConfig.parse({ ...legacy, version: 2, broker: { uid: 2000, gid: 2000 } }).version, 2);
  for (const broker of [{ uid: 1000, gid: 2000 }, { uid: 2000, gid: 1000 }, { uid: 0, gid: 0 }])
    assert.equal(workspaceAllocatorConfig.safeParse({ ...legacy, version: 2, broker }).success, false);
  const local = { ...legacy, version: 3, broker: { uid: 2000, gid: 2000 }, databaseUrl: "postgres://fixture:owned-password@127.0.0.1:5432/crew" };
  const capable = workspaceAllocatorConfig.parse(local); assert.equal(capable.version,3);
  assert.notEqual(workspaceAllocatorPolicyDigest(capable),workspaceAllocatorPolicyDigest(legacy));
  assert.equal(workspaceAllocatorPolicyDigest(capable),workspaceAllocatorPolicyDigest(workspaceAllocatorConfig.parse({ ...local,
    databaseUrl: "postgres://fixture:rotated-password@127.0.0.1:5432/crew" })));
  for (const databaseUrl of ["https://fixture:password@127.0.0.1/crew", "postgres://fixture:password@other-host/crew", "postgres://fixture@127.0.0.1/crew",
    "postgres://fixture:password@127.0.0.1/crew?host=other-host"]) {
    assert.equal(workspaceAllocatorConfig.safeParse({ ...local, databaseUrl }).success,false);
  }
});

test("ordinary callers cannot use the Root broker workspace client or inspect its socket", async () => {
  assert.notEqual(process.getuid?.(), 0);
  const client = new JobWorkspaces({ socket: "/must-not-open/socket", poolPath: "/pool", poolUuid: randomUUID(), device: "7", policyDigest: "a".repeat(64),
    executionGid: 1000, writableUid: 65536, writableGid: 65536 });
  await assert.rejects(client.allocateBroker(randomUUID()), /host_unqualified/);
  await assert.rejects(client.inspectForBroker(randomUUID(), 1000), /host_unqualified/);
});
