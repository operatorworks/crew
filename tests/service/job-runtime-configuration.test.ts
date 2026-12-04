import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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

test("runtime configuration reader loads before the optional SQL driver is available", async () => {
  const script = `import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "pg") throw new Error("Optional SQL driver loaded before version-two startup");
      return next(specifier, context);
    } });
    await import(${JSON.stringify(new URL("../../src/service/job-runtime-service.ts", import.meta.url).href)});
    process.stdout.write("configuration reader available\\n");`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: "/usr/bin:/bin", NODE_OPTIONS: "", NODE_PATH: "" }, timeout: 10000 });
  assert.equal(stdout, "configuration reader available\n");
});
