import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, chown, mkdir, readFile, readdir, rm, rmdir, statfs, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { JobWorkspaces } from "../../src/service/job-workspace-client.ts";
import type { candidateReceipt } from "../../src/service/job-candidate-contract.ts";
import type { workspaceClientConfiguration } from "../../src/service/job-workspace-client.ts";

export async function qualifyBrokerDispatch(workspaces: z.infer<typeof workspaceClientConfiguration>, candidate: z.infer<typeof candidateReceipt>) {
  assert.equal(process.getuid?.(), 0);
  const base = "/var/lib/crew-candidate-allocator-proof", prefix = "/opt/crew-candidate-allocator";
  const cgroups = "/sys/fs/cgroup", cgroupRoot = join(cgroups, "crew-broker-dispatch-fixture");
  assert.notEqual((await statfs(cgroups)).type, 0x63677270);
  const sql: unknown = JSON.parse(await readFile("/run/crew-broker-dispatch-owned.json", "utf8"));
  const state = join(base, "broker-state"), credentialsFile = join(base, "selected-hosts.yml"), path = join(base, "broker-config.json");
  const command = (file: string, args: string[]) => execFileSync(file, args, { env: {}, encoding: "utf8", timeout: 10000 });
  await mkdir(state, { mode: 0o700 });
  await writeFile(credentialsFile, "github.com:\n  user: fixture\n  oauth_token: fixture_selected_must_not_be_read_123456\n", { mode: 0o600 });
  await chown(credentialsFile, 1000, 1000); await utimes(credentialsFile, 1, new Date());
  for (const directory of ["/", "/var", "/var/lib", "/opt", prefix, prefix + "/bin", prefix + "/tests", prefix + "/tests/proof", prefix + "/src", prefix + "/src/service", prefix + "/hooks"]) {
    await chown(directory, 0, 0); await chmod(directory, 0o755);
  }
  const client = new JobWorkspaces(workspaces), lease = await client.allocateBroker(candidate.jobId);
  await writeFile(path, JSON.stringify({ sql, directory: state, executionUid: 1000, credentialsFile, workspaces, lease, candidate,
    dispatch: { cgroupRoot, credentialUid: 2000, credentialGid: 2000, launcher: prefix + "/bin/job-broker-launch", node: prefix + "/bin/node",
      worker: prefix + "/src/service/job-broker-worker.ts", programs: { credentialHelper: prefix + "/bin/job-git-credential", hooksDirectory: prefix + "/hooks" } } }), { mode: 0o600 });
  command("/bin/mount", ["-t", "cgroup2", "none", cgroups]);
  let child: ReturnType<typeof spawn> | null = null, closed: Promise<unknown[]> | null = null;
  try {
    await writeFile(join(cgroups, "cgroup.subtree_control"), "+cpu +memory +pids");
    await mkdir(cgroupRoot, { mode: 0o700 }); await writeFile(join(cgroupRoot, "cgroup.subtree_control"), "+cpu +memory +pids");
    child = spawn(prefix + "/bin/job-broker-service-launch", [state, prefix + "/bin/node", prefix + "/tests/proof/broker-dispatch-driver.mts", path], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
    closed = once(child, "close"); let stdout = "", stderr = "";
    child.stdout?.on("data", bytes => { stdout += bytes.toString(); assert.ok(Buffer.byteLength(stdout) < 32768); });
    child.stderr?.on("data", bytes => { stderr += bytes.toString(); assert.ok(Buffer.byteLength(stderr) < 65536); });
    await closed; assert.equal(child.exitCode, 0, stderr);
    return z.strictObject({ productionDispatch: z.literal("passed"), actualSqlClaimRefused: z.literal(true), gatedNativeScopes: z.literal(3), selectedCredentialNeverRead: z.literal(true),
      noWorkerRepositoryOrResult: z.literal(true), duplicateDidNotLaunch: z.literal(true), stopWaitedForActualSqlAndCandidateDescriptors: z.literal(true),
      sourceDescriptorsClosed: z.literal(true), allThreeScopesPhysicallyDead: z.literal(true), newBrokerCatalogTools: z.literal("not_enabled") }).parse(JSON.parse(stdout));
  } finally {
    child?.kill("SIGKILL"); if (closed) await closed;
    for (const name of await readdir(cgroupRoot)) if (name.startsWith("crew-attempt-")) {
      const scope = join(cgroupRoot, name); await writeFile(join(scope, "cgroup.kill"), "1");
      for (let tries = 0; ; tries++) {
        if (!(await readFile(join(scope, "cgroup.procs"), "utf8")).trim() && /^populated 0$/m.test(await readFile(join(scope, "cgroup.events"), "utf8"))) break;
        assert.ok(tries < 500); await delay(10);
      }
      await rmdir(scope);
    }
    await rmdir(cgroupRoot); command("/bin/umount", [cgroups]); await rm(credentialsFile); await rm(path); await rm(state, { recursive: true });
  }
}
