import { spawn } from "node:child_process";
import { lstat, readlink, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { RuntimeState, RuntimeRefused } from "./job-runtime-state.ts";

const absolute = z.string().startsWith("/").refine(value => !value.includes("\0"));
export const networkNamespaceConfiguration = z.strictObject({ rootlessDirectory: absolute, helper: absolute, home: absolute });
const inode = z.string().regex(/^[1-9][0-9]{0,19}$/);
const hold = () => new RuntimeRefused("host_unqualified");

/** Enters the dedicated daemon's user/mount context, then uses an opened,
 * identity-checked network namespace. Every helper inherits the manager lock;
 * its native parent retains it until the utility exits, including after the
 * requesting manager dies. This code cannot operate in the VM network namespace. */
export class RootlessNetworkNamespace {
  readonly config: z.infer<typeof networkNamespaceConfiguration>;
  readonly initialInode: string;
  readonly privateInode: string;
  private readonly state: RuntimeState;
  private readonly username: string;
  private constructor(state: RuntimeState, config: z.infer<typeof networkNamespaceConfiguration>, initial: string, selected: string) {
    this.state = state; this.config = config; this.initialInode = initial; this.privateInode = selected; this.username = userInfo().username;
  }
  static async open(state: RuntimeState, input: unknown) {
    const config = networkNamespaceConfiguration.parse(input), account = userInfo();
    if (account.uid < 1000 || account.uid !== process.getuid?.() || account.homedir !== config.home) throw hold();
    const home = await lstat(config.home), root = await lstat(config.rootlessDirectory);
    if (!home.isDirectory() || home.uid !== account.uid || (home.mode & 0o077) || await realpath(config.home) !== config.home ||
        !root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) || await realpath(config.rootlessDirectory) !== config.rootlessDirectory) throw hold();
    for (const path of [config.helper, join(config.rootlessDirectory, "bin/dockerd-rootless-setuptool.sh")]) {
      const file = await lstat(path);
      if (!file.isFile() || file.uid !== 0 || file.nlink !== 1 || (file.mode & 0o6022) || !(file.mode & 0o111) || await realpath(path) !== path) throw hold();
    }
    const initial = /^net:\[([0-9]+)\]$/.exec(await readlink("/proc/self/ns/net")); if (!initial) throw hold();
    const bootstrap = new RootlessNetworkNamespace(state, config, inode.parse(initial[1]), "1");
    const observed = await bootstrap.launch(["/usr/bin/stat", "-Lc", "%i", bootstrap.namespacePath]);
    if (observed.status !== 0) throw hold();
    const selected = inode.parse(observed.stdout.trim());
    if (selected === initial[1]) throw hold();
    const namespace = new RootlessNetworkNamespace(state, config, initial[1], selected);
    const proof = await namespace.guarded("/usr/bin/readlink", ["/proc/self/ns/net"]);
    if (proof.status !== 0 || proof.stdout.trim() !== `net:[${selected}]`) throw hold();
    return namespace;
  }
  private get namespacePath() { return `/run/user/${process.getuid?.()}/dockerd-rootless/netns`; }
  iptables(family: "ipv4" | "ipv6", arguments_: readonly string[]) {
    const args = z.array(z.string().max(4096).refine(value => !value.includes("\0"))).max(32).parse(arguments_);
    return this.guarded(family === "ipv4" ? "/usr/sbin/iptables" : "/usr/sbin/ip6tables", ["-w", "5", ...args]);
  }
  restore(family: "ipv4" | "ipv6", script: string) {
    if (Buffer.byteLength(script) > 32768 || script.includes("\0")) throw hold();
    return this.guarded(family === "ipv4" ? "/usr/sbin/iptables-restore" : "/usr/sbin/ip6tables-restore", ["--wait", "5", "--noflush"], script);
  }
  private guarded(program: string, args: string[], input?: string) {
    return this.launch([this.config.helper, this.namespacePath, this.initialInode, this.privateInode, String(process.getuid?.()), program, ...args], input);
  }
  private launch(args: string[], input?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const uid = process.getuid?.(), child = spawn(join(this.config.rootlessDirectory, "bin/dockerd-rootless-setuptool.sh"), ["--", "nsenter", ...args], {
        cwd: this.config.home, detached: true, stdio: ["pipe", "pipe", "pipe", this.state.lockDescriptor],
        env: { HOME: this.config.home, USER: this.username, LOGNAME: this.username, LANG: "C.UTF-8", PATH: `${this.config.rootlessDirectory}/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
          XDG_RUNTIME_DIR: `/run/user/${uid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`, DOCKER_HOST: `unix:///run/user/${uid}/docker.sock` },
      });
      const stdin = child.stdin, stdout = child.stdout, stderr = child.stderr;
      const kill = () => { if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) reject(hold()); } };
      if (!stdin || !stdout || !stderr) { kill(); reject(hold()); return; }
      let out = "", err = "", bytes = 0;
      const timer = setTimeout(() => { kill(); reject(hold()); }, 10000);
      stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 131072) { kill(); reject(hold()); } else out += chunk.toString("utf8"); });
      stderr.on("data", (chunk: Buffer) => { err = (err + chunk.toString("utf8")).slice(-4096); });
      child.once("error", () => { clearTimeout(timer); reject(hold()); });
      child.once("close", status => { clearTimeout(timer); resolve({ status, stdout: out, stderr: err }); });
      stdin.on("error", () => {}); stdin.end(input);
    });
  }
}
