import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, chown, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JobBrokerCredentials } from "../../src/service/job-broker-credentials.ts";
import type { gitObjectFormat, gitObjectId } from "../../src/service/job-git-objects.ts";
import { z } from "zod";

/** An owned SSH receiver on the offline VM's loopback interface. All keys,
 * accounts, repositories and host-name mappings belong to this fixture. */
export async function brokerSshReceiver({ ownerUid = 1000, port = 22, publicationWitness = false }: { ownerUid?: number; port?: 22 | 4222; publicationWitness?: boolean } = {}) {
  assert.equal(process.getuid?.(), 0);
  assert.ok(Number.isSafeInteger(ownerUid) && ownerUid >= 1000 && ownerUid !== 2000 && ownerUid !== 3000);
  const root = "/var/lib/crew-broker-scope-proof", directory = join(root, "ssh-transport"), home = join(root, "ssh-receiver");
  const scope = "/sys/fs/cgroup/crew-worker-ssh-fixture", clientKey = join(directory, "client"), hostKey = join(directory, "host"), knownHosts = join(directory, "known_hosts");
  const env = { PATH: "/usr/bin:/bin", HOME: directory, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const command = (path: string, args: string[]) => execFileSync(path, args, { env, encoding: "utf8", timeout: 20000 });
  await mkdir(directory, { mode: 0o755 }); await chmod(directory, 0o755);
  await mkdir(home, { mode: 0o700 }); await chown(home, 3000, 3000);
  const trace = join(home, "git-process-trace.jsonl");
  if (publicationWitness) { await writeFile(trace, "", { mode: 0o600 }); await chown(trace, 3000, 3000); }
  command("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", clientKey]);
  command("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
  await chown(clientKey, ownerUid, ownerUid);
  await writeFile(knownHosts, "github.com " + await readFile(hostKey + ".pub", "utf8"), { mode: 0o644 });
  await writeFile(join(directory, "authorized_keys"), await readFile(clientKey + ".pub"), { mode: 0o644 });
  await chmod(join(directory, "authorized_keys"), 0o644);
  const passwd = await readFile("/etc/passwd", "utf8"); assert.equal(/^git:/m.test(passwd), false);
  const extra = (!/^sshd:/m.test(passwd) ? "sshd:x:74:74:Owned SSH fixture:/var/empty:/bin/false\n" : "") +
    (!/^[^:\n]+:[^:\n]*:2000:/m.test(passwd) ? "credbroker:x:2000:2000:Owned credential fixture:/run/crew-worker/home:/bin/false\n" : "");
  await writeFile("/etc/passwd", extra + `git:x:3000:3000:Owned Git fixture:${home}:/usr/bin/git-shell\n`, { flag: "a" });
  await writeFile("/etc/group", "sshd:x:74:\ngit:x:3000:\n", { flag: "a" });
  await writeFile("/etc/shadow", "git::20000:0:99999:7:::\n", { flag: "a" });
  await writeFile("/etc/hosts", "\n127.0.0.1 github.com\n", { flag: "a" });
  await mkdir("/run/sshd", { recursive: true, mode: 0o755 }); await mkdir("/var/empty", { recursive: true, mode: 0o755 });
  const config = join(directory, "sshd_config");
  await writeFile(config, `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${hostKey}\nPidFile ${directory}/sshd.pid\nAuthorizedKeysFile ${directory}/authorized_keys\n` +
    "AllowUsers git\nAuthenticationMethods publickey\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nPermitRootLogin no\n" +
    "AllowTcpForwarding no\nAllowAgentForwarding no\nX11Forwarding no\nPermitTTY no\nPermitUserRC no\nUseDNS no\nAcceptEnv GIT_PROTOCOL\nLogLevel VERBOSE\n" +
    (publicationWitness ? `SetEnv GIT_TRACE2_EVENT=${trace}\n` : ""), { mode: 0o600 });
  command("/usr/sbin/sshd", ["-t", "-f", config]);
  await mkdir(scope, { mode: 0o700 });
  const child = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", config], { env, stdio: ["ignore", "ignore", "pipe"] });
  const closed = once(child, "close"); let log = "";
  child.stderr.on("data", bytes => { log += bytes.toString(); assert.ok(log.length < 256 * 1024); });
  assert.ok(child.pid); await writeFile(join(scope, "cgroup.procs"), String(child.pid));
  async function idle() {
    for (let count = 0;;count++) {
      if ((await readFile(join(scope, "cgroup.procs"), "utf8")).trim() === String(child.pid)) return;
      assert.ok(count < 500, log); await delay(10);
    }
  }
  const close = async () => {
    await writeFile(join(scope, "cgroup.kill"), "1"); await closed;
    for (let count = 0;;count++) {
      if (!(await readFile(join(scope, "cgroup.procs"), "utf8")).trim() && /^populated 0$/m.test(await readFile(join(scope, "cgroup.events"), "utf8"))) break;
      assert.ok(count < 500); await delay(10);
    }
    await rmdir(scope); await rm(home, { recursive: true, force: true }); await rm(directory, { recursive: true, force: true });
  };
  try {
    for (let count = 0;;count++) {
      assert.equal(child.exitCode, null, log);
      const connected = await new Promise<boolean>(resolve => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.once("connect", () => { socket.destroy(); resolve(true); }); socket.once("error", () => resolve(false));
      });
      if (connected) break; assert.ok(count < 200, log); await delay(10);
    }
    const loader = new JobBrokerCredentials({ credentialUid: 2000, github: { kind: "gh_hosts_file", path: directory + "/must-not-read-github", ownerUid, account: "fixture" },
      ssh: { kind: "ssh_files", identityFile: clientKey, knownHostsFile: knownHosts, ownerUid } });
    const remote = home + "/fixture/repository.git";
    let barrierArmed = false;
    async function receivePackInvocations() {
      assert.equal(publicationWitness, true);
      const text = await readFile(trace, "utf8"); assert.ok(Buffer.byteLength(text) <= 4 * 1024 ** 2);
      const event = z.object({ event: z.string(), argv: z.array(z.string()).optional() });
      return text.split("\n").filter(Boolean).map(line => event.parse(JSON.parse(line))).filter(value => value.event === "start" &&
        (value.argv?.[0]?.split("/").at(-1) === "git-receive-pack" || value.argv?.[0]?.split("/").at(-1) === "git" && value.argv[1] === "receive-pack")).length;
    }
    return { close, credentialSource: { kind: "ssh_files", identityFile: clientKey, knownHostsFile: knownHosts, ownerUid }, load: (recipe: unknown) => loader.load(recipe), privateKey: await readFile(clientKey, "utf8"),
      receivePackInvocations,
      /** The actual receive-pack hook runs after ref mutation and withholds
       * client completion. Counting Git process starts also detects no-op retries. */
      async armPushBarrier() {
        assert.equal(publicationWitness, true); assert.equal(barrierArmed, false); await idle(); barrierArmed = true;
        const marker = join(home, "push-barrier-seen"), release = join(home, "push-barrier-release"), hooks = join(remote, "hooks"), hook = join(hooks, "post-receive");
        await mkdir(hooks, { mode: 0o700 }); await chown(hooks, 3000, 3000);
        await writeFile(hook, `#!/bin/sh\nset -eu\ncat > ${marker}\nwhile [ ! -f ${release} ]; do sleep 0.01; done\n`, { mode: 0o500 }); await chown(hook, 3000, 3000);
        let releasing: Promise<void> | undefined;
        return {
          async observed({ timeoutMs = 10000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}) {
            assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 180000);
            const deadline = performance.now() + timeoutMs;
            for (;;) {
              signal?.throwIfAborted();
              let text: string;
              try { text = await readFile(marker, "utf8"); }
              catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; text = ""; }
              if (text.endsWith("\n")) {
                const match = /^([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) (refs\/heads\/codex\/crew-[a-f0-9-]{36})\n$/.exec(text);
                assert.ok(match, "Only the owned job branch may cross this fixture barrier");
                const [old, target, ref] = match.slice(1); assert.ok(ref && target && old);
                // This query intentionally does not wait for the blocked SSH session.
                const actual = command("/usr/bin/git", [`-c`, `safe.directory=${remote}`, `--git-dir=${remote}`, "rev-parse", "--verify", ref]).trim();
                assert.equal(actual, target); return { old, target, ref, receivePackInvocations: await receivePackInvocations() };
              }
              assert.ok(performance.now() < deadline, "Owned post-receive mutation barrier deadline"); await delay(10, undefined, { signal });
            }
          },
          release() { return releasing ??= (async () => {
            await writeFile(release, "release\n", { mode: 0o644 }); await idle();
            await rm(hook); await rm(marker, { force: true }); await rm(release); await rmdir(hooks); barrierArmed = false;
          })(); },
        };
      },
      async seed(format: z.infer<typeof gitObjectFormat>, bundle: Buffer, commit: z.infer<typeof gitObjectId>) {
        assert.equal(barrierArmed, false);
        await idle(); await rm(remote, { recursive: true, force: true }); await mkdir(home + "/fixture", { recursive: true, mode: 0o700 }); await chown(home + "/fixture", 3000, 3000);
        const source = home + "/source.bundle"; await writeFile(source, bundle, { mode: 0o400 }); await chown(source, 3000, 3000);
        const options = { env, uid: 3000, gid: 3000, timeout: 20000, encoding: "utf8" } satisfies Parameters<typeof execFileSync>[2];
        execFileSync("/usr/bin/git", ["init", "--bare", `--object-format=${format}`, "--template=", "--initial-branch=main", remote], options);
        execFileSync("/usr/bin/git", [`--git-dir=${remote}`, "bundle", "unbundle", source], options);
        execFileSync("/usr/bin/git", [`--git-dir=${remote}`, "update-ref", "refs/heads/main", commit.hex], options);
        const actual = execFileSync("/usr/bin/git", [`--git-dir=${remote}`, "rev-parse", "--show-object-format"], { env, uid: 3000, gid: 3000, encoding: "utf8" }).trim(); assert.equal(actual, format);
      },
      async branch(ref: string) {
        await idle(); return execFileSync("/usr/bin/git", [`--git-dir=${remote}`, "rev-parse", "--verify", ref], { env, uid: 3000, gid: 3000, encoding: "utf8" }).trim();
      }, diagnostics: () => log, authenticated: () => (log.match(/Accepted publickey for git /g) ?? []).length };
  } catch (error) { await close(); throw new Error("owned_ssh_receiver_refused", { cause: { error, log } }); }
}
