import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { BrokerGitRepository } from "./job-broker-git.ts";
import { BrokerWireReader } from "./job-broker-wire.ts";
import { gitPushRef } from "./job-git-network.ts";
import { pushReadPermissionTarget } from "./job-publication-readback-contract.ts";
import { maximumPushReadWorkerInputBytes, pushReadWorkerInput, publicationReadWorkerInput, publicationReadWorkerOutput, metadataReadWorkerInput, metadataReadWorkerOutput } from "./job-push-read-worker-contract.ts";
import { brokerWorkerRoot as root, openBrokerWorkerCredentials, requireBrokerGitHubProgram } from "./job-broker-worker-session.ts";
import { JobGitHub, GitHubBrokerRefused } from "./job-github.ts";
import { githubCompactPullFor, githubCompactCommentFor } from "./job-github-contract.ts";
import { metadataReadObservation } from "./job-publication-readback-contract.ts";

const refused = () => new Error("broker_read_unproven");
async function observe(input: z.infer<typeof pushReadWorkerInput>): Promise<z.infer<typeof publicationReadWorkerOutput>["observation"]> {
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
async function observeMetadata(input:z.infer<typeof metadataReadWorkerInput>):Promise<z.infer<typeof metadataReadWorkerOutput>["observation"]> {
  await requireBrokerGitHubProgram();
  const github=await JobGitHub.open({directory:root+"/tmp",token:input.credentials.token});
  try {
    try {
      let candidate:unknown;
      if(input.recipe.kind==="publication_draft") {
        const observed=await github.inspectDraft(input.recipe.plan);
        candidate=observed.kind==="verified" ? {kind:"verified",facts:{kind:"publication_draft",pull:githubCompactPullFor(observed.pull)}} : observed;
      } else {
        const observed=await github.inspectComment(input.recipe.plan);
        candidate=observed.kind==="verified" ? {kind:"verified",facts:{kind:"publication_reply",comment:githubCompactCommentFor(observed.comment)}} : observed;
      }
      const parsed=metadataReadObservation.safeParse(candidate);
      return parsed.success ? parsed.data : {kind:"unavailable",reason:"malformed_response"};
    } catch(error) {
      if(error instanceof GitHubBrokerRefused && error.code==="github_conflict")return {kind:"conflict"};
      return {kind:"unavailable",reason:error instanceof GitHubBrokerRefused && error.code==="github_read_limit" || error instanceof SyntaxError ? "malformed_response" : "transport_unproven"};
    }
  } finally {await github.close();}
}
async function retain(output: z.infer<typeof publicationReadWorkerOutput>) {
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
    const input = publicationReadWorkerInput.parse(await reader.jsonHeader(maximumPushReadWorkerInputBytes)); await reader.end();
    const observation = input.version===1 ? await observe(input) : await observeMetadata(input);
    await retain(publicationReadWorkerOutput.parse({ version: input.version, target: pushReadPermissionTarget(input.permission), observation }));
  } catch {
    process.stderr.write('{"event":"crew.broker.read_worker_refused","code":"broker_read_unproven"}\n'); process.exitCode = 1;
  }
}
