import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitObjectId } from "../../src/service/job-git-objects.ts";

/** Entirely local Git seed for the owned SSH receiver. No remote is configured. */
export async function brokerFetchSeed() {
  const directory = await mkdtemp(join(tmpdir(), "crew-broker-fetch-seed-")), repository = join(directory, "seed.git");
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Owned fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Owned fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" };
  const git = (args: string[], input: string | Buffer = "") => execFileSync("/usr/bin/git", [`--git-dir=${repository}`, ...args], { env, input, encoding: "utf8", timeout: 10000 }).trim();
  try {
    git(["init", "--bare", "--template=", "--initial-branch=main", repository]);
    const blob = git(["hash-object", "-w", "--stdin"], "Owned SQL fetch é 🪶\n");
    const payload = git(["hash-object", "-w", "--stdin"], randomBytes(512 * 1024));
    const tree = git(["mktree"], `100644 blob ${blob}\tREADME.md\n100644 blob ${payload}\tpayload.bin\n`), hex = git(["commit-tree", tree], "Owned SQL fetch\n");
    git(["update-ref", "refs/heads/main", hex]); const path = join(directory, "seed.bundle");
    git(["bundle", "create", path, "refs/heads/main"]);
    return { bundle: await readFile(path), commit: gitObjectId.parse({ format: "sha1", hex }) };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
