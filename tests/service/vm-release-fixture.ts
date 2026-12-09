import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dirname, "../..");
export const rollbackPy = join(repoRoot, "deploy/vm/rollback.py");
export const checkHostSh = join(repoRoot, "deploy/vm/check-host.sh");

const nativeHelperBinaries = [
  "member-launch",
  "job-workspace",
  "job-runtime-launch",
  "job-network-guard",
  "job-worker-lock",
  "job-peer-credentials",
  "job-broker-launch",
  "job-broker-service-launch",
  "job-git-push-guard",
  "job-git-credential",
];

/** Build a staged immutable release tree + runtime directory matching install.py's
 * `.release.json` format so rollback and restore proofs share one fixture builder. */
export async function buildFakeRelease(
  root: string,
  commit: string,
  schemas: number[],
  temporalVersion = "1.32.2",
  opts?: { dropBinary?: string; wireRealRecoveryCli?: boolean },
) {
  const release = join(root, "opt/crew/releases", commit);
  const runtime = join(root, "opt/crew/runtime", commit, "bin");
  await mkdir(join(release, "src/service/sql"), { recursive: true, mode: 0o755 });
  await mkdir(join(release, "deploy/vm"), { recursive: true, mode: 0o755 });
  await mkdir(runtime, { recursive: true, mode: 0o755 });

  // Copy real deploy/vm templates from checkout so rendered unit generation is genuine.
  const deploySrc = join(repoRoot, "deploy/vm");
  for (const name of await readdir(deploySrc)) {
    if (name === "__pycache__") continue;
    const srcPath = join(deploySrc, name);
    const info = await stat(srcPath);
    if (!info.isFile()) continue;
    if (name === "pins.json") {
      const pins = JSON.parse(await readFile(srcPath, "utf8"));
      pins.tools.temporal.version = temporalVersion;
      await writeFile(join(release, "deploy/vm/pins.json"), JSON.stringify(pins, null, 2) + "\n", { mode: 0o644 });
    } else {
      await copyFile(srcPath, join(release, "deploy/vm", name));
      await chmod(join(release, "deploy/vm", name), 0o644);
    }
  }
  await writeFile(join(release, "package.json"), `{"type":"module"}\n`, { mode: 0o644 });
  await writeFile(join(release, "package-lock.json"), `{"lockfileVersion":3,"commit":"${commit}"}\n`, { mode: 0o644 });
  for (const version of schemas) {
    const padded = String(version).padStart(3, "0");
    await writeFile(join(release, "src/service/sql", `${padded}-fixture.sql`), `-- migration ${version}\n`, { mode: 0o644 });
  }

  if (opts?.wireRealRecoveryCli) {
    // Link node_modules + packages + real src/service/*.ts so rollback execute
    // invokes the shipped src/service/recovery-cli.ts against real InstallationRecovery.
    await symlink(join(repoRoot, "node_modules"), join(release, "node_modules"));
    await symlink(join(repoRoot, "packages"), join(release, "packages"));
    const serviceSrc = join(repoRoot, "src/service");
    for (const name of await readdir(serviceSrc)) {
      if (name === "sql") continue;
      await symlink(join(serviceSrc, name), join(release, "src/service", name));
    }
  }

  const pinsData = JSON.parse(await readFile(join(release, "deploy/vm/pins.json"), "utf8"));
  const runtimeBins = new Set<string>(nativeHelperBinaries);
  for (const tool of Object.values(pinsData.tools) as Array<{ archives: Record<string, { commands: Record<string, string> }> }>) {
    const firstArch = Object.values(tool.archives)[0];
    for (const cmdName of Object.keys(firstArch.commands)) {
      if (cmdName !== "npm") runtimeBins.add(cmdName);
    }
  }
  for (const bin of [...runtimeBins].sort()) {
    if (bin === opts?.dropBinary) continue;
    if (bin === "node" && opts?.wireRealRecoveryCli) {
      await writeFile(join(runtime, bin), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o555 });
    } else {
      await writeFile(join(runtime, bin), `#!/bin/sh\necho ${bin}-${commit}\n`, { mode: 0o555 });
    }
  }

  // Write exact .release.json integrity marker matching release_layout.release_records().
  const tree: Record<string, unknown> = {};
  async function walk(dir: string, rel = "") {
    for (const name of (await readdir(dir)).sort()) {
      if (rel === "" && name === ".release.json") continue;
      const full = join(dir, name);
      const nextRel = rel ? `${rel}/${name}` : name;
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        tree[nextRel] = { link: await readlink(full) };
      } else if (info.isDirectory()) {
        tree[nextRel] = { directoryMode: info.mode & 0o777 };
        await walk(full, nextRel);
      } else {
        const bytes = await readFile(full);
        tree[nextRel] = { sha256: createHash("sha256").update(bytes).digest("hex"), mode: info.mode & 0o777 };
      }
    }
  }
  await walk(release);
  await writeFile(join(release, ".release.json"), JSON.stringify({ version: 1, commit, tree }, null, 2) + "\n", { mode: 0o644 });
}
