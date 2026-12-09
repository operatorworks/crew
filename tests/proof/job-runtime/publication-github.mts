import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { createServer } from "node:https";
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { githubPull, githubConversationComment } from "../../../src/service/job-github-contract.ts";
import { publicationTitle, publicationDraftBody, publicationReplyBody } from "./publication-content.mts";
import type { pinnedGitHubCli } from "../broker-gh-cli.mts";

/** Owned HTTPS only. Branch SHAs come from the actual disposable Git receiver. */
export async function publicationGitHubWitness(input: { token: string; port: number; output: string;
  interruptMetadata?: boolean; base: string; branch(ref: string): Promise<string | null> }) {
  const directory = await mkdtemp(join(tmpdir(),"crew-publication-github-")), key = join(directory,"key.pem"), certificate = join(directory,"cert.pem");
  execFileSync("/usr/bin/openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout",key,"-out",certificate,
    "-subj","/CN=api.github.com","-addext","subjectAltName=DNS:api.github.com","-addext","basicConstraints=critical,CA:TRUE",
    "-addext","keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign","-addext","extendedKeyUsage=serverAuth"],{env:{},stdio:"ignore",timeout:10000});
  const pem = await readFile(certificate), principal = { id: 1, login: "fixture" }, repository = { id: 2, full_name: "fixture/repository" },
    seen: Array<{method:string;path:string}> = [], failures: string[] = [], created: z.infer<typeof githubPull>[] = [], comments: z.infer<typeof githubConversationComment>[] = [];
  const barriers = new Map((['create_draft_pr', 'reply_to_pr'] as const).map(kind => [kind,
    { observed: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() }]));
  async function applied(kind: 'create_draft_pr' | 'reply_to_pr') {
    if (!input.interruptMetadata) return;
    const barrier = barriers.get(kind); assert.ok(barrier); barrier.observed.resolve(); await barrier.released.promise;
  }
  let jobId: string | null = null;
  const now = new Date().toISOString();
  const server = createServer({key:await readFile(key),cert:pem},(request,response) => { void (async () => {
    assert.equal(request.headers.host,"api.github.com"); assert.equal(request.headers.authorization,`Bearer ${input.token}`);
    assert.equal(request.headers["x-github-api-version"],"2026-03-10");
    const method = request.method ?? "", url = new URL(request.url ?? "","https://api.github.com");
    seen.push({method,path:url.pathname});
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of request) { assert.ok(Buffer.isBuffer(chunk)); bytes += chunk.length; assert.ok(bytes <= 512*1024); chunks.push(chunk); }
    const raw = Buffer.concat(chunks), body: unknown = raw.length ? JSON.parse(raw.toString("utf8")) : null;
    const send = (value:unknown,status=200) => { response.writeHead(status,{"Content-Type":"application/json"}); response.end(JSON.stringify(value)); };
    if (method === "GET") {
      assert.equal(body,null);
      if (url.pathname === "/user") { send(principal); return; }
      if (url.pathname === "/repos/fixture/repository") { send({...repository,html_url:"https://github.com/fixture/repository",default_branch:"main"}); return; }
      if (url.pathname === "/repos/fixture/repository/git/ref/heads/main") { send({ref:"refs/heads/main",object:{type:"commit",sha:input.base}}); return; }
      const head = /^\/repos\/fixture\/repository\/git\/ref\/heads\/codex\/crew-([a-f0-9-]+)$/.exec(url.pathname);
      if (head) {
        const id = z.uuid().parse(head[1]); jobId ??= id; assert.equal(id,jobId);
        const ref = `refs/heads/codex/crew-${id}`, sha = await input.branch(ref); assert.ok(sha);
        send({ref,object:{type:"commit",sha}}); return;
      }
      assert.ok(jobId);
      if (url.pathname === "/repos/fixture/repository/pulls") {
        assert.deepEqual(Object.fromEntries(url.searchParams),{state:"all",head:`fixture:codex/crew-${jobId}`,base:"main",sort:"created",direction:"asc",per_page:"100",page:"1"});
        send(created); return;
      }
      if (url.pathname === "/repos/fixture/repository/pulls/1") {
        assert.equal(created.length,1); send({...created[0],draft:false}); return;
      }
      if (url.pathname === "/repos/fixture/repository/issues/1/comments") { send(comments); return; }
      if (["/repos/fixture/repository/pulls/1/reviews","/repos/fixture/repository/pulls/1/comments"].includes(url.pathname)) { send([]); return; }
      const checks=/^\/repos\/fixture\/repository\/commits\/([a-f0-9]{40})\/(check-runs|statuses)$/.exec(url.pathname);
      if(checks){assert.equal(created.length,1);assert.equal(checks[1],created[0].head.sha);send(checks[2]==="check-runs"?{total_count:0,check_runs:[]}:[]);return;}
    }
    assert.equal(method,"POST"); assert.ok(jobId);
    const marked = (text:string,expected:string) => {
      const marker = /\n\n<!-- crew-job:([a-f0-9-]+) crew-operation:([a-f0-9-]+) -->$/.exec(text); assert.ok(marker);
      assert.equal(z.uuid().parse(marker[1]),jobId); z.uuid().parse(marker[2]); assert.equal(text.slice(0,marker.index),expected);
    };
    if (url.pathname === "/repos/fixture/repository/pulls") {
      assert.equal(created.length,0,"A native duplicate must never send a second draft POST");
      const proposed = z.strictObject({title:z.literal(publicationTitle),body:z.string(),head:z.literal(`codex/crew-${jobId}`),base:z.literal("main"),draft:z.literal(true),maintainer_can_modify:z.literal(false)}).parse(body);
      marked(proposed.body,publicationDraftBody);
      const sha = await input.branch(`refs/heads/${proposed.head}`); assert.ok(sha);
      const pull = githubPull.parse({id:3,number:1,node_id:"PR_owned",state:"open",draft:true,title:proposed.title,body:proposed.body,user:principal,
        head:{ref:proposed.head,sha,repo:repository},base:{ref:"main",sha:input.base,repo:repository},
        html_url:"https://github.com/fixture/repository/pull/1",created_at:now,updated_at:now,merged_at:null});
      created.push(pull); await applied("create_draft_pr"); send(pull,201); return;
    }
    assert.equal(url.pathname,"/repos/fixture/repository/issues/1/comments"); assert.equal(created.length,1); assert.equal(comments.length,0);
    const proposed = z.strictObject({body:z.string()}).parse(body); marked(proposed.body,publicationReplyBody);
    const comment = githubConversationComment.parse({id:4,node_id:"IC_owned",body:proposed.body,user:principal,
      issue_url:"https://api.github.com/repos/fixture/repository/issues/1",html_url:"https://github.com/fixture/repository/pull/1#issuecomment-4",created_at:now,updated_at:now});
    comments.push(comment); await applied("reply_to_pr"); send(comment,201);
  })().catch(error => { failures.push(error instanceof Error ? error.message : "unknown"); response.destroy(); }); });
  server.on("tlsClientError",error => { failures.push(error.message); });
  server.listen(input.port,"127.0.0.1");
  try { await once(server,"listening"); } catch (error) { await rm(directory,{recursive:true,force:true}); throw error; }
  const address = server.address(); assert.ok(address && typeof address !== "string");
  return { certificate: pem, port: address.port,
    metadataBarrier(kind: 'create_draft_pr' | 'reply_to_pr') {
      assert.ok(input.interruptMetadata); const barrier = barriers.get(kind); assert.ok(barrier);
      return {
        async observed(signal: AbortSignal) {
          const timeout = new AbortController(), combined = AbortSignal.any([signal, timeout.signal]);
          try {
            await Promise.race([barrier.observed.promise, delay(120000, undefined, { signal: combined }).then(() => {
              throw new Error("Owned metadata mutation did not reach its response barrier");
            })]); signal.throwIfAborted();
          } finally { timeout.abort(); }
        },
        async release() { barrier.released.resolve(); },
      };
    },
    async verify(expected: {jobId:string}) {
      assert.deepEqual(failures,[]); assert.equal(jobId,expected.jobId); assert.equal(created.length,1); assert.equal(comments.length,1);
      assert.equal(seen.filter(request => request.method === "POST").length,2);
      const evidence = {ownedHttpsOnly:true,actualPublishedBranchReadback:true,oneDraftPost:true,oneReplyPost:true,
        readyPullAcceptedForReply:true,literalMaximumBodiesMatched:true,requests:seen};
      await writeFile(join(input.output,"publication-github.json"),JSON.stringify(evidence)); return evidence;
    },
    async close() { for (const barrier of barriers.values()) barrier.released.resolve(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory,{recursive:true,force:true}); }
  };
}

/** Installs trust and routing only inside the already authorized disposable VM. */
export async function startOwnedPublicationGitHub(input: Parameters<typeof publicationGitHubWitness>[0],cli: Awaited<ReturnType<typeof pinnedGitHubCli>>) {
  assert.equal(process.getuid?.(),0); assert.equal(process.env.CREW_EPHEMERAL_ROOTLESS_PROBE,"1");
  assert.equal(process.env.GITHUB_ACTIONS,"true"); assert.equal(process.env.RUNNER_ENVIRONMENT,"github-hosted");
  assert.equal(process.env.ImageOS,"ubuntu24"); assert.equal(input.port,443);
  const cert = "/usr/local/share/ca-certificates/crew-publication-proof.crt", hostsLine = `127.0.0.1 api.github.com # crew-publication-${randomUUID()}\n`,
    previous = await readFile("/usr/bin/gh"), metadata = await lstat("/usr/bin/gh");
  assert.ok(metadata.isFile()); assert.equal(metadata.uid,0); assert.equal(metadata.mode & 0o022,0);
  await assert.rejects(lstat(cert),error => error instanceof Error && "code" in error && error.code === "ENOENT");
  const witness = await publicationGitHubWitness(input);
  const updateTrust = () => execFileSync("/usr/sbin/update-ca-certificates",[],{env:{PATH:"/usr/sbin:/usr/bin:/sbin:/bin"},stdio:"ignore",timeout:30000});
  let closing: Promise<void> | null = null;
  const close = () => closing ??= (async () => {
    try { await witness.close(); }
    finally {
      await writeFile("/etc/hosts",(await readFile("/etc/hosts","utf8")).replace(hostsLine,""));
      await rm(cert,{force:true}); updateTrust();
      await writeFile("/usr/bin/gh",previous); await chmod("/usr/bin/gh",metadata.mode & 0o777);
    }
  })();
  try {
    await writeFile(cert,witness.certificate,{mode:0o644,flag:"wx"}); updateTrust();
    await writeFile("/usr/bin/gh",cli.binary); await chmod("/usr/bin/gh",0o555);
    await writeFile("/etc/hosts",(await readFile("/etc/hosts","utf8"))+"\n"+hostsLine);
    await writeFile(join(input.output,"publication-gh-program.json"),JSON.stringify(cli.evidence));
    return {close,verify:witness.verify,metadataBarrier:witness.metadataBarrier};
  } catch (error) { await close(); throw error; }
}
