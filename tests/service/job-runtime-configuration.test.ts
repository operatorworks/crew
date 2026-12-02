import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readJobRuntimeConfiguration } from "../../src/service/job-runtime-service.ts";
import { RuntimeRefused } from "../../src/service/job-runtime-state.ts";

test("runtime configuration must be root-owned before its contents are parsed", async () => {
  assert.notEqual(process.getuid?.(), 0);
  const directory = await mkdtemp(join(tmpdir(), "crew-runtime-config-"));
  try {
    const path = join(directory, "runtime.json"); await writeFile(path, "MALFORMED_UNTRUSTED_CONFIGURATION", { mode: 0o600 });
    await assert.rejects(readJobRuntimeConfiguration(path), error => error instanceof RuntimeRefused && error.code === "host_unqualified");
    await symlink(path, join(directory, "alias"));
    await assert.rejects(readJobRuntimeConfiguration(join(directory, "alias")), error => error instanceof Error && "code" in error && error.code === "ELOOP");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
