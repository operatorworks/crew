import { execFile } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse, type ClientRequest } from "node:http";
import { request as httpsRequest, Agent } from "node:https";
import { lstat, mkdtemp, open, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { collectGitHubWatch } from "./job-github-watch.ts";
import { githubWatchValidator, type GitHubWatchResponse } from "./job-github-watch-contract.ts";
import { githubPublicationReadPlan, githubPublicationObservation, githubPublicationObservationMatches,
  githubPublicationDraftPlan, githubPublicationReplyPlan, githubPublicationWriteObservationMatches } from "./job-github-publication-contract.ts";
import { githubRepositorySchema, githubBranchSchema as githubBranch } from "@birbcrew/client/contract";
import { recoveryGitHubObservation, recoveryGitHubReference, recoveryGitHubMarker } from "./recovery-github-contract.ts";
import { draftPullPlan, conversationCommentPlan, githubPrincipal, githubIssue, githubPull, githubConversationComment,
  githubNetworkFailure, githubRepositoryName, githubPullBinding, githubCommentBinding, githubRepositoryFacts, githubPublicationBody, githubCompactPullFor, githubCompactCommentFor, reconcileDraftPull, reconcileConversationComment } from "./job-github-contract.ts";

export const githubApiVersion = "2026-03-10";
const maximumResponseBytes = 8 * 1024 ** 2, maximumRequestBytes = 512 * 1024, maximumPages = 64;
const number = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const repositoryNumber = z.strictObject({ repository: githubRepositorySchema, number });
const repositoryBranch = z.strictObject({repository:githubRepositorySchema,branch:githubBranch});
const branchReference = z.object({ref:z.string().min(1).max(512),object:z.object({type:z.literal("commit"),sha:z.string().regex(/^[a-f0-9]{40}$/)})});
const configuration = z.strictObject({ directory: z.string().refine(value => isAbsolute(value) && value !== "/" && !value.includes("\0")),
  token: z.string().regex(/^[A-Za-z0-9_-]{20,512}$/) });
export class GitHubBrokerRefused extends Error {
  readonly code: "github_unavailable" | "github_conflict" | "github_read_limit";
  readonly networkFailure?: z.infer<typeof githubNetworkFailure>;
  readonly retryAfterMs?: number;
  constructor(code: GitHubBrokerRefused["code"], networkFailure?: z.infer<typeof githubNetworkFailure>, retryAfterMs?: number) { super(code); this.name = "GitHubBrokerRefused"; this.code = code;this.networkFailure=networkFailure;this.retryAfterMs=retryAfterMs; }
}
const unavailable = () => new GitHubBrokerRefused("github_unavailable");
const conflict = () => new GitHubBrokerRefused("github_conflict");

/** Credentialed recipes run only inside the gated broker worker. The token
 * comes from its trusted credential loader, never IPC or model arguments.
 * There is no public endpoint, arbitrary gh argv, or automatic write retry. */
export class JobGitHub {
  private readonly config: z.infer<typeof configuration>;
  private readonly agent: Agent;
  private readonly root: FileHandle;
  private readonly ownAgent: boolean;
  private constructor(config: z.infer<typeof configuration>,root: FileHandle,agent: Agent | undefined) {
    this.config = config; this.root = root; this.ownAgent = agent === undefined; this.agent = agent ?? new Agent({ keepAlive: false });
  }
  static async open(input: unknown,network?: { agent: Agent }) {
    const config = configuration.parse(input), root = await open(config.directory,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const client = new JobGitHub(config,root,network?.agent); await client.verifyDirectory(); return client;
    } catch (error) { await root.close(); throw error; }
  }
  async close() { if (this.ownAgent) this.agent.destroy(); await this.root.close(); }
  private async verifyDirectory() {
    const metadata = await lstat(this.config.directory), pinned = await this.root.stat();
    const uid = process.getuid?.();
    if (uid === undefined || uid < 1000 || process.geteuid?.() !== uid ||
        !metadata.isDirectory() || metadata.uid !== uid || (metadata.mode & 0o7777) !== 0o700 ||
        metadata.dev !== pinned.dev || metadata.ino !== pinned.ino || await realpath(this.config.directory) !== this.config.directory) throw conflict();
  }
  private async invoke(method: "GET" | "POST",path: string,body: object | null = null, missing: "refuse" | "absent" = "refuse",
    watch?: { validator: z.infer<typeof githubWatchValidator> | null }): Promise<GitHubWatchResponse> {
    await this.verifyDirectory();
    if (watch && (method !== "GET" || body !== null)) throw conflict();
    const validator = watch?.validator === null || watch === undefined ? null : githubWatchValidator.parse(watch.validator);
    const conditionalHeaders = { ...(validator?.etag ? { "If-None-Match": validator.etag } : {}),
      ...(!validator?.etag && validator?.lastModified ? { "If-Modified-Since": validator.lastModified } : {}) };
    const directory = await mkdtemp(join(this.config.directory,".crew-gh-")), socket = join(directory,"api.sock");
    const payload = body === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)), token = this.config.token;
    let forwardFailure:unknown;
    const observedResponse = z.object({ status: number, link: z.string().max(16384).nullable(), body: z.instanceof(Buffer),
      etag: githubWatchValidator.shape.etag, lastModified: githubWatchValidator.shape.lastModified,
      pollIntervalMs: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(), retryAfterMs: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable() });
    let calls = 0, response: z.infer<typeof observedResponse> | null = null;
    const active = new Set<ClientRequest>();
    const server = createServer((request,reply) => { void forward(request,reply).catch(error => { forwardFailure=error;if (!reply.headersSent) reply.writeHead(502); reply.end(); }); });
    const forward = async (incoming: IncomingMessage,reply: ServerResponse) => {
      // gh follows redirects itself. Its private Unix transport therefore goes
      // through this one-request adapter, whose fixed HTTPS request cannot.
      if (++calls !== 1 || incoming.method !== method || incoming.url !== path || incoming.headers.host !== "api.github.com" ||
          incoming.headers.authorization !== `token ${token}` || incoming.headers["x-github-api-version"] !== githubApiVersion ||
          incoming.headers["if-none-match"] !== conditionalHeaders["If-None-Match"] ||
          incoming.headers["if-modified-since"] !== conditionalHeaders["If-Modified-Since"]) throw conflict();
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of incoming) {
        if (!Buffer.isBuffer(chunk)) throw conflict(); bytes += chunk.length; if (bytes > maximumRequestBytes) throw conflict(); chunks.push(chunk);
      }
      if (!Buffer.concat(chunks).equals(payload)) throw conflict();
      const observed = await new Promise<z.infer<typeof observedResponse>>((resolve,reject) => {
        const upstream = httpsRequest({ hostname: "api.github.com", port: 443, method, path, agent: this.agent, rejectUnauthorized: true,
          headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": githubApiVersion, Authorization: `Bearer ${token}`,
            "User-Agent": "Crew-Broker", ...conditionalHeaders, ...(body === null ? {} : { "Content-Type": "application/json", "Content-Length": payload.length }) } },result => {
          const status = result.statusCode ?? 0;
          if ((status < 200 || status >= 300) && !(method === "GET" && missing === "absent" && status === 404) &&
              !(watch && [304,403,429].includes(status))) { result.resume(); reject(unavailable()); return; }
          const chunks: Buffer[] = []; let bytes = 0;
          result.on("data",(chunk: unknown) => {
            if (!Buffer.isBuffer(chunk)) { upstream.destroy(unavailable()); return; }
            bytes += chunk.length; if (bytes > maximumResponseBytes) { upstream.destroy(new GitHubBrokerRefused("github_read_limit")); return; } chunks.push(chunk);
          });
          result.once("error",reject);
          result.once("end",() => {
            const link = result.headers.link ?? null;
            if (link !== null && typeof link !== "string") { reject(conflict()); return; }
            const seconds = (value: string | string[] | undefined) => typeof value === "string" && /^\d{1,12}$/.test(value) ? Number(value) * 1000 : null;
            const retry = seconds(result.headers["retry-after"]), reset = result.headers["x-ratelimit-remaining"] === "0" ? seconds(result.headers["x-ratelimit-reset"]) : null;
            const rateLimited = status === 429 || status === 403 && (retry !== null || reset !== null);
            const metadata = observedResponse.safeParse({ status, link, body: Buffer.concat(chunks),
              etag: watch ? result.headers.etag ?? null : null, lastModified: watch ? result.headers["last-modified"] ?? null : null,
              pollIntervalMs: watch ? seconds(result.headers["x-poll-interval"]) : null,
              retryAfterMs: watch && rateLimited ? Math.max(60_000, retry ?? 0, reset === null ? 0 : reset - Date.now()) : null });
            if (!metadata.success) { reject(conflict()); return; }
            resolve(metadata.data);
          });
        });
        active.add(upstream); upstream.once("close",() => active.delete(upstream)); upstream.once("error",reject);
        upstream.setTimeout(20000,() => upstream.destroy(unavailable())); upstream.end(payload);
      });
      response = observed; reply.writeHead(observed.status,{ "Content-Type": "application/json" }); reply.end(observed.body);
    };
    try {
      await writeFile(join(directory,"config.yml"),`http_unix_socket: ${JSON.stringify(socket)}\n`,{ mode: 0o600 });
      server.listen(socket); await once(server,"listening");
      const args = ["api","--hostname","github.com","--method",method,"--silent","-H","Accept: application/vnd.github+json","-H",`X-GitHub-Api-Version: ${githubApiVersion}`,
        ...Object.entries(conditionalHeaders).flatMap(([name,value]) => ["-H",`${name}: ${value}`]),
        ...(body === null ? [] : ["--input","-"]),path.slice(1)];
      await new Promise<void>((resolve,reject) => {
        const child = execFile("/usr/bin/gh",args,{ cwd: directory, env: { PATH: "/usr/bin:/bin", HOME: directory, XDG_CONFIG_HOME: directory,
          GH_CONFIG_DIR: directory, GH_TOKEN: token, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_PAGER: "/bin/cat",
          GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "disabled", DO_NOT_TRACK: "1", GOTELEMETRY: "off",
          LANG: "C.UTF-8", TZ: "UTC" },
          timeout: 30000, killSignal: "SIGKILL", maxBuffer: maximumResponseBytes },error => error ? reject(unavailable()) : resolve());
        child.stdin?.on("error",() => {}); child.stdin?.end(payload);
      });
      // The response is assigned by the async request handler, before gh exits.
      const observed = observedResponse.parse(response);
      if (calls !== 1) throw conflict();
      if (watch && observed.retryAfterMs !== null) throw new GitHubBrokerRefused("github_unavailable",undefined,observed.retryAfterMs);
      if (watch && observed.status === 304) return { ...observed, body: null };
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8",{ fatal: true }).decode(observed.body));
      return { ...observed, body: parsed };
    } catch (error) {
      const observed = observedResponse.safeParse(response);
      if (watch && calls === 1 && forwardFailure === undefined && observed.success) {
        if (observed.data.retryAfterMs !== null) throw new GitHubBrokerRefused("github_unavailable",undefined,observed.data.retryAfterMs);
        if (observed.data.status === 304) return { ...observed.data, body: null };
      }
      const absent = z.object({ status: z.literal(404) }).safeParse(response);
      if (method === "GET" && missing === "absent" && calls === 1 && forwardFailure === undefined && absent.success)
        return { status: 404, link: null, body: null, etag: null, lastModified: null, pollIntervalMs: null };
      if (forwardFailure instanceof GitHubBrokerRefused) throw forwardFailure;
      if (forwardFailure instanceof Error) {
        const code=githubNetworkFailure.safeParse("code" in forwardFailure?forwardFailure.code:undefined);
        throw new GitHubBrokerRefused("github_unavailable",code.success?code.data:"upstream_unproven");
      }
      if (error instanceof GitHubBrokerRefused) throw error;throw unavailable();
    }
    finally {
      for (const request of active) request.destroy();
      server.closeAllConnections(); if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory,{ recursive: true, force: true });
    }
  }
  async collectWatch(input: unknown) {
    return collectGitHubWatch(input, (path, validator) => this.invoke("GET",path,null,"refuse",{validator}));
  }
  private nextPage(link: string | null,path: string,page: number,alias?: string) {
    if (!link) return false;
    const links = link.split(",").map(part => /^\s*<([^<>]+)>;\s*rel="(next|prev|first|last)"\s*$/.exec(part));
    if (links.some(value => !value)) throw conflict();
    const next = links.filter(value => value?.[2] === "next");
    if (next.length > 1) throw conflict();
    if (!next.length) return false;
    const target = new URL(next[0]?.[1] ?? ""), expected = new URL(`https://api.github.com${path}`);
    expected.searchParams.set("page",String(page + 1));
    target.searchParams.sort(); expected.searchParams.sort();
    if(alias!==undefined && target.pathname===alias)target.pathname=expected.pathname;
    if (target.href !== expected.href) throw conflict();
    if (page >= maximumPages) throw new GitHubBrokerRefused("github_read_limit");
    return true;
  }
  async principal() { return githubPrincipal.parse((await this.invoke("GET","/user")).body); }
  async repository(input: unknown) {
    const repository = githubRepositorySchema.parse(input), name = githubRepositoryName(repository);
    const facts = githubRepositoryFacts.parse((await this.invoke("GET",`/repos/${name}`)).body);
    if (facts.full_name.toLowerCase() !== name || facts.html_url !== `https://github.com/${facts.full_name}`) throw conflict(); return facts;
  }
  private async branchObservation(input:unknown, missing: "refuse" | "absent") {
    const value=repositoryBranch.parse(input),ref=`refs/heads/${value.branch}`;
    const path=value.branch.split("/").map(encodeURIComponent).join("/");
    const response = await this.invoke("GET",`/repos/${githubRepositoryName(value.repository)}/git/ref/heads/${path}`,null,missing);
    if (response.status === 404) return null;
    const observed=branchReference.parse(response.body);
    if (observed.ref !== ref) throw conflict();
    return {ref,commit:{format:"sha1",hex:observed.object.sha}} as const;
  }
  async branch(input:unknown) {
    const observed = await this.branchObservation(input,"refuse");
    if (!observed) throw unavailable();
    return observed;
  }
  async issue(input: unknown) {
    const value = repositoryNumber.parse(input), name = githubRepositoryName(value.repository);
    const issue = githubIssue.parse((await this.invoke("GET",`/repos/${name}/issues/${value.number}`)).body);
    if (issue.number !== value.number || issue.html_url.toLowerCase() !== `https://github.com/${name}/issues/${value.number}`) throw conflict();
    return issue;
  }
  async pull(input: unknown) {
    const value = repositoryNumber.parse(input), pull = githubPull.parse((await this.invoke("GET",`/repos/${githubRepositoryName(value.repository)}/pulls/${value.number}`)).body);
    if (pull.number !== value.number || !githubPullBinding(pull,value.repository)) throw conflict(); return pull;
  }
  private async pages<Schema extends z.ZodType>(path: string, item: Schema,alias?: string) {
    const observations: z.output<Schema>[] = []; let bytes = 0;
    for (let page = 1;;page++) {
      const target = new URL(`https://api.github.com${path}`); target.searchParams.set("page", String(page));
      const result = await this.invoke("GET", target.pathname + target.search), values = z.array(item).max(100).parse(result.body);
      bytes += Buffer.byteLength(JSON.stringify(values));
      if (bytes > 3 * 1024 ** 2) throw new GitHubBrokerRefused("github_read_limit");
      observations.push(...values);
      if (!this.nextPage(result.link, path, page,alias)) return observations;
    }
  }
  async pulls(input: unknown) {
    const plan = z.strictObject({ repository: githubRepositorySchema, head: githubBranch, base: githubBranch }).parse(input);
    const query = new URLSearchParams({ state: "all", head: `${plan.repository.owner}:${plan.head}`, base: plan.base,
      sort: "created", direction: "asc", per_page: "100", page: "1" });
    return this.pages(`/repos/${githubRepositoryName(plan.repository)}/pulls?${query}`, githubPull);
  }
  async comments(input: unknown) {
    const plan = repositoryNumber.parse(input);
    return this.pages(`/repos/${githubRepositoryName(plan.repository)}/issues/${plan.number}/comments?per_page=100&page=1`, githubConversationComment);
  }
  /** Trusted recovery operator read only. Absent from model tools and broker
   * IPC. Include every PR state and jobs that were lost after the RPO. */
  async recoveryInventory(input: unknown) {
    const selected = githubRepositorySchema.parse(input), name = githubRepositoryName(selected);
    const principal = await this.principal(), repository = await this.repository(selected);
    const branchResult = await this.invoke("GET",`/repos/${name}/git/matching-refs/heads/codex/crew-`);
    // Matching refs has no documented pagination. Never treat a partial result
    // as a complete inventory if the upstream supplies unexpected pagination.
    if (branchResult.link !== null) throw conflict();
    const branches = z.array(recoveryGitHubReference).max(6400).parse(branchResult.body);
    if (new Set(branches.map(branch => branch.ref)).size !== branches.length) throw conflict();
    const all = await this.pages(`/repos/${name}/pulls?state=all&sort=created&direction=asc&per_page=100&page=1`,
      githubPull,`/repositories/${repository.id}/pulls`);
    if (new Set(all.map(pull => pull.id)).size !== all.length || new Set(all.map(pull => pull.number)).size !== all.length ||
        all.some(pull => !githubPullBinding(pull,selected) || pull.base.repo?.id !== repository.id)) throw conflict();
    const candidates=all.filter(pull => pull.head.ref.startsWith("codex/crew-") || pull.body?.includes("crew-job:"));
    const markerFor=(body:string)=>{
      const matches=[...body.matchAll(/<!-- crew-job:([a-f0-9-]+) crew-operation:([a-f0-9-]+) -->/g)];
      const parsed=matches.length===1?recoveryGitHubMarker.safeParse({jobId:matches[0][1],operationId:matches[0][2]}):null;
      return parsed?.success?parsed.data:null;
    };
    const pulls=[];
    let replyCount=0;
    for(const pull of candidates){
      const replies=[];
      if(pull.head.repo?.id===repository.id && pull.head.ref.startsWith("codex/crew-")){
        const path=`/issues/${pull.number}/comments`;
        const comments=await this.pages(`/repos/${name}${path}?per_page=100&page=1`,githubConversationComment,
          `/repositories/${repository.id}${path}`);
        if(new Set(comments.map(value=>value.id)).size!==comments.length ||
          comments.some(value=>!githubCommentBinding(value,selected,pull.number)))throw conflict();
        for(const comment of comments){
          if(comment.user.id!==principal.id)continue;
          if(++replyCount>6400)throw new GitHubBrokerRefused("github_read_limit");
          replies.push({id:comment.id,marker:markerFor(comment.body),contentDigest:canonicalDigest(githubCompactCommentFor(comment))});
        }
      }
      pulls.push({pull:githubCompactPullFor(pull),marker:markerFor(pull.body??""),mentionsOwnership:Boolean(pull.body?.includes("crew-job:")),replies});
    }
    return recoveryGitHubObservation.parse({repository,principal,branches,pulls});
  }
  async readPublication(input: unknown) {
    const plan = githubPublicationReadPlan.parse(input), principal = await this.principal(), repository = await this.repository(plan.repository);
    if (plan.registration !== null && repository.id !== plan.registration.repositoryId) throw conflict();
    const head = await this.branchObservation({ repository: plan.repository, branch: plan.head },"absent"),
      base = await this.branch({ repository: plan.repository, branch: plan.base });
    let pull: z.infer<typeof githubPublicationObservation>["pull"];
    if (plan.registration !== null) {
      pull = { kind: "registered", value: githubCompactPullFor(await this.pull({ repository: plan.repository, number: plan.registration.number })) };
    } else {
      const pulls = await this.pulls({ repository: plan.repository, head: plan.head, base: plan.base });
      if (pulls.some(value => !githubPullBinding(value,plan.repository) || value.base.repo?.id !== repository.id || value.base.ref !== plan.base ||
          value.head.repo?.id !== repository.id || value.head.repo.full_name.toLowerCase() !== githubRepositoryName(plan.repository) || value.head.ref !== plan.head)) throw conflict();
      const scanDigest = canonicalDigest(pulls);
      pull = pulls.length === 0 ? { kind: "absent", count: 0, scanDigest } : { kind: "unregistered", count: pulls.length, scanDigest };
    }
    const observation = githubPublicationObservation.parse({ version: 1, principal, repository,
      head: head ?? { ref: `refs/heads/${plan.head}`, commit: null }, base, pull });
    if (!githubPublicationObservationMatches(plan,observation)) throw conflict();
    return observation;
  }
  async inspectDraft(input: unknown) {
    const plan = z.union([draftPullPlan,githubPublicationDraftPlan]).parse(input);
    if ("baseCommit" in plan && ((await this.principal()).id !== plan.principalId || (await this.repository(plan.repository)).id !== plan.repositoryId)) throw conflict();
    return reconcileDraftPull(draftPullPlan.strip().parse(plan), await this.pulls({ repository: plan.repository, head: plan.head, base: plan.base }));
  }
  async inspectComment(input: unknown) {
    const plan = z.union([conversationCommentPlan,githubPublicationReplyPlan]).parse(input);
    if ("baseCommit" in plan && ((await this.principal()).id !== plan.principalId || (await this.repository(plan.repository)).id !== plan.repositoryId)) throw conflict();
    const pull = await this.pull({ repository: plan.repository, number: plan.number });
    if (pull.id !== plan.pullId || pull.base.repo?.id !== plan.repositoryId || "nodeId" in plan && pull.node_id !== plan.nodeId) throw conflict();
    return reconcileConversationComment(conversationCommentPlan.strip().parse(plan), await this.comments({ repository: plan.repository, number: plan.number }));
  }
  async createDraft(input: unknown) {
    const plan = draftPullPlan.parse(input); if ((await this.principal()).id !== plan.principalId) throw conflict();
    if ((await this.repository(plan.repository)).id !== plan.repositoryId) throw conflict();
    const head=await this.branch({repository:plan.repository,branch:plan.head});
    if (head.commit.hex !== plan.target.hex) throw conflict();
    return this.postDraft(plan);
  }
  private async postDraft(plan: z.infer<typeof draftPullPlan>) {
    const result = await this.invoke("POST",`/repos/${githubRepositoryName(plan.repository)}/pulls`,
      { head: plan.head, base: plan.base, title: plan.title, body: githubPublicationBody(plan), draft: true, maintainer_can_modify: false });
    const readback = reconcileDraftPull(plan,[githubPull.parse(result.body)]); if (result.status !== 201 || readback.kind !== "verified") throw conflict(); return readback.pull;
  }
  async createComment(input: unknown) {
    const plan = conversationCommentPlan.parse(input); if ((await this.principal()).id !== plan.principalId) throw conflict();
    const pull = await this.pull({ repository: plan.repository, number: plan.number });
    if (pull.id !== plan.pullId || pull.base.repo?.id !== plan.repositoryId || pull.base.ref !== plan.base ||
        pull.head.repo?.id !== plan.repositoryId || pull.head.repo.full_name.toLowerCase() !== githubRepositoryName(plan.repository) ||
        pull.head.ref !== plan.head || pull.head.sha !== plan.target.hex || pull.state !== "open" || pull.merged_at !== null) throw conflict();
    return this.postComment(plan);
  }
  private async postComment(plan: z.infer<typeof conversationCommentPlan>) {
    const result = await this.invoke("POST",`/repos/${githubRepositoryName(plan.repository)}/issues/${plan.number}/comments`,{ body: githubPublicationBody(plan) });
    const readback = reconcileConversationComment(plan,[githubConversationComment.parse(result.body)]);
    if (result.status !== 201 || readback.kind !== "verified") throw conflict(); return readback.comment;
  }
  async publishDraft(input: unknown) {
    const plan = githubPublicationDraftPlan.parse(input), observation = await this.readPublication({ repository: plan.repository,
      jobId: plan.jobId, head: plan.head, base: plan.base, registration: null });
    if (!githubPublicationWriteObservationMatches({ kind: "draft", plan },observation)) return { kind: "refused", observation } as const;
    return { kind: "sent", pull: githubCompactPullFor(await this.postDraft(draftPullPlan.strip().parse(plan))) } as const;
  }
  async publishReply(input: unknown) {
    const plan = githubPublicationReplyPlan.parse(input), observation = await this.readPublication({ repository: plan.repository,
      jobId: plan.jobId, head: plan.head, base: plan.base,
      registration: { id: plan.pullId, number: plan.number, nodeId: plan.nodeId, repositoryId: plan.repositoryId } });
    if (!githubPublicationWriteObservationMatches({ kind: "reply", plan },observation)) return { kind: "refused", observation } as const;
    return { kind: "sent", comment: githubCompactCommentFor(await this.postComment(conversationCommentPlan.strip().parse(plan))) } as const;
  }
}
