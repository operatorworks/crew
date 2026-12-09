import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dirname, "../..");
export const rollbackPy = join(repoRoot, "deploy/vm/rollback.py");
export const checkHostSh = join(repoRoot, "deploy/vm/check-host.sh");
const releaseLayoutPy = join(repoRoot, "deploy/vm/release_layout.py");

/** Build a staged immutable release tree + runtime directory using deploy/vm/release_layout.py
 * as the single source of truth for expected runtime binaries and `.release.json` records. */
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
    await symlink(join(repoRoot, "node_modules"), join(release, "node_modules"));
    await symlink(join(repoRoot, "packages"), join(release, "packages"));
    const serviceSrc = join(repoRoot, "src/service");
    for (const name of await readdir(serviceSrc)) {
      if (name === "sql") continue;
      await symlink(join(serviceSrc, name), join(release, "src/service", name));
    }
  }

  await mkdir(join(release, ".proof/bin"), { recursive: true, mode: 0o755 });
  const runtimeBins: string[] = JSON.parse(execFileSync("/usr/bin/python3", ["-I", releaseLayoutPy, "--runtime-binaries", release], { encoding: "utf8" }));
  const nativeHelpers = new Set<string>(JSON.parse(execFileSync("/usr/bin/python3", ["-I", releaseLayoutPy, "--native-helpers"], { encoding: "utf8" })));
  for (const bin of runtimeBins) {
    if (bin === opts?.dropBinary) continue;
    const content = bin === "node" && opts?.wireRealRecoveryCli
      ? `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`
      : `#!/bin/sh\necho ${bin}-${commit}\n`;
    await writeFile(join(runtime, bin), content, { mode: 0o555 });
    // Mirror native helper binaries into release/.proof/bin so verify_runtime_binaries
    // exercises exact release-to-runtime helper digest agreement.
    if (nativeHelpers.has(bin)) {
      await writeFile(join(release, ".proof/bin", bin), content, { mode: 0o555 });
    }
  }

  execFileSync("/usr/bin/python3", ["-I", releaseLayoutPy, "--write-release-marker", release, commit], { encoding: "utf8" });
  if (!opts?.dropBinary) {
    execFileSync("/usr/bin/python3", ["-I", releaseLayoutPy, "--write-runtime-marker", runtime, release, commit], { encoding: "utf8" });
  }
}

/** Write a schema-valid minimal deployment.json manifest pointing at a staged release. */
export async function writeFakeDeployment(
  root: string,
  commit: string,
  opts?: { installationId?: string; hostname?: string; ghBytes?: Buffer },
) {
  await mkdir(join(root, "var/lib/crew"), { recursive: true, mode: 0o755 });
  const ghDigest = opts?.ghBytes ? createHash("sha256").update(opts.ghBytes).digest("hex") : "0".repeat(64);
  const manifest = {
    version: 1,
    installationId: opts?.installationId ?? randomUUID(),
    hostname: opts?.hostname ?? "crew.example.com",
    applicationCommit: commit,
    lockfileSha256: "1".repeat(64),
    release: `/opt/crew/releases/${commit}`,
    runtime: `/opt/crew/runtime/${commit}/bin`,
    tools: { node: "2".repeat(64), age: "3".repeat(64), gh: ghDigest },
    managedFiles: { "usr/bin/gh": ghDigest },
    servicesActivated: true,
    runtimeQualified: true,
  };
  await writeFile(join(root, "var/lib/crew/deployment.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o644 });
  return manifest;
}
