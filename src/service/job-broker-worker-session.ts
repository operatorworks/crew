import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { gitNetworkCredentials } from "./job-git-network.ts";
import type { brokerCredentialMaterial } from "./job-broker-credential-contract.ts";
import type { brokerWorkerPrograms } from "./job-broker-program-contract.ts";

export const brokerWorkerRoot = "/run/crew-worker";
const execute = promisify(execFile), root = brokerWorkerRoot;
export const brokerWorkerEnvironment = { PATH: "/usr/bin:/bin", HOME: root + "/home", TMPDIR: root + "/tmp", LANG: "C.UTF-8", TZ: "UTC",
  GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "disabled", DO_NOT_TRACK: "1", GOTELEMETRY: "off",
  SSH_ASKPASS: "/bin/false", SSH_ASKPASS_REQUIRE: "never", DISPLAY: "" };
const refused = () => new Error("broker_worker_unproven");
export async function requireBrokerWorkerProgram(path: string, executable: boolean) {
  if (await realpath(path) !== path) throw refused();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const metadata = await lstat(parent);
    if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o022)) throw refused();
    if (parent === "/") break;
  }
  const metadata = await lstat(path);
  if (metadata.uid !== 0 || (metadata.mode & 0o022) || (executable ? !metadata.isFile() || !(metadata.mode & 0o111) : !metadata.isDirectory())) throw refused();
}
export async function requireBrokerGitHubProgram() {
  await requireBrokerWorkerProgram("/usr/bin/gh",true);
  const version=await execute("/usr/bin/gh",["--version"],{env:brokerWorkerEnvironment,timeout:10000,killSignal:"SIGKILL",maxBuffer:8192});
  if(!version.stdout.startsWith("gh version 2.106.0 "))throw refused();
}
async function privateFile(name: string, bytes: string) {
  const path = join(root, "home", name), file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(bytes); } finally { await file.close(); } return path;
}
export async function openBrokerWorkerCredentials(input: { credentials: z.infer<typeof brokerCredentialMaterial>; programs: z.infer<typeof brokerWorkerPrograms> },
  observe: (phase: "credentials" | "ssh_agent") => void) {
  observe("credentials");
  const material = input.credentials;
  if (material.kind === "none") throw refused();
  if (material.kind === "https") {
    await requireBrokerWorkerProgram(input.programs.credentialHelper, true);
    return { value: gitNetworkCredentials.parse({ kind: "https", token: material.token, helper: input.programs.credentialHelper, certificateFile: null, proxy: null }),
      close: async () => {} };
  }
  // The selected private key goes to a fresh, foreground agent over stdin.
  // Only its public identity and public known_hosts data touch private storage.
  await requireBrokerWorkerProgram("/usr/bin/ssh-agent", true); await requireBrokerWorkerProgram("/usr/bin/ssh-add", true);
  observe("ssh_agent");
  const socket = root + "/tmp/agent.sock", agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", socket], { env: brokerWorkerEnvironment, stdio: "ignore" });
  let failed = false; agent.once("error", () => { failed = true; });
  const closed = new Promise<void>(resolve => agent.once("close", () => resolve()));
  const close = async () => { agent.kill("SIGKILL"); await closed; };
  try {
    for (let count = 0;;count++) {
      if (failed || agent.exitCode !== null || agent.signalCode !== null || count === 200) throw refused();
      try { if ((await lstat(socket)).isSocket()) break; } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      await delay(10);
    }
    const selectedEnv = { ...brokerWorkerEnvironment, SSH_AUTH_SOCK: socket };
    await new Promise<void>((resolve, reject) => {
      const child = execFile("/usr/bin/ssh-add", ["-"], { env: selectedEnv, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 8192 }, error => error ? reject(refused()) : resolve());
      child.stdin?.on("error", () => {}); child.stdin?.end(material.privateKey);
    });
    const keys = (await execute("/usr/bin/ssh-add", ["-L"], { env: selectedEnv, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 8192 })).stdout.trim().split("\n");
    if (keys.length !== 1) throw refused();
    const key = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,3})(?: [^\r\n]*)?$/.exec(keys[0] ?? "");
    if (!key) throw refused();
    const identityFile = await privateFile("identity.pub", `${key[1]} ${key[2]}\n`), knownHostsFile = await privateFile("known_hosts", material.knownHosts);
    return { value: gitNetworkCredentials.parse({ kind: "ssh", identityFile, knownHostsFile, agentSocket: socket }), close };
  } catch { await close(); throw refused(); }
}

