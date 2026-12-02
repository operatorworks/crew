import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { RuntimeState, RuntimeRefused } from "../../../src/service/job-runtime-state.ts";
import { JobDocker, dockerConfiguration } from "../../../src/service/job-docker.ts";
import { JobWorkspaces, workspaceClientConfiguration } from "../../../src/service/job-workspace-client.ts";
import { JobRuntime, type JobNetworks } from "../../../src/service/job-runtime.ts";

const config = z.strictObject({ directory: z.string(), installationId: z.uuid(), policyDigest: z.string(),
  networkPolicyDigest: z.string(),
  docker: dockerConfiguration, workspaces: workspaceClientConfiguration, jobs: z.tuple([z.uuid(), z.uuid()]), output: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const docker = (...args: string[]) => execFileSync("/opt/crew-rootless-probe-29.10.1/bin/docker", args, {
  encoding: "utf8", timeout: 15000, env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", DOCKER_HOST: `unix://${config.docker.socket}` }, maxBuffer: 1024 ** 2 });
// This proof runs local file/command effects only. Its actual internal bridges
// have no proxy process or public dependency traffic; production egress remains
// a separate integration gate, not a claimed capability of this fixture.
const networks: JobNetworks = {
  policyDigest: config.networkPolicyDigest,
  async acquire(jobId) {
    const index = config.jobs.indexOf(jobId); if (index < 0) throw new Error("Unexpected fixture job");
    const name = `crew-job-${jobId}`;
    const observation = z.array(z.object({ Internal: z.literal(true), EnableIPv6: z.literal(true), Labels: z.object({ "crew.runtime-fixture": z.literal(config.installationId) }) })).length(1)
      .parse(JSON.parse(docker("network", "inspect", name)));
    if (!observation.length) throw new Error("Missing isolated fixture network");
    return { jobId, name, proxy: `http://10.240.${index + 1}.2:8080` };
  },
  async release(jobId) { if (!config.jobs.includes(jobId)) throw new Error("Unexpected fixture job"); },
};
const state = await RuntimeState.open({ directory: config.directory, installationId: config.installationId, policyDigest: config.policyDigest });
const runtime = new JobRuntime({ state, docker: await JobDocker.open(config.docker, config.installationId), workspaces: new JobWorkspaces(config.workspaces), networks });
await runtime.preflight();
process.stdout.write('{"ready":true}\n');
for await (const line of createInterface({ input: process.stdin })) {
  const input = z.strictObject({ action: z.enum(["adopt", "dispatch", "status", "acknowledge", "terminate", "quiesce"]), value: z.unknown() }).parse(JSON.parse(line));
  try {
    let result: unknown;
    switch (input.action) {
      case "adopt": result = await runtime.adopt(input.value); break;
      case "dispatch": result = await runtime.dispatch(input.value); break;
      case "status": result = await runtime.status(input.value); break;
      case "acknowledge": result = await runtime.acknowledge(input.value); break;
      case "terminate": result = await runtime.terminate(input.value); break;
      case "quiesce": await runtime.quiesce(input.value); result = null; break;
    }
    process.stdout.write(JSON.stringify({ result }) + "\n");
  } catch (error) {
    if (!(error instanceof RuntimeRefused)) throw error;
    process.stdout.write(JSON.stringify({ code: error.code }) + "\n");
  }
}
