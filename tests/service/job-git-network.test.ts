import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { githubRepositorySchema } from "@birbcrew/client/contract";
import { BrokerGitRepository, BrokerGitRefused } from "../../src/service/job-broker-git.ts";
import { gitObjectId } from "../../src/service/job-git-objects.ts";
import { gitFetchPlan, gitNetworkCredentials, gitNetworkPolicy, gitPushPlan, gitPushRef } from "../../src/service/job-git-network.ts";
import { publicationPrewriteCheck } from "../../src/service/job-publication-verification.ts";
import { brokerPublicationFactsMatch, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";

const token = "fixture_only_https_git_token_not_live";
const repository = githubRepositorySchema.parse({ host: "github.com", owner: "crew-fixture", name: "repository" });
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),"crew-git-https-")), projects = join(root,"projects"), remote = join(projects,repository.owner,`${repository.name}.git`),
    home = join(root,"home"), hooks = join(root,"hooks"), key = join(root,"key.pem"), certificate = join(root,"cert.pem");
  await mkdir(join(projects,repository.owner),{ recursive: true }); await mkdir(home); await mkdir(hooks);
  const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" };
  const git = (args: string[],input = "") => execFileSync("/usr/bin/git",[`--git-dir=${remote}`,...args],{ env, input, stdio: "pipe" }).toString().trim();
  git(["init","--bare","--template=",remote]); git(["config","http.receivepack","true"]);
  const tree = git(["mktree"]), initial = git(["commit-tree",tree],"Initial fixture\n"); git(["update-ref","refs/heads/main",initial]);
  execFileSync("/usr/bin/openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",certificate,"-days","1","-subj","/CN=github.com","-addext","subjectAltName=DNS:github.com"],{ stdio: "ignore" });
  await copyFile(fileURLToPath(new URL("../../.proof/bin/job-git-push-guard",import.meta.url)),join(hooks,"pre-push")); await chmod(join(hooks,"pre-push"),0o700);
  const backend = join(execFileSync("/usr/bin/git",["--exec-path"],{ env }).toString().trim(),"git-http-backend"), sockets = new Set<Duplex>();
  const requests: { path: string; authenticated: boolean; method: string; bytes: number; prefixHex: string; before: string; after: string }[] = [], tunnels: string[] = [];
  let dropPushReply = false, redirect = false, outage = false;
  const server = httpsServer({ key: await readFile(key), cert: await readFile(certificate) },(request,response) => {
    void (async () => {
      const url = new URL(request.url ?? "","https://github.com"), authenticated = request.headers.authorization === `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
      const record = { path: url.pathname, authenticated, method: request.method ?? "", bytes: 0, prefixHex: "", before: git(["for-each-ref","--format=%(refname):%(objectname)"]), after: "" }; requests.push(record);
      request.on("data",(chunk: unknown) => { if (Buffer.isBuffer(chunk)) { record.bytes += chunk.length; if (record.prefixHex.length < 64) record.prefixHex += chunk.subarray(0,32 - record.prefixHex.length / 2).toString("hex"); } });
      if (outage) { response.writeHead(503); response.end(); return; }
      if (!authenticated) { response.writeHead(401,{ "WWW-Authenticate": 'Basic realm="Owned Git fixture"' }); response.end(); return; }
      if (redirect) { response.writeHead(307,{ Location: "https://github.com/foreign/repository.git/info/refs" }); response.end(); return; }
      if (!new Set([`/${repository.owner}/${repository.name}.git/info/refs`,`/${repository.owner}/${repository.name}.git/git-upload-pack`,`/${repository.owner}/${repository.name}.git/git-receive-pack`]).has(url.pathname)) {
        response.writeHead(404); response.end(); return;
      }
      const child = execFile(backend,[],{ env: { ...env, GIT_PROJECT_ROOT: projects, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method ?? "", REMOTE_USER: "fixture-user", REMOTE_ADDR: "127.0.0.1",
        CONTENT_TYPE: typeof request.headers["content-type"] === "string" ? request.headers["content-type"] : "",
        CONTENT_LENGTH: typeof request.headers["content-length"] === "string" ? request.headers["content-length"] : "",
        GIT_PROTOCOL: typeof request.headers["git-protocol"] === "string" ? request.headers["git-protocol"] : "" },
        encoding: "buffer", maxBuffer: 8 * 1024 ** 2 },(error,stdout) => {
          record.after = git(["for-each-ref","--format=%(refname):%(objectname)"]);
          if (error) { response.destroy(); return; }
          if (dropPushReply && url.pathname.endsWith("/git-receive-pack")) { request.socket.destroy(); return; }
          const end = stdout.indexOf("\r\n\r\n"); if (end < 0) { response.destroy(); return; }
          const headers = stdout.subarray(0,end).toString("utf8").split("\r\n"); let status = 200;
          for (const header of headers) {
            const colon = header.indexOf(":"); if (colon < 1) continue;
            const name = header.slice(0,colon), value = header.slice(colon + 1).trim();
            if (name.toLowerCase() === "status") status = Number(value.slice(0,3)); else response.setHeader(name,value);
          }
          response.writeHead(status); response.end(stdout.subarray(end + 4));
        });
      child.stdin?.on("error",() => {}); request.pipe(child.stdin ?? response);
    })().catch(() => response.destroy());
  });
  server.on("connection",socket => { sockets.add(socket); socket.once("close",() => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve)); const address = server.address(); assert.ok(address && typeof address !== "string");
  const proxy = httpServer(); proxy.on("connect",(request,socket,head) => {
    tunnels.push(request.url ?? ""); if (request.url !== "github.com:443") { socket.destroy(); return; }
    const upstream = connect(address.port,"127.0.0.1"); sockets.add(upstream); upstream.once("close",() => sockets.delete(upstream));
    upstream.once("connect",() => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) upstream.write(head); socket.pipe(upstream).pipe(socket); });
    upstream.on("error",() => socket.destroy()); socket.on("error",() => upstream.destroy()); socket.on("close",() => upstream.destroy());
  });
  proxy.on("connection",socket => { sockets.add(socket); socket.once("close",() => sockets.delete(socket)); });
  await new Promise<void>(resolve => proxy.listen(0,"127.0.0.1",resolve)); const proxyAddress = proxy.address(); assert.ok(proxyAddress && typeof proxyAddress !== "string");
  const store = await BrokerGitRepository.create({ directory: join(root,"broker.git"), format: "sha1", maxBytes: 16 * 1024 ** 2 });
  t.after(async () => {
    await store.close(); for (const socket of sockets) socket.destroy(); server.closeAllConnections(); proxy.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())),new Promise<void>(resolve => proxy.close(() => resolve()))]);
    await rm(root,{ recursive: true, force: true });
  });
  const credentials = gitNetworkCredentials.parse({ kind: "https", token, helper: fileURLToPath(new URL("../../.proof/bin/job-git-credential",import.meta.url)),
    certificateFile: certificate, proxy: `http://127.0.0.1:${proxyAddress.port}/` });
  const jobId = randomUUID(), plan = gitFetchPlan.parse({ jobId, operationId: randomUUID(), repository, transport: "https", branch: "main", expected: gitObjectId.parse({ format: "sha1", hex: initial }) });
  const identity = { name: "Fixture", email: "fixture@example.invalid", unixSeconds: 1700000000 };
  const commit = { format: "sha1", tree: gitObjectId.parse({ format: "sha1", hex: tree }), parent: plan.expected, author: identity, committer: identity, message: "Candidate fixture\n" };
  return { root, remote, git, store, hooks, credentials, plan, commit, requests, tunnels,
    dropReply: () => { dropPushReply = true; }, redirect: () => { redirect = true; }, outage: () => { outage = true; } };
}

test("actual HTTPS Git fetch and normal push use scoped credentials and exact prepared object identities", async t => {
  const f = await fixture(t); assert.equal((await f.store.inspectFetch(f.plan)).kind,"unproven");
  const {expected: _expected,...selection}=f.plan;
  f.git(["update-ref","refs/heads/refs/heads/main",f.plan.expected.hex]);
  assert.deepEqual(await f.store.resolveFetch(selection,f.credentials),f.plan);
  assert.deepEqual(await f.store.inspectBranch({...selection,branch:`codex/crew-${selection.jobId}`},f.credentials),{ref:`refs/heads/codex/crew-${selection.jobId}`,tip:null});
  await assert.rejects(f.store.resolveFetch({...selection,branch:"missing"},f.credentials),BrokerGitRefused);
  const fetched = await f.store.fetch(f.plan,f.credentials); assert.deepEqual(fetched.commit,f.plan.expected);
  assert.equal((await f.store.inspectFetch(f.plan)).kind,"verified");
  const committed = await f.store.commit(f.commit), push = { ...f.plan, target: committed.commit, expectedOld: null };
  const { branch: _, expected: __, ...prepared } = push;
  await f.store.push(prepared,{ credentials: f.credentials, hooksDirectory: f.hooks });
  assert.deepEqual(await f.store.inspectBranch({...selection,branch:`codex/crew-${selection.jobId}`},f.credentials),{ref:`refs/heads/codex/crew-${selection.jobId}`,tip:committed.commit});
  assert.equal((await f.store.inspectPush(prepared,f.credentials)).kind,"verified"); assert.equal(f.git(["rev-parse",gitPushRef(prepared)]),committed.commit.hex);
  assert.ok(f.requests.some(value => value.authenticated && value.path.endsWith("/git-upload-pack")));
  assert.ok(f.requests.some(value => value.authenticated && value.path.endsWith("/git-receive-pack")));
  assert.ok(f.tunnels.length > 0 && f.tunnels.every(value => value === "github.com:443"));
  assert.deepEqual(await readdir(join(f.store.config.directory,"crew-home")),[]);
  await assert.rejects(f.store.fetch(f.plan,f.credentials),BrokerGitRefused);
  f.git(["update-ref","-d","refs/heads/main"]);
  assert.deepEqual(await f.store.inspectBranch(selection,f.credentials),{ref:"refs/heads/main",tip:null});
  await assert.rejects(f.store.resolveFetch(selection,f.credentials),BrokerGitRefused);
});

test("a lost HTTPS push reply is verified with read-only remote state and never sends another push", async t => {
  const f = await fixture(t); await f.store.fetch(f.plan,f.credentials); const committed = await f.store.commit(f.commit);
  const plan = { jobId: f.plan.jobId, operationId: randomUUID(), repository, transport: "https", expectedOld: null, target: committed.commit };
  assert.equal((await f.store.inspectPush(plan,f.credentials)).kind,"absent");
  f.dropReply(); await assert.rejects(f.store.push(plan,{ credentials: f.credentials, hooksDirectory: f.hooks }),BrokerGitRefused);
  assert.equal((await f.store.inspectPush(plan,f.credentials)).kind,"verified");
  const writes = f.requests.filter(value => value.authenticated && value.path.endsWith("/git-receive-pack"));
  assert.equal(writes.length,1,JSON.stringify(f.requests)); assert.notEqual(writes[0].before,writes[0].after);
});

test("the HTTPS recipe refuses redirects before another route can receive credentials", async t => {
  const f = await fixture(t); f.redirect(); await assert.rejects(f.store.fetch(f.plan,f.credentials),BrokerGitRefused);
  assert.ok(f.requests.length > 0 && f.requests.every(value => value.path.startsWith(`/${repository.owner}/${repository.name}.git/`)));
  assert.ok(f.requests.some(value => value.authenticated));
});

test("an unexpected remote rewind blocks the HTTPS update before any receive-pack request", async t => {
  const f = await fixture(t); await f.store.fetch(f.plan,f.credentials); const second = await f.store.commit(f.commit);
  const initial = gitPushPlan.parse({ jobId: f.plan.jobId, operationId: randomUUID(), repository, transport: "https", expectedOld: null, target: second.commit });
  await f.store.push(initial,{ credentials: f.credentials, hooksDirectory: f.hooks });
  const third = await f.store.commit({ ...f.commit, parent: second.commit, message: "Next candidate\n" });
  f.git(["update-ref",gitPushRef(initial),f.plan.expected.hex,second.commit.hex]);
  const before = f.requests.filter(value => value.authenticated && value.path.endsWith("/git-receive-pack")).length;
  const plan = { ...initial, expectedOld: second.commit, target: third.commit };
  await assert.rejects(f.store.push(plan,{ credentials: f.credentials, hooksDirectory: f.hooks }),BrokerGitRefused);
  assert.equal(f.git(["rev-parse",gitPushRef(initial)]),f.plan.expected.hex);
  assert.equal(f.requests.filter(value => value.authenticated && value.path.endsWith("/git-receive-pack")).length,before);
  assert.equal((await f.store.inspectPush(plan,f.credentials)).kind,"conflict");
});

test("a fetched branch which moved away from the prepared commit cannot be adopted or fetched again under that ID", async t => {
  const f = await fixture(t), plan = { ...f.plan, expected: gitObjectId.parse({ format: "sha1", hex: "f".repeat(40) }) };
  await assert.rejects(f.store.fetch(plan,f.credentials),BrokerGitRefused);
  await assert.rejects(f.store.inspectFetch(plan),BrokerGitRefused);
  const requests = f.requests.length; await assert.rejects(f.store.fetch(plan,f.credentials),BrokerGitRefused); assert.equal(f.requests.length,requests);
});

test("an unavailable read remains distinct from an absent ref, and untrusted TLS cannot receive credentials", async t => {
  const f = await fixture(t), plan = { jobId: f.plan.jobId, operationId: randomUUID(), repository, transport: "https", expectedOld: null, target: f.plan.expected };
  await assert.rejects(f.store.fetch(f.plan,{ ...f.credentials, certificateFile: null }),BrokerGitRefused);
  assert.equal(f.requests.length,0);
  assert.equal((await f.store.inspectPush(plan,f.credentials)).kind,"absent");
  f.outage(); await assert.rejects(f.store.inspectPush(plan,f.credentials),BrokerGitRefused);
});

test("actual SSH configuration disables interactive profiles, forwarding and shared sessions while preserving literal identity paths", async t => {
  const root = await mkdtemp(join(tmpdir(),"crew-ssh-options-")); t.after(() => rm(root,{ recursive: true, force: true }));
  const identityFile = join(root,"identity ' $(touch canary)"), knownHostsFile = join(root,"known_hosts"); await writeFile(identityFile,""); await writeFile(knownHostsFile,"");
  const plan = gitFetchPlan.parse({ jobId: randomUUID(), operationId: randomUUID(), repository, transport: "ssh", branch: "main", expected: { format: "sha1", hex: "a".repeat(40) } });
  const policy = gitNetworkPolicy(plan,gitNetworkCredentials.parse({ kind: "ssh", identityFile, knownHostsFile, agentSocket: null })), command = policy.env.GIT_SSH_COMMAND;
  assert.ok(typeof command === "string" && command.startsWith("'/usr/bin/ssh' '-F' '/dev/null' "));
  // The final explicit null config protects this host even if the recipe under
  // test regresses. -G prints effective settings without opening a connection.
  const output = execFileSync("/bin/sh",["-c",`${command} -G -F /dev/null git@github.com`],{ cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root, ...policy.env }, stdio: "pipe" }).toString();
  const values = new Map(output.trim().split("\n").map(line => { const index = line.indexOf(" "); return [line.slice(0,index),line.slice(index + 1)] satisfies [string,string]; }));
  for (const [key,value] of [["user","git"],["batchmode","yes"],["forwardagent","no"],["identitiesonly","yes"],["stricthostkeychecking","true"],
    ["controlmaster","false"],["permitlocalcommand","no"],["identityagent","none"],["identityfile",identityFile]]) assert.equal(values.get(key),value,key);
  await assert.rejects(readFile(join(root,"canary")),{ code: "ENOENT" });
});


test("publication rechecks the actual remote base and refuses movement or unavailable readback before sending a push",async t=>{
  const f=await fixture(t),plan=gitPushPlan.parse({jobId:f.plan.jobId,operationId:randomUUID(),repository,transport:"https",expectedOld:null,target:f.plan.expected});
  const input={plan,baseRef:"main",expectedBase:f.plan.expected};
  assert.equal(await publicationPrewriteCheck(f.store,input,f.credentials),null);
  const moved=gitObjectId.parse({format:"sha1",hex:f.git(["commit-tree",f.commit.tree.hex,"-p",f.plan.expected.hex],"Moved remote base\n")});
  f.git(["update-ref","refs/heads/main",moved.hex]);
  const refused=await publicationPrewriteCheck(f.store,input,f.credentials);assert.ok(refused?.kind === "push_refused");
  assert.deepEqual(refused.observation,{kind:"changed",tip:moved});assert.equal(brokerWorkerResult(refused).isError,true);
  assert.equal(brokerPublicationFactsMatch({facts:refused,plan,base:{ref:"refs/heads/main",commit:f.plan.expected}}),true);
  assert.equal(brokerPublicationFactsMatch({facts:refused,plan,base:null}),false);
  assert.equal(brokerPublicationFactsMatch({facts:refused,plan,base:{ref:"refs/heads/main",commit:moved}}),false);
  assert.equal(brokerPublicationFactsMatch({facts:refused,plan,base:{ref:"refs/heads/other",commit:f.plan.expected}}),false);
  f.git(["update-ref","-d","refs/heads/main"]);
  const absent=await publicationPrewriteCheck(f.store,input,f.credentials);assert.ok(absent?.kind === "push_refused");assert.deepEqual(absent.observation,{kind:"changed",tip:null});
  f.outage();const unavailable=await publicationPrewriteCheck(f.store,input,f.credentials);assert.ok(unavailable?.kind === "push_refused");
  assert.deepEqual(unavailable.observation,{kind:"unavailable"});
  assert.equal(f.requests.filter(value=>value.path.endsWith("/git-receive-pack")).length,0);
});
