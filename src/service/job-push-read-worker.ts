import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { BrokerGitRepository } from "./job-broker-git.ts";
import { BrokerWireReader } from "./job-broker-wire.ts";
import { gitPushRef } from "./job-git-network.ts";
import { pushReadPermissionTarget } from "./job-push-readback-contract.ts";
import { maximumPushReadWorkerInputBytes, pushReadWorkerInput, pushReadWorkerOutput } from "./job-push-read-worker-contract.ts";
import { brokerWorkerRoot as root, openBrokerWorkerCredentials } from "./job-broker-worker-session.ts";

const refused = () => new Error("broker_read_unproven");
async function observe(input: z.infer<typeof pushReadWorkerInput>): Promise<z.infer<typeof pushReadWorkerOutput>["observation"]> {
  const { plan } = input.permission, ref = gitPushRef(plan);
  let git: Awaited<ReturnType<typeof BrokerGitRepository.open>>;
  try { git = await BrokerGitRepository.open({ directory: join(root, "work/repository"), format: plan.target.format, maxBytes: input.maxBytes }); }
  catch { return { kind: "unavailable", ref, reason: "workspace_unavailable" }; }
  try {
    let network: Awaited<ReturnType<typeof openBrokerWorkerCredentials>>;
    try { network = await openBrokerWorkerCredentials(input, () => {}); }
    catch { return { kind: "unavailable", ref, reason: "authentication_unproven" }; }
    try {
      try {
        const observation = await git.inspectPush(plan, network.value);
        return { ...observation, ref };
      } catch { return { kind: "unavailable", ref, reason: "transport_unproven" }; }
    } finally { await network.close(); }
  } finally { await git.close(); }
}
async function retain(output: z.infer<typeof pushReadWorkerOutput>) {
  const directory = join(root, "output"), temporary = join(directory, `.result-${randomUUID()}`);
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
  try { await file.writeFile(JSON.stringify(output)); await file.sync(); } finally { await file.close(); }
  await rename(temporary, join(directory, "result.json"));
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await parent.sync(); } finally { await parent.close(); }
}
if (import.meta.main) {
  try {
    const uid = process.getuid?.();
    if (uid === undefined || uid < 1000 || process.geteuid?.() !== uid || process.env.HOME !== root + "/home" || process.env.TMPDIR !== root + "/tmp") throw refused();
    const reader = new BrokerWireReader(process.stdin);
    const input = pushReadWorkerInput.parse(await reader.jsonHeader(maximumPushReadWorkerInputBytes)); await reader.end();
    const observation = await observe(input);
    await retain(pushReadWorkerOutput.parse({ version: 1, target: pushReadPermissionTarget(input.permission), observation }));
  } catch {
    process.stderr.write('{"event":"crew.broker.read_worker_refused","code":"broker_read_unproven"}\n'); process.exitCode = 1;
  }
}
