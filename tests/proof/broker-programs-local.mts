import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { VM } from "@earendil-works/gondolin";

/** Install the exact host CLI bytes in an owned, offline VM. Only system
 * executables and their ELF dependencies are eligible; no operator files. */
export async function stageBrokerPrograms(vm: VM, githubCli: "system" | "pinned" = "system") {
  // The pinned development image gives its system tree to UID1001. The owned
  // qualification installation must model Root-owned production OS packages.
  const ownership = await vm.exec(["/bin/chown", "-R", "0:0", "/usr", "/bin", "/lib", "/sbin", "/etc"]);
  assert.equal(ownership.exitCode, 0, ownership.stderr);
  const commandEnv = { PATH: "/usr/bin:/bin", LD_PRELOAD: "" };
  const gitDirectory = execFileSync("/usr/bin/git", ["--exec-path"], { env: commandEnv, encoding: "utf8" }).trim();
  assert.match(gitDirectory, /^\/usr\/lib(?:exec)?\/git-core$/);
  const programs = ["/usr/bin/git", "/usr/bin/git-shell", gitDirectory + "/git-remote-http", gitDirectory + "/git-remote-https",
    gitDirectory + "/git-upload-pack", gitDirectory + "/git-receive-pack",
    "/usr/bin/ssh", "/usr/bin/ssh-agent", "/usr/bin/ssh-add", "/usr/bin/ssh-keygen", "/usr/sbin/sshd", ...(githubCli === "system" ? ["/usr/bin/gh"] : [])];
  const installed = new Set<string>(), facts: Array<{ source: string; destination: string; digest: string }> = [];
  async function install(path: string, executable: boolean) {
    if (installed.has(path)) return;
    assert.ok(programs.includes(path) || /^\/(?:usr\/)?lib(?:64)?\//.test(path), path);
    const source = await realpath(path), metadata = await lstat(source);
    assert.equal(metadata.uid, 0); assert.ok(metadata.isFile()); assert.equal(metadata.mode & 0o022, 0);
    for (let parent = dirname(source); ; parent = dirname(parent)) {
      const info = await lstat(parent); assert.equal(info.uid, 0); assert.ok(info.isDirectory()); assert.equal(info.mode & 0o022, 0);
      if (parent === "/") break;
    }
    const bytes = await readFile(source); installed.add(path);
    await vm.fs.mkdir(dirname(path), { recursive: true, mode: 0o755 }); await vm.fs.writeFile(path, bytes);
    const permission = await vm.exec(["/bin/chmod", executable ? "0555" : "0444", path]); assert.equal(permission.exitCode, 0, permission.stderr);
    const owner = await vm.exec(["/bin/chown", "0:0", path]); assert.equal(owner.exitCode, 0, owner.stderr);
    facts.push({ source, destination: path, digest: createHash("sha256").update(bytes).digest("hex") });
    const dynamic = execFileSync("/usr/bin/readelf", ["-d", source], { env: commandEnv, encoding: "utf8" });
    const needed = [...dynamic.matchAll(/\(NEEDED\).*Shared library: \[([^\]]+)\]/g)].map(value => value[1]);
    const headers = execFileSync("/usr/bin/readelf", ["-l", source], { env: commandEnv, encoding: "utf8" });
    const interpreter = /Requesting program interpreter: ([^\]]+)\]/.exec(headers)?.[1];
    if (interpreter) await install(interpreter, true);
    if (!needed.length) return;
    const links = execFileSync("/usr/bin/ldd", [source], { env: commandEnv, encoding: "utf8" });
    for (const name of needed) {
      const dependency = links.split("\n").map(line => /^\s*(\S+)\s+=>\s+(\/\S+)\s+\(/.exec(line)).find(value => value?.[1] === name)?.[2] ??
        links.split("\n").map(line => /^\s*(\/\S+)\s+\(/.exec(line)?.[1]).find(path => path && basename(path) === name);
      // Copy declared dependencies only. Host instrumentation preloads reported
      // by ldd are not DT_NEEDED and must not enter the owned installation.
      assert.ok(dependency, `Unresolved system dependency ${name}`); await install(dependency, false);
    }
  }
  for (const path of programs) await install(path, true);
  return facts;
}
