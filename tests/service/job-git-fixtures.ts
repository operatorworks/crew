import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { gitObjectFormat } from "../../src/service/job-git-objects.ts";

export async function gitObjectsFixture(t: TestContext, format: typeof gitObjectFormat.options[number]) {
  const root = await mkdtemp(join(tmpdir(), "crew-git-objects-")), directory = join(root, "broker.git");
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
  execFileSync("/usr/bin/git", ["init", "--bare", "--template=", `--object-format=${format}`, directory], { env, stdio: "pipe" });
  const git = (args: string[], input?: Buffer, identity: NodeJS.ProcessEnv = {}) => execFileSync("/usr/bin/git",
    ["--no-replace-objects", `--git-dir=${directory}`, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    { env: { ...env, ...identity }, input, maxBuffer: 8 * 1024 * 1024 });
  return { directory, git };
}
