import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { githubRepositorySchema } from "@birbcrew/client/contract";
import { JobGitHub, GitHubBrokerRefused, githubApiVersion } from "../../src/service/job-github.ts";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "node:https";
import { connect } from "node:tls";
import { publicationGitHubWitness } from "../proof/job-runtime/publication-github.mts";
import { publicationTitle, publicationDraftBody, publicationReplyBody } from "../proof/job-runtime/publication-content.mts";
import { draftPullPlan, conversationCommentPlan, githubPublicationBody, reconcileDraftPull, reconcileConversationComment,
  githubCompactPull, githubCompactPullFor, githubCompactComment, githubCompactCommentFor, githubTextContentFor, githubMetadataPolicy } from "../../src/service/job-github-contract.ts";
import { createHash } from "node:crypto";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerMetadataFactsMatch, brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { githubPublicationReadPlan, githubPublicationObservation, githubPublicationObservationMatches,
  githubPublicationDraftPlan, githubPublicationReplyPlan } from "../../src/service/job-github-publication-contract.ts";

import { ownedGitHubFixture as fixture, githubFixtureToken as token, type Reply } from "./job-github-fixture.ts";
const repository = githubRepositorySchema.parse({ host: "github.com", owner: "crew-fixture", name: "repository" });
const principal = { id: 1234, login: "fixture-principal" }, timestamp = "2026-12-03T00:00:00Z";

test("the full-job GitHub witness reads actual disposable Git refs and receives one exact draft and ready-PR reply",async t => {
  const directory=await mkdtemp(join(tmpdir(),"crew-publication-witness-test-")),gitDirectory=join(directory,"source.git"),jobId=randomUUID();
  const env={PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null",
    GIT_AUTHOR_NAME:"Owned fixture",GIT_AUTHOR_EMAIL:"fixture@example.invalid",GIT_COMMITTER_NAME:"Owned fixture",GIT_COMMITTER_EMAIL:"fixture@example.invalid"};
  const git=(args:string[],input="")=>execFileSync("/usr/bin/git",[`--git-dir=${gitDirectory}`,...args],{env,input,encoding:"utf8"}).trim();
  git(["init","--bare","--template=","--initial-branch=main",gitDirectory]);
  const tree=git(["mktree"]),base=git(["commit-tree",tree],"Base\n"),target=git(["commit-tree",tree,"-p",base],"Published\n"),head=`codex/crew-${jobId}`;
  git(["update-ref","refs/heads/main",base]);git(["update-ref",`refs/heads/${head}`,target]);
  const witness=await publicationGitHubWitness({token,port:0,output:directory,base,async branch(ref){return git(["rev-parse","--verify",ref]);}}),agent=new Agent({keepAlive:false});
  agent.createConnection=()=>connect({host:"127.0.0.1",port:witness.port,servername:"api.github.com",ca:witness.certificate});
  const api=await JobGitHub.open({directory,token},{agent});
  t.after(async()=>{await api.close();agent.destroy();await witness.close();await rm(directory,{recursive:true,force:true});});
  const selected={repository:{host:"github.com",owner:"fixture",name:"repository"},repositoryId:2,principalId:1,jobId,head,base:"main",
    baseCommit:{format:"sha1",hex:base},target:{format:"sha1",hex:target}};
  assert.equal((await api.readPublication({repository:selected.repository,jobId,head,base:"main",registration:null})).pull.kind,"absent");
  const draft=await api.publishDraft({...selected,operationId:randomUUID(),title:publicationTitle,text:publicationDraftBody});assert.equal(draft.kind,"sent");
  if(draft.kind!=="sent")assert.fail();
  const registration={id:draft.pull.id,number:draft.pull.number,nodeId:draft.pull.node_id,repositoryId:2};
  const observed=await api.readPublication({repository:selected.repository,jobId,head,base:"main",registration});
  assert.equal(observed.pull.kind,"registered");if(observed.pull.kind!=="registered")assert.fail();assert.equal(observed.pull.value.draft,false);
  const reply=await api.publishReply({...selected,operationId:randomUUID(),number:1,pullId:draft.pull.id,nodeId:draft.pull.node_id,text:publicationReplyBody});
  assert.equal(reply.kind,"sent");await witness.verify({jobId});
});
function prepared() {
  const jobId = randomUUID();
  return draftPullPlan.parse({ repository, repositoryId: 99, jobId, operationId: randomUUID(), principalId: principal.id,
    head: `codex/crew-${jobId}`, base: "main", target: { format: "sha1", hex: "a".repeat(40) },
    title: "Exact title", text: 'Literal `$(touch never)` and "quotes"\n🪶' });
}
function pull(plan: ReturnType<typeof prepared>) {
  const repo = { id: 99, full_name: `${repository.owner}/${repository.name}` };
  return { id: 4321, number: 17, node_id: "PR_fixture", state: "open", draft: true, title: plan.title, body: githubPublicationBody(plan), user: principal,
    head: { ref: plan.head, sha: plan.target.hex, repo }, base: { ref: plan.base, sha: "b".repeat(40), repo },
    html_url: `https://github.com/${repo.full_name}/pull/17`, created_at: timestamp, updated_at: timestamp, merged_at: null } satisfies Parameters<typeof reconcileDraftPull>[1][number];
}

test("compact publication worker facts must match the original request, observation and exact text hashes", () => {
  const draft = draftPullPlan.parse({ ...prepared(), text: "\u0001".repeat(60000) }), raw = pull(draft),
    plan = githubPublicationDraftPlan.parse({ ...draft, baseCommit: { format: "sha1", hex: "b".repeat(40) } }),
    recipe = { kind: "publication_draft", plan } as const,
    facts = brokerWorkerFacts.parse({ kind: recipe.kind, pull: githubCompactPullFor(raw) });
  assert.equal(brokerMetadataFactsMatch({ recipe, facts }),true);
  assert.ok(Buffer.byteLength(JSON.stringify(facts)) <= githubMetadataPolicy.compactBytes);
  for (const changed of [
    { ...raw, body: raw.body + "\nChanged" }, { ...raw, title: raw.title + "Changed" },
    { ...raw, user: { ...raw.user, id: raw.user.id + 1 } }, { ...raw, head: { ...raw.head, sha: "c".repeat(40) } }, { ...raw, draft: false },
  ]) assert.equal(brokerMetadataFactsMatch({ recipe, facts: brokerWorkerFacts.parse({ kind: recipe.kind, pull: githubCompactPullFor(changed) }) }),false);
  const replyPlan = githubPublicationReplyPlan.parse({ repository, repositoryId: plan.repositoryId, jobId: plan.jobId, operationId: randomUUID(),
    principalId: plan.principalId, head: plan.head, base: plan.base, target: plan.target, baseCommit: plan.baseCommit,
    number: raw.number, pullId: raw.id, nodeId: raw.node_id, text: plan.text }), replyRecipe = { kind: "publication_reply", plan: replyPlan } as const;
  const comment = { id: 704, node_id: "IC_compact_match", body: githubPublicationBody(replyPlan), user: principal,
    issue_url: `https://api.github.com/repos/${repository.owner}/${repository.name}/issues/17`,
    html_url: `https://github.com/${repository.owner}/${repository.name}/pull/17#issuecomment-704`, created_at: timestamp, updated_at: timestamp };
  assert.equal(brokerMetadataFactsMatch({ recipe: replyRecipe, facts: brokerWorkerFacts.parse({ kind: replyRecipe.kind, comment: githubCompactCommentFor(comment) }) }),true);
  for (const changed of [{ ...comment, body: comment.body + "Changed" }, { ...comment, user: { ...principal, id: 1 } },
    { ...comment, issue_url: comment.issue_url.replace("issues/17","issues/18") }])
    assert.equal(brokerMetadataFactsMatch({ recipe: replyRecipe, facts: brokerWorkerFacts.parse({ kind: replyRecipe.kind, comment: githubCompactCommentFor(changed) }) }),false);
  const observation = githubPublicationObservation.parse({ version: 1, principal,
    repository: { id: 99, full_name: `${repository.owner}/${repository.name}`, html_url: `https://github.com/${repository.owner}/${repository.name}`, default_branch: "main" },
    head: { ref: `refs/heads/${plan.head}`, commit: plan.target }, base: { ref: `refs/heads/${plan.base}`, commit: plan.baseCommit },
    pull: { kind: "absent", count: 0, scanDigest: canonicalDigest([]) } });
  assert.equal(brokerMetadataFactsMatch({ recipe, facts: brokerWorkerFacts.parse({ kind: "publication_refused", recipe: recipe.kind, observation }) }),false);
  const refusal = brokerWorkerFacts.parse({ kind: "publication_refused", recipe: recipe.kind,
    observation: { ...observation, head: { ...observation.head, commit: { format: "sha1", hex: "c".repeat(40) } } } });
  assert.equal(brokerMetadataFactsMatch({ recipe, facts: refusal }),true); assert.equal(brokerWorkerResult(refusal).isError,true);
  const read = { kind: "read_publication", plan: githubPublicationReadPlan.parse({ repository, jobId: plan.jobId, head: plan.head, base: plan.base, registration: null }),
    observationId: randomUUID(), publication: { kind: "published", commitId: randomUUID(), checks: { passed: 0, failed: 1, notRun: 1, cancelled: 0 } } } as const;
  const readFacts = brokerWorkerFacts.parse({ kind: read.kind, observationId: read.observationId, publication: read.publication, observation });
  assert.equal(brokerMetadataFactsMatch({ recipe: read, facts: readFacts }),true);
  assert.equal(brokerMetadataFactsMatch({ recipe: { ...read, observationId: randomUUID() }, facts: readFacts }),false);
  assert.equal(brokerMetadataFactsMatch({ recipe: { ...read, publication: { ...read.publication, checks: { ...read.publication.checks, passed: 1 } } }, facts: readFacts }),false);
  assert.equal(brokerMetadataFactsMatch({ recipe: read, facts: brokerWorkerFacts.parse({ kind: "read_failed", recipe: read.kind, code: "broker_read_failed" }) }),true);
});

test("compact publication records preserve exact content digests and identities with maximally escaped literal text", () => {
  const plan = prepared(), original = pull(plan), text = "\u0001".repeat(60000), title = "\u0001".repeat(256);
  const body = githubPublicationBody({ ...plan, text });
  const raw = { ...original, title, body }, snapshot = structuredClone(raw), compact = githubCompactPullFor(raw);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > 360000);
  assert.equal(compact.body?.utf8Bytes, Buffer.byteLength(body));
  assert.equal(compact.body?.sha256, createHash("sha256").update(body, "utf8").digest("hex"));
  assert.deepEqual(compact.title, githubTextContentFor(title));
  const { title: _title, body: _body, ...identity } = raw;
  const { title: _compactTitle, body: _compactBody, ...compactIdentity } = compact;
  assert.deepEqual(compactIdentity, identity); assert.deepEqual(raw, snapshot);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= githubMetadataPolicy.compactBytes);
  assert.equal(githubCompactPull.safeParse({ ...compact, body }).success, false);
  assert.equal(githubCompactPullFor({ ...raw, body: null }).body, null);
  assert.deepEqual(githubCompactPullFor({ ...raw, body: "" }).body, githubTextContentFor(""));
  assert.notDeepEqual(githubTextContentFor("é"), githubTextContentFor("e\u0301"));
  const comment = { id: 551, node_id: "IC_fixture", body, user: principal,
    issue_url: "https://api.github.com/repos/crew-fixture/repository/issues/17",
    html_url: "https://github.com/crew-fixture/repository/pull/17#issuecomment-551", created_at: timestamp, updated_at: timestamp };
  const compactComment = githubCompactCommentFor(comment);
  assert.deepEqual(compactComment.body, compact.body);
  assert.equal(compactComment.id, comment.id); assert.equal(compactComment.issue_url, comment.issue_url);
  assert.ok(Buffer.byteLength(JSON.stringify(compactComment)) <= githubMetadataPolicy.compactBytes);
  assert.equal(githubCompactComment.safeParse({ ...compactComment, body }).success, false);
});

test("publication reads retain the principal and exact branches after a complete all-state scan", async t => {
  const draft = prepared(), name = `${repository.owner}/${repository.name}`,
    plan = githubPublicationReadPlan.parse({ repository, jobId: draft.jobId, head: draft.head, base: draft.base, registration: null });
  let hasPull = false;
  const f = await fixture(t,request => {
    assert.equal(request.method,"GET");
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === `/repos/${name}`) return { status: 200, body: { id: 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "different-default" } };
    if (request.path.includes("/git/ref/heads/")) {
      const head = request.path.endsWith(draft.head);
      return { status: 200, body: { ref: `refs/heads/${head ? draft.head : draft.base}`, object: { type: "commit", sha: head ? draft.target.hex : "b".repeat(40) } } };
    }
    const url = new URL(`https://api.github.com${request.path}`);
    assert.equal(url.searchParams.get("state"),"all"); assert.equal(url.searchParams.get("head"),`${repository.owner}:${draft.head}`);
    assert.equal(url.searchParams.get("base"),draft.base);
    if (url.searchParams.get("page") === "1") {
      url.searchParams.set("page","2"); return { status: 200, body: [], headers: { Link: `<${url}>; rel="next"` } };
    }
    return { status: 200, body: hasPull ? [{ ...pull(draft), state: "closed" }] : [] };
  });
  const empty = await f.api.readPublication(plan);
  assert.deepEqual(empty.principal,principal); assert.equal(empty.repository.id,99);
  assert.deepEqual(empty.head,{ ref: `refs/heads/${draft.head}`, commit: draft.target });
  assert.deepEqual(empty.base,{ ref: `refs/heads/${draft.base}`, commit: { format: "sha1", hex: "b".repeat(40) } });
  assert.deepEqual(empty.pull,{ kind: "absent", count: 0, scanDigest: canonicalDigest([]) });
  assert.equal(f.received.length,6); assert.equal(githubPublicationObservationMatches(plan,empty),true);
  for (const changed of [
    { ...empty, head: { ...empty.head, ref: "refs/heads/other-job" } },
    { ...empty, base: { ...empty.base, ref: "refs/heads/other-base" } },
    { ...empty, repository: { ...empty.repository, full_name: "foreign/repository" } },
    { ...empty, repository: { ...empty.repository, html_url: "https://github.com/foreign/repository" } },
    { ...empty, pull: { kind: "absent", count: 0, scanDigest: "f".repeat(64) } },
  ]) assert.equal(githubPublicationObservationMatches(plan,githubPublicationObservation.parse(changed)),false);
  hasPull = true;
  const seen = await f.api.readPublication(plan);
  assert.deepEqual(seen.pull,{ kind: "unregistered", count: 1, scanDigest: canonicalDigest([{ ...pull(draft), state: "closed" }]) });
  assert.equal(f.received.length,12); await f.assertClean();
});

test("only an observed missing job branch becomes a null tip; failed reads and missing base remain unavailable", async t => {
  const draft = prepared(), name = `${repository.owner}/${repository.name}`,
    plan = githubPublicationReadPlan.parse({ repository, jobId: draft.jobId, head: draft.head, base: draft.base, registration: null });
  let mode: "missing_head" | "head_denied" | "base_missing" | "later_page" = "missing_head";
  const f = await fixture(t,request => {
    assert.equal(request.method,"GET");
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === `/repos/${name}`) return { status: 200, body: { id: 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "main" } };
    if (request.path.endsWith(draft.head)) return { status: mode === "head_denied" ? 403 : 404, body: { message: "Owned head read response" } };
    if (request.path.includes("/git/ref/heads/")) return mode === "base_missing" ? { status: 404, body: {} } :
      { status: 200, body: { ref: `refs/heads/${draft.base}`, object: { type: "commit", sha: "b".repeat(40) } } };
    if (mode === "later_page") {
      const url = new URL(`https://api.github.com${request.path}`);
      if (url.searchParams.get("page") === "2") return { status: 503, body: {} };
      url.searchParams.set("page","2"); return { status: 200, body: [], headers: { Link: `<${url}>; rel="next"` } };
    }
    return { status: 200, body: [] };
  });
  const empty = await f.api.readPublication(plan);
  assert.equal(empty.head.commit,null); assert.equal(empty.pull.kind,"absent");
  for (const failure of ["head_denied","base_missing","later_page"] as const) {
    mode = failure; await assert.rejects(f.api.readPublication(plan),GitHubBrokerRefused);
  }
  assert.ok(f.received.every(request => request.method === "GET")); await f.assertClean();
});

test("registered publication reads retain compact current PR facts without adopting another numeric identity", async t => {
  const draft = prepared(), raw = { ...pull(draft), body: "\u0001".repeat(60000), draft: false, head: { ...pull(draft).head, sha: "c".repeat(40) } },
    name = `${repository.owner}/${repository.name}`, plan = githubPublicationReadPlan.parse({ repository, jobId: draft.jobId, head: draft.head,
      base: draft.base, registration: { id: raw.id, number: raw.number, nodeId: raw.node_id, repositoryId: 99 } });
  let current = raw;
  const f = await fixture(t,request => {
    assert.equal(request.method,"GET");
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === `/repos/${name}`) return { status: 200, body: { id: 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "main" } };
    if (request.path.includes("/git/ref/heads/")) {
      const head = request.path.endsWith(draft.head);
      return { status: 200, body: { ref: `refs/heads/${head ? draft.head : draft.base}`, object: { type: "commit", sha: head ? current.head.sha : "b".repeat(40) } } };
    }
    assert.equal(request.path,`/repos/${name}/pulls/17`); return { status: 200, body: current };
  });
  const seen = await f.api.readPublication(plan);
  assert.deepEqual(seen.pull,{ kind: "registered", value: githubCompactPullFor(raw) });
  assert.ok(Buffer.byteLength(JSON.stringify(seen)) <= githubMetadataPolicy.compactBytes);
  assert.equal(githubPublicationObservationMatches(plan,seen),true);
  assert.equal(githubPublicationObservationMatches({ ...plan, registration: null },seen),false);
  assert.equal(githubPublicationObservationMatches({ ...plan, registration: { id: raw.id, number: raw.number, nodeId: raw.node_id, repositoryId: 100 } },seen),false);
  assert.equal(githubPublicationReadPlan.safeParse({ ...plan, head: "other-job" }).success,false);
  assert.equal(githubPublicationReadPlan.safeParse({ ...plan, base: plan.head }).success,false);
  for (const changed of [{ ...raw, id: raw.id + 1 }, { ...raw, node_id: "PR_other" }, { ...raw, base: { ...raw.base, repo: { id: 100, full_name: name } } }]) {
    current = changed; await assert.rejects(f.api.readPublication(plan),GitHubBrokerRefused);
  }
  assert.equal(f.received.length,20); await f.assertClean();
});

test("publication scans reject foreign repository, branch and base sightings without inventing absence", async t => {
  const draft = prepared(), raw = pull(draft), name = `${repository.owner}/${repository.name}`,
    plan = githubPublicationReadPlan.parse({ repository, jobId: draft.jobId, head: draft.head, base: draft.base, registration: null });
  let current = raw;
  const f = await fixture(t,request => {
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === `/repos/${name}`) return { status: 200, body: { id: 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "main" } };
    if (request.path.includes("/git/ref/heads/")) {
      const head = request.path.endsWith(draft.head);
      return { status: 200, body: { ref: `refs/heads/${head ? draft.head : draft.base}`, object: { type: "commit", sha: head ? draft.target.hex : "b".repeat(40) } } };
    }
    return { status: 200, body: [current] };
  });
  for (const changed of [
    { ...raw, head: { ...raw.head, ref: "other-job" } },
    { ...raw, head: { ...raw.head, repo: { ...raw.head.repo, id: 100 } } },
    { ...raw, head: { ...raw.head, repo: { ...raw.head.repo, full_name: "foreign/repository" } } },
    { ...raw, base: { ...raw.base, ref: "other-base" } },
    { ...raw, base: { ...raw.base, repo: { ...raw.base.repo, id: 100 } } },
  ]) { current = changed; await assert.rejects(f.api.readPublication(plan),GitHubBrokerRefused); }
  assert.ok(f.received.every(request => request.method === "GET")); await f.assertClean();
});

test("fixed GitHub reads use the actual gh binary with synthetic private config, pinned version and owned TLS", async t => {
  const f = await fixture(t,request => { assert.equal(request.path,"/user"); return { status: 200, body: { ...principal, ignored_private_field: "not retained" } }; });
  assert.deepEqual(await f.api.principal(),principal);
  assert.deepEqual(f.received,[{ path: "/user", method: "GET", authorization: `Bearer ${token}`, version: githubApiVersion, body: null }]);
  await f.assertClean();
});

test("draft creation sends only the fixed draft recipe and literal body bytes, then validates its returned binding", async t => {
  const plan = prepared(), expected = pull(plan);
  const f = await fixture(t,request => {
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === `/repos/${repository.owner}/${repository.name}`) return { status: 200, body: { id: 99, full_name: `${repository.owner}/${repository.name}`, html_url: `https://github.com/${repository.owner}/${repository.name}`, default_branch: "main" } };
    if (request.path === `/repos/${repository.owner}/${repository.name}/git/ref/heads/${plan.head}`) return {status:200,body:{ref:`refs/heads/${plan.head}`,object:{type:"commit",sha:plan.target.hex}}};
    return { status: 201, body: expected };
  });
  assert.deepEqual(await f.api.createDraft(plan),expected);
  assert.deepEqual(f.received[3],{ path: `/repos/${repository.owner}/${repository.name}/pulls`, method: "POST", authorization: `Bearer ${token}`, version: githubApiVersion,
    body: { head: plan.head, base: plan.base, title: plan.title, body: githubPublicationBody(plan), draft: true, maintainer_can_modify: false } });
  assert.equal(f.received.length,4);assert.equal(f.received[2].method,"GET");assert.equal(f.received[2].path,`/repos/${repository.owner}/${repository.name}/git/ref/heads/${plan.head}`); await f.assertClean();
});

test("draft readback follows all open and closed pages without sending another publication", async t => {
  const plan = prepared(), expected = { ...pull(plan), state: "closed" } satisfies Parameters<typeof reconcileDraftPull>[1][number];
  const f = await fixture(t,request => {
    assert.equal(request.method,"GET"); const url = new URL(`https://api.github.com${request.path}`);
    assert.equal(url.searchParams.get("state"),"all"); assert.equal(url.searchParams.get("head"),`${repository.owner}:${plan.head}`);
    if (url.searchParams.get("page") === "1") {
      url.searchParams.set("page","2"); return { status: 200, body: [], headers: { Link: `<${url}>; rel="next"` } };
    }
    return { status: 200, body: [expected] };
  });
  assert.deepEqual(await f.api.inspectDraft(plan),{ kind: "verified", pull: expected });
  assert.equal(f.received.length,2); await f.assertClean();
});

test("a lost draft reply is read back as one object without repeating its write", async t => {
  const plan = prepared(), expected = pull(plan); let created = 0;
  const f = await fixture(t,request => {
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === `/repos/${repository.owner}/${repository.name}`) return { status: 200, body: { id: 99, full_name: `${repository.owner}/${repository.name}`, html_url: `https://github.com/${repository.owner}/${repository.name}`, default_branch: "main" } };
    if (request.path === `/repos/${repository.owner}/${repository.name}/git/ref/heads/${plan.head}`) return {status:200,body:{ref:`refs/heads/${plan.head}`,object:{type:"commit",sha:plan.target.hex}}};
    if (request.method === "POST") { created++; return { status: 201, body: expected, disconnect: true }; }
    return { status: 200, body: [expected] };
  });
  await assert.rejects(f.api.createDraft(plan),GitHubBrokerRefused);
  assert.deepEqual(await f.api.inspectDraft(plan),{ kind: "verified", pull: expected });
  assert.equal(created,1); assert.equal(f.received.filter(value => value.method === "POST").length,1); await f.assertClean();
});

test("copied markers, changed content, advanced heads and multiple matching PRs remain conflicts", () => {
  const plan = prepared(), expected = pull(plan);
  for (const other of [
    { ...expected, user: { ...principal, id: principal.id + 1 } },
    { ...expected, body: expected.body + "\nEdited" },
    { ...expected, head: { ...expected.head, sha: "c".repeat(40) } },
    { ...expected, draft: false },
    { ...expected, head: { ...expected.head, repo: { ...expected.head.repo, full_name: "foreign/repository" } } },
  ]) assert.deepEqual(reconcileDraftPull(plan,[other]),{ kind: "conflict" });
  assert.deepEqual(reconcileDraftPull(plan,[expected,{ ...expected, id: 4322, number: 18, html_url: expected.html_url.replace("17","18") }]),{ kind: "conflict" });
  assert.deepEqual(reconcileDraftPull(plan,[]),{ kind: "absent" });
});

test("redirects and foreign pagination links cannot send credentials or requests to another route", async t => {
  const plan = prepared(); let mode = "redirect";
  const f = await fixture(t,(): Reply => mode === "redirect" ? { status: 307, body: {}, headers: { Location: "https://api.github.com/unexpected" } } :
    { status: 200, body: [], headers: { Link: '<https://attacker.invalid/repos/crew-fixture/repository/pulls?page=2>; rel="next"' } });
  await assert.rejects(f.api.principal(),GitHubBrokerRefused); assert.equal(f.received.length,1);
  mode = "pagination"; await assert.rejects(f.api.inspectDraft(plan),GitHubBrokerRefused); assert.equal(f.received.length,2);
  assert.ok(f.received.every(request => !request.path.includes("unexpected"))); await f.assertClean();
});

test("conversation replies use the issue comment feed with exact principal, PR and marked content", async t => {
  const original = prepared(), expected = pull(original), plan = conversationCommentPlan.parse({ repository, repositoryId: 99, jobId: original.jobId, operationId: randomUUID(),
    principalId: principal.id, number: expected.number, pullId: expected.id, head: original.head, base: original.base, target: original.target, text: "Literal conversation reply" });
  const comment = { id: 551, node_id: "IC_fixture", body: githubPublicationBody(plan), user: principal,
    issue_url: `https://api.github.com/repos/${repository.owner}/${repository.name}/issues/17`,
    html_url: `https://github.com/${repository.owner}/${repository.name}/pull/17#issuecomment-551`, created_at: timestamp, updated_at: timestamp };
  const f = await fixture(t,request => {
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path.endsWith("/pulls/17")) return { status: 200, body: expected };
    assert.ok(request.path.startsWith(`/repos/${repository.owner}/${repository.name}/issues/17/comments`));
    return request.method === "POST" ? { status: 201, body: comment } : { status: 200, body: [comment] };
  });
  assert.deepEqual(await f.api.createComment(plan),comment);
  assert.deepEqual(await f.api.inspectComment(plan),{ kind: "verified", comment });
  assert.deepEqual(reconcileConversationComment(plan,[{ ...comment, user: { ...principal, id: 22 } }]),{ kind: "conflict" });
  assert.deepEqual(reconcileConversationComment(plan,[{ ...comment, body: comment.body + "Edited" }]),{ kind: "conflict" });
  assert.deepEqual(reconcileConversationComment(plan,[{ ...comment, issue_url: comment.issue_url.replace("issues/17","issues/18") }]),{ kind: "conflict" });
  assert.equal(f.received.filter(value => value.method === "POST").length,1); await f.assertClean();
});

test("a changed authenticated principal refuses publication before the POST", async t => {
  const f = await fixture(t,() => ({ status: 200, body: { ...principal, id: 17 } }));
  await assert.rejects(f.api.createDraft(prepared()),GitHubBrokerRefused);
  assert.equal(f.received.length,1); assert.equal(f.received[0].method,"GET"); await f.assertClean();
});

test("a failed later page and the bounded pagination ceiling never become an absent publication", async t => {
  const plan = prepared(); let ceiling = false;
  const f = await fixture(t,request => {
    const url = new URL(`https://api.github.com${request.path}`), page = Number(url.searchParams.get("page"));
    if (!ceiling && page === 2) return { status: 503, body: { message: "Owned fixture unavailable" } };
    url.searchParams.set("page",String(page + 1)); url.searchParams.sort();
    return { status: 200, body: [], headers: { Link: `<${url}>; rel="next"` } };
  });
  await assert.rejects(f.api.inspectDraft(plan),GitHubBrokerRefused); assert.equal(f.received.length,2);
  ceiling = true;
  await assert.rejects(f.api.inspectDraft(plan),error => error instanceof GitHubBrokerRefused && error.code === "github_read_limit");
  assert.equal(f.received.length,66); assert.ok(f.received.every(value => value.method === "GET")); await f.assertClean();
});

test("recreated repository identity and unavailable remote data refuse writes and readback", async t => {
  const plan = prepared(); let mode = "recreated";
  const f = await fixture(t,request => {
    if (request.path === "/user") return { status: 200, body: principal };
    if (mode === "recreated") return { status: 200, body: { id: 100, full_name: `${repository.owner}/${repository.name}`, html_url: `https://github.com/${repository.owner}/${repository.name}`, default_branch: "main" } };
    return { status: 200, body: "x".repeat(8 * 1024 ** 2) };
  });
  await assert.rejects(f.api.createDraft(plan),GitHubBrokerRefused);
  assert.ok(f.received.every(value => value.method === "GET")); mode = "oversize";
  await assert.rejects(f.api.inspectDraft(plan),GitHubBrokerRefused); await f.assertClean();
});

test("JSON escaping preserves a bounded literal publication body instead of changing its bytes", async t => {
  const plan = draftPullPlan.parse({ ...prepared(), text: "\v".repeat(59999) }), expected = pull(plan);
  const f = await fixture(t,request => {
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path === `/repos/${repository.owner}/${repository.name}/git/ref/heads/${plan.head}`) return {status:200,body:{ref:`refs/heads/${plan.head}`,object:{type:"commit",sha:plan.target.hex}}};
    if (request.method === "GET") return { status: 200, body: { id: 99, full_name: `${repository.owner}/${repository.name}`, html_url: `https://github.com/${repository.owner}/${repository.name}`, default_branch: "main" } };
    return { status: 201, body: expected };
  });
  assert.deepEqual(await f.api.createDraft(plan),expected);
  assert.equal(f.received.filter(value => value.method === "POST").length,1); await f.assertClean();
});

test("a lost conversation reply is reconciled through its own feed, without posting twice", async t => {
  const original = prepared(), expected = pull(original), plan = conversationCommentPlan.parse({ repository, repositoryId: 99, jobId: original.jobId,
    operationId: randomUUID(), principalId: principal.id, number: 17, pullId: expected.id,
    head: original.head, base: original.base, target: original.target, text: "One reply only" });
  let head = expected.head;
  const comment = { id: 552, node_id: "IC_lost_reply", body: githubPublicationBody(plan), user: principal,
    issue_url: `https://api.github.com/repos/${repository.owner}/${repository.name}/issues/17`,
    html_url: `https://github.com/${repository.owner}/${repository.name}/pull/17#issuecomment-552`, created_at: timestamp, updated_at: timestamp };
  const f = await fixture(t,request => {
    if (request.path === "/user") return { status: 200, body: principal };
    if (request.path.endsWith("/pulls/17")) return { status: 200, body: { ...expected, head } };
    return request.method === "POST" ? { status: 201, body: comment, disconnect: true } : { status: 200, body: [comment] };
  });
  await assert.rejects(f.api.createComment(plan),GitHubBrokerRefused);
  head = { ...head, sha: "c".repeat(40) };
  assert.deepEqual(await f.api.inspectComment(plan),{ kind: "verified", comment });
  assert.equal(f.received.filter(value => value.method === "POST").length,1); await f.assertClean();
});

test("conversation publication refuses a changed PR binding or saved head before posting", async t => {
  const original = prepared(), expected = pull(original), plan = conversationCommentPlan.parse({ repository, repositoryId: 99,
    jobId: original.jobId, operationId: randomUUID(), principalId: principal.id, number: expected.number, pullId: expected.id,
    head: original.head, base: original.base, target: original.target, text: "Reply to this saved version" });
  const variants = [
    { ...expected, head: { ...expected.head, sha: "c".repeat(40) } },
    { ...expected, head: { ...expected.head, ref: "other-job" } },
    { ...expected, head: { ...expected.head, repo: null } },
    { ...expected, head: { ...expected.head, repo: { ...expected.head.repo, id: 101 } } },
    { ...expected, head: { ...expected.head, repo: { ...expected.head.repo, full_name: "foreign/repository" } } },
    { ...expected, base: { ...expected.base, ref: "other-base" } },
    { ...expected, base: { ...expected.base, repo: { ...expected.base.repo, id: 101 } } },
    { ...expected, id: expected.id + 1 },
    { ...expected, state: "closed" },
    { ...expected, merged_at: timestamp },
  ];
  let current = variants[0];
  const f = await fixture(t, request => {
    if (request.path === "/user") return { status: 200, body: principal };
    assert.equal(request.path, `/repos/${repository.owner}/${repository.name}/pulls/${plan.number}`);
    return { status: 200, body: current };
  });
  for (const variant of variants) {
    current = variant; await assert.rejects(f.api.createComment(plan), GitHubBrokerRefused);
  }
  assert.equal(f.received.length, variants.length * 2);
  assert.equal(f.received.filter(request => request.method === "POST").length, 0);
  await f.assertClean();
});


test("draft creation refuses a moved, absent or invalid remote head before posting",async t=>{
  for (const mode of ["moved","absent","foreign_ref","tag","invalid_sha"] as const) await t.test(mode,async t=>{
    const plan=prepared(),expected=pull(plan),name=`${repository.owner}/${repository.name}`;
    const f=await fixture(t,request=>{
      if(request.path === "/user") return {status:200,body:principal};
      if(request.path === `/repos/${name}`) return {status:200,body:{id:99,full_name:name,html_url:`https://github.com/${name}`,default_branch:"main"}};
      if(request.method === "POST") return {status:201,body:expected};
      if(mode === "absent") return {status:404,body:{message:"Owned missing head"}};
      return {status:200,body:{ref:mode === "foreign_ref" ? "refs/heads/foreign" : `refs/heads/${plan.head}`,
        object:{type:mode === "tag" ? "tag" : "commit",sha:mode === "moved" ? "b".repeat(40) : mode === "invalid_sha" ? "invalid" : plan.target.hex}}};
    });
    await assert.rejects(f.api.createDraft(plan));
    assert.equal(f.received.filter(request=>request.method === "POST").length,0);await f.assertClean();
  });
});

test("publication writes re-read the principal, repository, head, base and PR before one literal POST", async t => {
  for (const kind of ["draft","reply"] as const) await t.test(kind,async t => {
    const draft = draftPullPlan.parse({ ...prepared(), text: "\u0001".repeat(60000) }), raw = { ...pull(draft), draft: kind === "draft" },
      name = `${repository.owner}/${repository.name}`, baseCommit = { format: "sha1", hex: "b".repeat(40) };
    const reply = conversationCommentPlan.parse({ repository, repositoryId: 99, jobId: draft.jobId, operationId: randomUUID(),
      principalId: principal.id, head: draft.head, base: draft.base, target: draft.target, number: raw.number, pullId: raw.id, text: draft.text });
    const comment = { id: 701, node_id: "IC_publication", body: githubPublicationBody(reply), user: principal,
      issue_url: `https://api.github.com/repos/${name}/issues/17`, html_url: `https://github.com/${name}/pull/17#issuecomment-701`,
      created_at: timestamp, updated_at: timestamp };
    const f = await fixture(t,request => {
      if (request.path === "/user") return { status: 200, body: principal };
      if (request.path === `/repos/${name}`) return { status: 200, body: { id: 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "other-default" } };
      if (request.path.includes("/git/ref/heads/")) {
        const head = request.path.endsWith(draft.head);
        return { status: 200, body: { ref: `refs/heads/${head ? draft.head : draft.base}`, object: { type: "commit", sha: head ? draft.target.hex : baseCommit.hex } } };
      }
      if (request.method === "POST") return { status: 201, body: kind === "draft" ? raw : comment };
      return { status: 200, body: kind === "draft" ? [] : raw };
    });
    if (kind === "draft") assert.deepEqual(await f.api.publishDraft(githubPublicationDraftPlan.parse({ ...draft, baseCommit })),
      { kind: "sent", pull: githubCompactPullFor(raw) });
    else assert.deepEqual(await f.api.publishReply(githubPublicationReplyPlan.parse({ ...reply, baseCommit, nodeId: raw.node_id })),
      { kind: "sent", comment: githubCompactCommentFor(comment) });
    assert.equal(f.received.length,6); assert.ok(f.received.slice(0,5).every(request => request.method === "GET"));
    const post = f.received[5]; assert.equal(post.method,"POST");
    assert.equal(post.path,`/repos/${name}/${kind === "draft" ? "pulls" : "issues/17/comments"}`);
    assert.deepEqual(post.body,kind === "draft" ? { head: draft.head, base: draft.base, title: draft.title,
      body: githubPublicationBody(draft), draft: true, maintainer_can_modify: false } : { body: githubPublicationBody(reply) });
    assert.ok(Buffer.byteLength(JSON.stringify(post.body)) > 360000); await f.assertClean();
  });
});

test("publication writes record changed observed authority without sending a POST", async t => {
  for (const kind of ["draft","reply"] as const) await t.test(kind,async t => {
    const draft = prepared(), raw = { ...pull(draft), draft: false }, name = `${repository.owner}/${repository.name}`,
      baseCommit = { format: "sha1", hex: "b".repeat(40) },
      reply = conversationCommentPlan.parse({ repository, repositoryId: 99, jobId: draft.jobId, operationId: randomUUID(), principalId: principal.id,
        head: draft.head, base: draft.base, target: draft.target, number: raw.number, pullId: raw.id, text: "Bounded reply" });
    let mode = "principal";
    const f = await fixture(t,request => {
      assert.equal(request.method,"GET");
      if (request.path === "/user") return { status: 200, body: mode === "principal" ? { ...principal, id: 2345 } : principal };
      if (request.path === `/repos/${name}`) return { status: 200, body: { id: mode === "repository" ? 100 : 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "main" } };
      if (request.path.includes("/git/ref/heads/")) {
        const head = request.path.endsWith(draft.head);
        if (head && mode === "missing_head") return { status: 404, body: {} };
        return { status: 200, body: { ref: `refs/heads/${head ? draft.head : draft.base}`,
          object: { type: "commit", sha: head ? mode === "head" ? "c".repeat(40) : draft.target.hex : mode === "base" ? "c".repeat(40) : baseCommit.hex } } };
      }
      if (kind === "draft") return { status: 200, body: mode === "existing_closed" ? [{ ...raw, state: "closed" }] : [] };
      return { status: 200, body: mode === "closed" ? { ...raw, state: "closed" } : mode === "merged" ? { ...raw, merged_at: timestamp } :
        mode === "pr_head" ? { ...raw, head: { ...raw.head, sha: "c".repeat(40) } } :
        mode === "pr_base" ? { ...raw, base: { ...raw.base, ref: "changed-base" } } : raw };
    });
    const cases = kind === "draft" ? ["principal","repository","head","base","missing_head","existing_closed"] :
      ["principal","head","base","missing_head","closed","merged","pr_head","pr_base"];
    for (mode of cases) {
      const result = kind === "draft" ? await f.api.publishDraft(githubPublicationDraftPlan.parse({ ...draft, baseCommit })) :
        await f.api.publishReply(githubPublicationReplyPlan.parse({ ...reply, baseCommit, nodeId: raw.node_id }));
      assert.equal(result.kind,"refused",`${kind}:${mode}`);
    }
    if (kind === "reply") {
      mode = "repository";
      await assert.rejects(f.api.publishReply(githubPublicationReplyPlan.parse({ ...reply, baseCommit, nodeId: raw.node_id })),GitHubBrokerRefused);
    }
    assert.equal(f.received.filter(request => request.method === "POST").length,0); await f.assertClean();
  });
});

test("a lost publication POST reply remains unknown and is never retried by the fixed recipe", async t => {
  for (const kind of ["draft","reply"] as const) await t.test(kind,async t => {
    const draft = prepared(), raw = pull(draft), name = `${repository.owner}/${repository.name}`,
      baseCommit = { format: "sha1", hex: "b".repeat(40) },
      reply = conversationCommentPlan.parse({ repository, repositoryId: 99, jobId: draft.jobId, operationId: randomUUID(), principalId: principal.id,
        head: draft.head, base: draft.base, target: draft.target, number: raw.number, pullId: raw.id, text: "Original operation only" });
    const comment = { id: 702, node_id: "IC_publication_lost", body: githubPublicationBody(reply), user: principal,
      issue_url: `https://api.github.com/repos/${name}/issues/17`, html_url: `https://github.com/${name}/pull/17#issuecomment-702`,
      created_at: timestamp, updated_at: timestamp };
    let posted = false;
    const f = await fixture(t,request => {
      if (request.path === "/user") return { status: 200, body: principal };
      if (request.path === `/repos/${name}`) return { status: 200, body: { id: 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "main" } };
      if (request.path.includes("/git/ref/heads/")) {
        const head = request.path.endsWith(draft.head);
        return { status: 200, body: { ref: `refs/heads/${head ? draft.head : draft.base}`, object: { type: "commit", sha: head ? draft.target.hex : baseCommit.hex } } };
      }
      if (request.method === "POST") { posted = true; return { status: 201, body: kind === "draft" ? raw : comment, disconnect: true }; }
      if (request.path.endsWith("/pulls/17")) return { status: 200, body: raw };
      return { status: 200, body: kind === "draft" ? posted ? [raw] : [] : [comment] };
    });
    if (kind === "draft") {
      const plan=githubPublicationDraftPlan.parse({...draft,baseCommit});
      await assert.rejects(f.api.publishDraft(plan),GitHubBrokerRefused);
      assert.deepEqual(await f.api.inspectDraft(plan),{ kind: "verified", pull: raw });
      await assert.rejects(f.api.inspectDraft({...plan,principalId:plan.principalId+1}),GitHubBrokerRefused);
      await assert.rejects(f.api.inspectDraft({...plan,repositoryId:plan.repositoryId+1}),GitHubBrokerRefused);
    } else {
      const plan=githubPublicationReplyPlan.parse({...reply,baseCommit,nodeId:raw.node_id});
      await assert.rejects(f.api.publishReply(plan),GitHubBrokerRefused);
      assert.deepEqual(await f.api.inspectComment(plan),{ kind: "verified", comment });
      await assert.rejects(f.api.inspectComment({...plan,nodeId:"PR_unrelated"}),GitHubBrokerRefused);
      await assert.rejects(f.api.inspectComment({...plan,repositoryId:plan.repositoryId+1}),GitHubBrokerRefused);
    }
    assert.equal(f.received.filter(request => request.method === "POST").length,1); await f.assertClean();
  });
});

test("mismatching publication POST bodies remain unknown after one sent write", async t => {
  for (const kind of ["draft","reply"] as const) await t.test(kind,async t => {
    const draft = prepared(), raw = pull(draft), name = `${repository.owner}/${repository.name}`,
      baseCommit = { format: "sha1", hex: "b".repeat(40) },
      reply = conversationCommentPlan.parse({ repository, repositoryId: 99, jobId: draft.jobId, operationId: randomUUID(), principalId: principal.id,
        head: draft.head, base: draft.base, target: draft.target, number: raw.number, pullId: raw.id, text: "This exact reply" });
    const f = await fixture(t,request => {
      if (request.path === "/user") return { status: 200, body: principal };
      if (request.path === `/repos/${name}`) return { status: 200, body: { id: 99, full_name: name, html_url: `https://github.com/${name}`, default_branch: "main" } };
      if (request.path.includes("/git/ref/heads/")) {
        const head = request.path.endsWith(draft.head);
        return { status: 200, body: { ref: `refs/heads/${head ? draft.head : draft.base}`, object: { type: "commit", sha: head ? draft.target.hex : baseCommit.hex } } };
      }
      if (request.method === "GET") return { status: 200, body: kind === "draft" ? [] : raw };
      return { status: 201, body: kind === "draft" ? { ...raw, body: raw.body + "\nChanged" } : {
        id: 703, node_id: "IC_wrong_reply", body: githubPublicationBody(reply) + "\nChanged", user: principal,
        issue_url: `https://api.github.com/repos/${name}/issues/17`, html_url: `https://github.com/${name}/pull/17#issuecomment-703`,
        created_at: timestamp, updated_at: timestamp } };
    });
    if (kind === "draft") await assert.rejects(f.api.publishDraft(githubPublicationDraftPlan.parse({ ...draft, baseCommit })),GitHubBrokerRefused);
    else await assert.rejects(f.api.publishReply(githubPublicationReplyPlan.parse({ ...reply, baseCommit, nodeId: raw.node_id })),GitHubBrokerRefused);
    assert.equal(f.received.filter(request => request.method === "POST").length,1); await f.assertClean();
  });
});
