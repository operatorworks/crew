import { constants } from "node:fs";
import { lstat, open, realpath, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { BrokerGitRepository } from "./job-broker-git.ts";
import { GitHubBrokerRefused, JobGitHub } from "./job-github.ts";
import { githubCommentBinding, githubPullBinding } from "./job-github-contract.ts";
import { gitNetworkCredentials } from "./job-git-network.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerTarget, brokerRecipeViewMode } from "./job-broker-contract.ts";
import { brokerWorkerFacts, brokerWorkerOutput, brokerWorkerResult, brokerWorkerPhase, brokerWorkerDiagnostic, type brokerWorkerInput } from "./job-broker-worker-contract.ts";
import { BrokerWireReader } from "./job-broker-wire.ts";
import { verifyPublicationSource, publicationPrewriteCheck } from "./job-publication-verification.ts";

const execute = promisify(execFile), root = "/run/crew-worker", repository = join(root, "work/repository");
let phase: z.infer<typeof brokerWorkerPhase> = "input";
const env = { PATH: "/usr/bin:/bin", HOME: root + "/home", TMPDIR: root + "/tmp", LANG: "C.UTF-8", TZ: "UTC",
  GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "disabled", DO_NOT_TRACK: "1", GOTELEMETRY: "off",
  SSH_ASKPASS: "/bin/false", SSH_ASKPASS_REQUIRE: "never", DISPLAY: "" };
const refused = () => new Error("broker_worker_unproven");
async function program(path: string, executable: boolean) {
  if (await realpath(path) !== path) throw refused();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const metadata = await lstat(parent);
    if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o022)) throw refused();
    if (parent === "/") break;
  }
  const metadata = await lstat(path);
  if (metadata.uid !== 0 || (metadata.mode & 0o022) || (executable ? !metadata.isFile() || !(metadata.mode & 0o111) : !metadata.isDirectory())) throw refused();
}
async function privateFile(name: string, bytes: string) {
  const path = join(root, "home", name), file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(bytes); } finally { await file.close(); } return path;
}
async function credentials(input: z.infer<typeof brokerWorkerInput>) {
  phase = "credentials";
  const material = input.credentials;
  if (material.kind === "none") throw refused();
  if (material.kind === "https") {
    await program(input.programs.credentialHelper, true);
    return { value: gitNetworkCredentials.parse({ kind: "https", token: material.token, helper: input.programs.credentialHelper, certificateFile: null, proxy: null }),
      close: async () => {} };
  }
  // The selected private key goes to a fresh, foreground agent over stdin.
  // Only its public identity and public known_hosts data touch private storage.
  await program("/usr/bin/ssh-agent", true); await program("/usr/bin/ssh-add", true);
  phase = "ssh_agent";
  const socket = root + "/tmp/agent.sock", agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", socket], { env, stdio: "ignore" });
  let failed = false; agent.once("error", () => { failed = true; });
  const closed = new Promise<void>(resolve => agent.once("close", () => resolve()));
  const close = async () => { agent.kill("SIGKILL"); await closed; };
  try {
    for (let count = 0;;count++) {
      if (failed || agent.exitCode !== null || agent.signalCode !== null || count === 200) throw refused();
      try { if ((await lstat(socket)).isSocket()) break; } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      await delay(10);
    }
    const selectedEnv = { ...env, SSH_AUTH_SOCK: socket };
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

async function run(input: z.infer<typeof brokerWorkerInput>, reader: BrokerWireReader): Promise<z.infer<typeof brokerWorkerFacts>> {
  const recipe = input.intent.prepared.recipe;
  if (input.kind === "candidate_commit") {
    if (recipe.kind !== "commit") throw refused();
    phase = "repository"; const git = await BrokerGitRepository.create({ directory: repository, format: recipe.plan.format, maxBytes: input.maxBytes });
    try {
      phase = "candidate_import"; const imported = await git.importCandidate(input.manifest, entry => reader.blob(entry.bytes));
      await reader.end();
      phase = "commit";
      const committed = await git.commit(recipe.plan);
      const sourceTree = input.intent.prepared.version === 2 ? await git.retainSourceTree({ sourceId: input.intent.operationId, commit: committed.commit }) : null;
      const retained = sourceTree && input.intent.prepared.version === 2 ? { commitId: input.intent.prepared.commitId,
        sourceTree, configuration: await git.retainConfiguration(sourceTree) } : {};
      return brokerWorkerFacts.parse({ kind: "commit", ...committed, manifestDigest: imported.manifestDigest, ...retained });
    } finally { await git.close(); }
  }
  await reader.end();
  switch (recipe.kind) {
    case "commit": throw refused();
    case "fetch": case "push": case "export_bundle": {
      const format = recipe.kind === "fetch" ? ("expected" in recipe.plan ? recipe.plan.expected.format : "sha1") : recipe.kind === "push" ? recipe.plan.target.format : recipe.tip.format;
      phase = "repository";
      const git = await (recipe.kind === "fetch" ? BrokerGitRepository.create : BrokerGitRepository.open).call(BrokerGitRepository,
        { directory: repository, format, maxBytes: input.maxBytes });
      try {
        if (recipe.kind === "export_bundle") return brokerWorkerFacts.parse({ kind: recipe.kind, bundle: await git.exportBundle({ bundleId: recipe.bundleId, commit: recipe.tip }) });
        if (input.intent.prepared.version === 3) await verifyPublicationSource(git,input.intent.prepared);
        const network = await credentials(input);
        try {
          if (recipe.kind === "fetch") {
            phase = "fetch";
            const plan = "expected" in recipe.plan ? recipe.plan : await git.resolveFetch(recipe.plan, network.value);
            const { expected: _expected, ...selection } = plan;
            const jobBranch = await git.inspectBranch({ ...selection, branch: `codex/crew-${plan.jobId}` }, network.value);
            const fetched = await git.fetch(plan, network.value);
            const sourceTree = await git.retainSourceTree({ sourceId: recipe.plan.operationId, commit: fetched.commit });
            return brokerWorkerFacts.parse({ kind: recipe.kind, ...fetched, jobBranch, sourceTree,
              configuration: await git.retainConfiguration(sourceTree), bundle: await git.exportBundle({ bundleId: recipe.plan.operationId, commit: fetched.commit }) });
          }
          await program(input.programs.hooksDirectory, false); await program(join(input.programs.hooksDirectory, "pre-push"), true);
          if (input.intent.prepared.version === 3) {
            const source=input.intent.prepared.source;
            const refusal=await publicationPrewriteCheck(git,{plan:recipe.plan,baseRef:source.baseRef,expectedBase:source.remoteBase.sourceTree.commit},network.value);
            if (refusal) return refusal;
          }
          phase = "push";
          const pushed = await git.push(recipe.plan, { credentials: network.value, hooksDirectory: input.programs.hooksDirectory });
          phase = "readback"; const readback = await git.inspectPush(recipe.plan, network.value); if (readback.kind !== "verified") throw refused();
          return brokerWorkerFacts.parse({ kind: recipe.kind, ...pushed, readback });
        } finally { await network.close(); }
      } finally { await git.close(); }
    }
    case "create_draft": case "reply": case "read_issue": case "read_pull": case "read_pulls": case "read_comments": {
      if (input.credentials.kind !== "https") throw refused();
      phase = "github";
      phase="github_program"; await program("/usr/bin/gh", true);
      phase="github_version"; const version = await execute("/usr/bin/gh", ["--version"], { env, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 8192 });
      if (!version.stdout.startsWith("gh version 2.106.0 ")) throw refused();
      phase="github_directory"; const github = await JobGitHub.open({ directory: root + "/tmp", token: input.credentials.token });
      try {
        phase="github";
        switch (recipe.kind) {
          case "create_draft": return brokerWorkerFacts.parse({ kind: recipe.kind, pull: await github.createDraft(recipe.plan) });
          case "reply": return brokerWorkerFacts.parse({ kind: recipe.kind, comment: await github.createComment(recipe.plan) });
          case "read_issue": case "read_pull": case "read_pulls": case "read_comments": {
            const principal = await github.principal(), repository = await github.repository(recipe.plan.repository);
            switch (recipe.kind) {
              case "read_issue": return brokerWorkerFacts.parse({ kind: recipe.kind, principal, repository, issue: await github.issue(recipe.plan) });
              case "read_pull": {
                const pull = await github.pull(recipe.plan); if (pull.base.repo?.id !== repository.id) throw refused();
                return brokerWorkerFacts.parse({ kind: recipe.kind, principal, repository, pull });
              }
              case "read_pulls": {
                const pulls = await github.pulls(recipe.plan);
                if (pulls.some(pull => !githubPullBinding(pull, recipe.plan.repository) || pull.base.repo?.id !== repository.id)) throw refused();
                return brokerWorkerFacts.parse({ kind: recipe.kind, principal, repository, pulls });
              }
              case "read_comments": {
                const pull = await github.pull(recipe.plan), comments = await github.comments(recipe.plan);
                if (pull.base.repo?.id !== repository.id || comments.some(comment => !githubCommentBinding(comment, recipe.plan.repository, recipe.plan.number))) throw refused();
                return brokerWorkerFacts.parse({ kind: recipe.kind, principal, repository, pull, comments });
              }
              default: { const exhaustive: never = recipe; return exhaustive; }
            }
          }
          default: { const exhaustive: never = recipe; return exhaustive; }
        }
      } finally { await github.close(); }
    }
    default: { const exhaustive: never = recipe; return exhaustive; }
  }
}
async function retain(input: z.infer<typeof brokerWorkerInput>, facts: z.infer<typeof brokerWorkerFacts>) {
  phase = "result";
  const output = brokerWorkerOutput.parse({ version: 1, target: brokerTarget.strip().parse(input.intent), recipeDigest: canonicalDigest(input.intent.prepared.recipe), facts, result: brokerWorkerResult(facts) });
  const directory = root + "/output", temporary = join(directory, `.result-${randomUUID()}`);
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
  try { await file.writeFile(JSON.stringify(output)); await file.sync(); } finally { await file.close(); }
  await rename(temporary, join(directory, "result.json"));
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await parent.sync(); } finally { await parent.close(); }
}
if (import.meta.main) {
  try {
    const uid = process.getuid?.(); if (uid === undefined || uid < 1000 || process.geteuid?.() !== uid || process.env.HOME !== root + "/home" || process.env.TMPDIR !== root + "/tmp") throw refused();
    const reader = new BrokerWireReader(process.stdin), input = await reader.header();
    let facts: z.infer<typeof brokerWorkerFacts>;
    try { facts = await run(input, reader); }
    catch(error) {
      const recipe = input.intent.prepared.recipe;
      if (brokerRecipeViewMode(recipe) !== "read_only") throw refused();
      const reason=error instanceof GitHubBrokerRefused ? error.code : error instanceof z.ZodError ? "invalid_read_data" :
        error instanceof Error && "code" in error ? error.code : "broker_read_unproven";
      const diagnostic=brokerWorkerDiagnostic.safeParse({event:"crew.broker.read_refused",phase,reason,...(error instanceof GitHubBrokerRefused && error.networkFailure ? {networkFailure:error.networkFailure}:{} )});
      process.stderr.write(JSON.stringify(diagnostic.success?diagnostic.data:{event:"crew.broker.read_refused",phase,reason:"broker_read_unproven"})+"\n");
      facts = brokerWorkerFacts.parse({ kind: "read_failed", recipe: recipe.kind, code: "broker_read_failed" });
    }
    await retain(input, facts);
  } catch {
    process.stderr.write(JSON.stringify({ event: "crew.broker.worker_refused", code: "broker_worker_unproven", phase }) + "\n"); process.exitCode = 1;
  }
}
