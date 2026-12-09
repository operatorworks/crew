import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { GitHubBrokerRefused, githubApiVersion } from "../../src/service/job-github.ts";
import { GitHubWatchRefused, githubWatchBinding } from "../../src/service/job-github-watch-contract.ts";
import { watchFeedback } from "../../src/service/job-watch-feedback.ts";
import { brokerWatchWorkerInput,brokerWatchWorkerOutput,brokerWatchWorkerOutputMatches,brokerWatchPolicy } from "../../src/service/job-watch-broker-contract.ts";
import { BrokerWireReader,watchWorkerFrame } from "../../src/service/job-broker-wire.ts";
import { ownedGitHubFixture, githubFixtureToken, type Received, type Reply } from "./job-github-fixture.ts";

const jobId = randomUUID(), head = "a".repeat(40), oldHead = "b".repeat(40), timestamp = "2026-12-03T00:00:00Z";
const repository = { host: "github.com", owner: "crew-fixture", name: "repository" } as const;
const name = `${repository.owner}/${repository.name}`, api = `/repos/${name}`, pullPath = `${api}/pulls/17`;
const user = { id: 1234, login: "fixture-principal" }, repo = { id: 99, full_name: name };
const binding = githubWatchBinding.parse({ repository, jobId, head: `codex/crew-${jobId}`, base: "main",
  registration: { id: 4321, number: 17, nodeId: "PR_fixture", repositoryId: 99 } });
const pull = { id: 4321, number: 17, node_id: "PR_fixture", state: "open", draft: true, title: "Saved title", body: "Untrusted description", user,
  head: { ref: binding.head, sha: head, repo }, base: { ref: "main", sha: oldHead, repo },
  html_url: `https://github.com/${name}/pull/17`, created_at: timestamp, updated_at: timestamp, merged_at: null };
const review = { id: 10, user, body: "Please fix this. $(never execute)", state: "CHANGES_REQUESTED", submitted_at: timestamp,
  commit_id: head, html_url: `${pull.html_url}#pullrequestreview-10`, pull_request_url: `https://api.github.com${pullPath}` };
const inline = { id: 20, pull_request_review_id: 10, user, body: "Literal inline feedback", path: "src/main.ts", line: 1,
  commit_id: head, original_commit_id: oldHead, created_at: timestamp, updated_at: timestamp,
  html_url: `${pull.html_url}#discussion_r20`, pull_request_url: review.pull_request_url };
const conversation = { id: 30, node_id: "IC_fixture", user, body: "Conversation reference, not owner steering",
  issue_url: `https://api.github.com${api}/issues/17`, html_url: `${pull.html_url}#issuecomment-30`, created_at: timestamp, updated_at: timestamp };
const check = { id: 40, name: "CI", head_sha: head, url: `https://api.github.com${api}/check-runs/40`, html_url: `${pull.html_url}/checks`,
  app: { id: 50 }, status: "completed", conclusion: "failure", started_at: timestamp, completed_at: timestamp,
  output: { title: "Failed", summary: "CI failed", text: null } };
const status = { id: 60, context: "external/build", state: "failure", description: "External failure", target_url: "https://ci.example.invalid/build/1",
  url: `https://api.github.com${api}/statuses/${head}`, creator: user, created_at: timestamp, updated_at: timestamp };
function standard(request: Received): Reply {
  const path = new URL(`https://api.github.com${request.path}`).pathname;
  if (path === pullPath) return { status: 200, body: pull };
  if (path === `${pullPath}/reviews`) return { status: 200, body: [review] };
  if (path === `${pullPath}/comments`) return { status: 200, body: [inline] };
  if (path === `${api}/issues/17/comments`) return { status: 200, body: [conversation] };
  if (path === `${api}/commits/${head}/check-runs`) return { status: 200, body: { total_count: 1, check_runs: [check] } };
  if (path === `${api}/commits/${head}/statuses`) return { status: 200, body: [status] };
  assert.fail(`Unexpected fixed route ${request.path}`);
}

test("watch collection uses all six actual gh/TLS GET feeds with literal untrusted text and exact bindings", async t => {
  const fixture = await ownedGitHubFixture(t, standard), result = await fixture.api.collectWatch({ binding, cache: null });
  assert.deepEqual(result.feeds, { pull, reviews: [review], inline: [inline], conversation: [conversation], checks: [check], statuses: [status] });
  assert.equal(result.cache.pages.length, 6); assert.equal(result.cache.updatedThrough, timestamp);
  assert.equal(fixture.received.length, 7);
  for (const request of fixture.received) {
    assert.equal(request.method, "GET"); assert.equal(request.body, null);
    assert.equal(request.authorization, `Bearer ${githubFixtureToken}`); assert.equal(request.version, githubApiVersion);
  }
  await fixture.assertClean();
});

test("read-worker wire results bind the exact claim and PR; credentials and coding generations cannot enter returned facts",async t=>{
  const fixture=await ownedGitHubFixture(t,standard),collection=await fixture.api.collectWatch({binding,cache:null}),request={binding,cache:null};
  // Controlled wire identities; actual Root launch/nonce/death are separate.
  const input=brokerWatchWorkerInput.parse({claim:{version:1,target:{ownerId:"wire-fixture",jobId,watchId:randomUUID(),readId:randomUUID(),sequence:1,
    requestDigest:canonicalDigest(request),registrationDigest:"1".repeat(64)},identity:{installationId:randomUUID(),instanceId:randomUUID(),policyDigest:"2".repeat(64)},
    slot:0,epoch:1,nonce:"3".repeat(64),handleDigest:"4".repeat(64)},request,credentials:{kind:"https",token:githubFixtureToken}});
  const output=brokerWatchWorkerOutput.parse({claim:input.claim,observation:{kind:"complete",collection}});
  const wire=new BrokerWireReader(watchWorkerFrame(input));
  assert.deepEqual(brokerWatchWorkerInput.parse(await wire.jsonHeader(brokerWatchPolicy.inputBytes)),input);await wire.end();
  assert.equal(brokerWatchWorkerOutputMatches(input,output),true);
  assert.equal(brokerWatchWorkerOutputMatches(input,brokerWatchWorkerOutput.parse({...output,claim:{...output.claim,nonce:"5".repeat(64)}})),false);
  assert.equal(brokerWatchWorkerOutputMatches(input,brokerWatchWorkerOutput.parse({...output,observation:{kind:"complete",collection:{...collection,
    feeds:{...collection.feeds,pull:{...collection.feeds.pull,id:1}}}}})),false);
  assert.equal(brokerWatchWorkerOutput.safeParse({...output,credentials:input.credentials}).success,false);
  assert.equal(brokerWatchWorkerInput.safeParse({...input,claim:{...input.claim,target:{...input.claim.target,generation:1}}}).success,false);
  const foreign={...collection.cache,bindingDigest:"0".repeat(64)},changed={binding,cache:foreign};
  assert.equal(brokerWatchWorkerInput.safeParse({...input,request:changed,claim:{...input.claim,target:{...input.claim.target,requestDigest:canonicalDigest(changed)}}}).success,false);
  await fixture.assertClean();
});

test("per-page 304 reuse retains pagination and feed content; changed overlap queries have no old validator", async t => {
  let repeated = false;
  const seen = new Map<string, string>();
  const fixture = await ownedGitHubFixture(t, (request): Reply => {
    const url = new URL(`https://api.github.com${request.path}`), etag = `"page-${canonicalDigest(request.path)}"`;
    if (repeated && request.etag === etag) return { status: 304, body: null };
    if (repeated && url.searchParams.has("since")) assert.equal(request.etag, seen.get(request.path));
    seen.set(request.path, etag);
    const reply = standard(request);
    if (url.pathname.endsWith("/reviews") && url.searchParams.get("page") === "1") {
      url.searchParams.set("page", "2");
      return { ...reply, headers: { etag, link: `<${url}>; rel="next"` } };
    }
    if (url.pathname.endsWith("/reviews")) return { status: 200, body: [{ ...review, id: 11, body: "Second page" }], headers: { etag } };
    return { ...reply, headers: { etag, "x-poll-interval": "90" } };
  });
  const first = await fixture.api.collectWatch({ binding, cache: null }); repeated = true;
  const second = await fixture.api.collectWatch({ binding, cache: first.cache });
  const third = await fixture.api.collectWatch({ binding, cache: second.cache });
  assert.deepEqual(first.feeds, second.feeds); assert.deepEqual(second.feeds, third.feeds);
  assert.equal(third.feeds.reviews.length, 2); assert.equal(first.pollIntervalMs, 90_000);
  assert.ok(fixture.received.some(request => request.etag && request.path.includes("page=2")));
  assert.ok(fixture.received.some(request => request.path.includes("since=")));
  assert.equal(third.cache.pages.length, 7); await fixture.assertClean();
});

test("Last-Modified conditional reads reuse bodies and preserve deleted-user feedback", async t => {
  let repeated = false;
  const modified = "Thu, 03 Dec 2026 00:00:00 GMT";
  const fixture = await ownedGitHubFixture(t, request => {
    if (repeated && request.modifiedSince === modified) return { status: 304, body: null };
    const reply = standard(request);
    return { ...reply, body: request.path.includes("/reviews?") ? [{ ...review, user: null }] : reply.body, headers: { "last-modified": modified } };
  });
  const first = await fixture.api.collectWatch({ binding, cache: null }); repeated = true;
  const second = await fixture.api.collectWatch({ binding, cache: first.cache });
  assert.deepEqual(second.feeds, first.feeds); assert.equal(second.feeds.reviews[0].user, null);
  assert.ok(fixture.received.some(request => request.modifiedSince === modified)); await fixture.assertClean();
});

test("edited review and inline bodies change identity, while unchanged full collections retain their digest", async t => {
  let edited = false;
  const fixture = await ownedGitHubFixture(t, request => {
    const reply = standard(request);
    if (edited && request.path.includes("/reviews?")) return { status: 200, body: [{ ...review, body: "Edited review" }] };
    if (edited && request.path.includes("/comments?") && request.path.startsWith(pullPath)) return { status: 200, body: [{ ...inline, body: "Edited inline", updated_at: "2026-12-03T00:01:00Z" }] };
    return reply;
  });
  const first = await fixture.api.collectWatch({ binding, cache: null });
  const same = await fixture.api.collectWatch({ binding, cache: first.cache });
  assert.equal(canonicalDigest(first.feeds), canonicalDigest(same.feeds)); edited = true;
  const changed = await fixture.api.collectWatch({ binding, cache: same.cache });
  assert.notEqual(canonicalDigest(first.feeds.reviews), canonicalDigest(changed.feeds.reviews));
  assert.notEqual(canonicalDigest(first.feeds.inline), canonicalDigest(changed.feeds.inline));
  assert.equal(changed.cache.updatedThrough, "2026-12-03T00:01:00Z"); await fixture.assertClean();
});

test("newest external status per context supersedes historical failure, including a pending replacement", async t => {
  const fixture = await ownedGitHubFixture(t, request => request.path.includes("/statuses?") ? { status: 200, body: [
    { ...status, id: 62, state: "pending", updated_at: "2026-12-03T00:02:00Z" }, status,
    { ...status, id: 61, state: "success", updated_at: "2026-12-03T00:01:00Z" },
  ] } : standard(request));
  const result = await fixture.api.collectWatch({ binding, cache: null });
  assert.equal(result.feeds.statuses.length, 1); assert.equal(result.feeds.statuses[0].state, "pending"); await fixture.assertClean();
});

test("observation identity is stable across timestamp-only edits and changes for content or remote head", async t => {
  const fixture = await ownedGitHubFixture(t, standard), { feeds } = await fixture.api.collectWatch({ binding, cache: null });
  const original = watchFeedback(binding, feeds), changedTimestamp = watchFeedback(binding, { ...feeds,
    conversation: feeds.conversation.map(value => ({ ...value, updated_at: "2026-12-03T00:02:00Z" })) });
  assert.deepEqual(original.map(value => value.keyDigest), changedTimestamp.map(value => value.keyDigest));
  const edited = watchFeedback(binding, { ...feeds, reviews: feeds.reviews.map(value => ({ ...value, body: "Edited" })) });
  assert.notEqual(original[0].contentDigest, edited[0].contentDigest);
  const moved = watchFeedback(binding, { ...feeds, pull: { ...feeds.pull, head: { ...feeds.pull.head, sha: oldHead } } });
  assert.ok(original.every((value, index) => value.keyDigest !== moved[index].keyDigest));
  assert.ok(original.every(value => value.provenance === "untrusted_github")); await fixture.assertClean();
});

test("only terminal current-head failures qualify; newer pending runs supersede failed predecessors", async t => {
  const fixture = await ownedGitHubFixture(t, standard), { feeds } = await fixture.api.collectWatch({ binding, cache: null });
  const failed = watchFeedback(binding, feeds).filter(value => value.classification === "failed_ci");
  assert.equal(failed.length, 2);
  const pending = watchFeedback(binding, { ...feeds, checks: [feeds.checks[0], { ...feeds.checks[0], id: 41, status: "in_progress", completed_at: null, conclusion: null }],
    statuses: [feeds.statuses[0], { ...feeds.statuses[0], id: 61, state: "pending" }] });
  assert.equal(pending.filter(value => value.classification === "failed_ci").length, 0);
  const stale = watchFeedback(binding, { ...feeds, pull: { ...feeds.pull, head: { ...feeds.pull.head, sha: oldHead } } });
  assert.equal(stale.filter(value => value.classification === "failed_ci").length, 0); await fixture.assertClean();
});

test("own marked comments are observations without repair eligibility; copied markers and owner-authored feedback stay untrusted", async t => {
  const fixture = await ownedGitHubFixture(t, standard), { feeds } = await fixture.api.collectWatch({ binding, cache: null });
  const body = `Literal reply\n\n<!-- crew-job:${jobId} crew-operation:${randomUUID()} -->`;
  const observations = watchFeedback(binding, { ...feeds, reviews: [], inline: [], checks: [], statuses: [], conversation: [
    { ...feeds.conversation[0], body }, { ...feeds.conversation[0], id: 31, body, user: { id: 500, login: "owner" } },
  ] });
  assert.equal(observations[0].classification, "self_comment"); assert.equal(observations[1].classification, "feedback");
  assert.equal(observations[1].provenance, "untrusted_github"); await fixture.assertClean();
});

test("merge or closure is observed with metadata alone, without fetching feedback or changing GitHub", async t => {
  for (const merged_at of [null, timestamp]) await t.test(merged_at ?? "closed", async t => {
    const fixture = await ownedGitHubFixture(t, () => ({ status: 200, body: { ...pull, state: "closed", merged_at } }));
    const result = await fixture.api.collectWatch({ binding, cache: null });
    assert.equal(result.feeds.pull.state, "closed"); assert.equal(result.feeds.pull.merged_at, merged_at);
    assert.equal(fixture.received.length, 1); await fixture.assertClean();
  });
});

test("moved head or merge during a collection refuses the entire mixed batch", async t => {
  for (const changed of [{ ...pull, head: { ...pull.head, sha: oldHead } }, { ...pull, state: "closed", merged_at: timestamp }]) await t.test(changed.state, async t => {
    let metadata = 0;
    const fixture = await ownedGitHubFixture(t, request => request.path === pullPath && ++metadata === 2 ? { status: 200, body: changed } : standard(request));
    await assert.rejects(fixture.api.collectWatch({ binding, cache: null }), error => error instanceof GitHubWatchRefused && error.reason === "head_changed");
    await fixture.assertClean();
  });
});

test("foreign PR, review, inline, conversation, check and status bindings never yield an accepted collection", async t => {
  const mutations = [
    { path: pullPath, body: { ...pull, id: 1 } },
    { path: `${pullPath}/reviews`, body: [{ ...review, pull_request_url: review.pull_request_url + "9" }] },
    { path: `${pullPath}/comments`, body: [{ ...inline, html_url: "https://other.invalid/pull/17" }] },
    { path: `${api}/issues/17/comments`, body: [{ ...conversation, issue_url: conversation.issue_url + "9" }] },
    { path: `${api}/commits/${head}/check-runs`, body: { total_count: 1, check_runs: [{ ...check, head_sha: oldHead }] } },
    { path: `${api}/commits/${head}/statuses`, body: [{ ...status, url: status.url.replace(head, oldHead) }] },
  ];
  for (const mutation of mutations) await t.test(mutation.path, async t => {
    const fixture = await ownedGitHubFixture(t, request => request.path.split("?")[0] === mutation.path ? { status: 200, body: mutation.body } : standard(request));
    await assert.rejects(fixture.api.collectWatch({ binding, cache: null }), GitHubWatchRefused); await fixture.assertClean();
  });
});

test("foreign continuation and credentialed redirects are refused without visiting their targets", async t => {
  for (const redirect of [false, true]) await t.test(String(redirect), async t => {
    const fixture = await ownedGitHubFixture(t, request => request.path === pullPath ? redirect ?
      { status: 302, body: {}, headers: { location: "https://other.invalid/receiver" } } : standard(request) :
      { status: 200, body: [review], headers: { link: '<https://other.invalid/receiver?page=2>; rel="next"' } });
    await assert.rejects(fixture.api.collectWatch({ binding, cache: null }));
    assert.ok(fixture.received.every(request => request.path.startsWith(pullPath))); await fixture.assertClean();
  });
});

test("unexpected 304 and foreign-binding cache are refused instead of implying an empty feed", async t => {
  const fixture = await ownedGitHubFixture(t, () => ({ status: 304, body: null }));
  await assert.rejects(fixture.api.collectWatch({ binding, cache: null }), GitHubWatchRefused);
  await assert.rejects(fixture.api.collectWatch({ binding, cache: { bindingDigest: "0".repeat(64), updatedThrough: null, pages: [] } }), GitHubWatchRefused);
  assert.equal(fixture.received.length, 1); await fixture.assertClean();
});

test("a missing check-run page or a failed later feedback page cannot become a complete collection", async t => {
  for (const mode of ["checks", "reviews"]) await t.test(mode, async t => {
    const fixture = await ownedGitHubFixture(t, request => {
      if (mode === "checks" && request.path.includes("/check-runs?")) return { status: 200, body: { total_count: 2, check_runs: [check] } };
      if (mode === "reviews" && request.path.includes("/reviews?")) {
        const next = new URL(`https://api.github.com${request.path}`);
        if (next.searchParams.get("page") === "2") return { status: 503, body: {} };
        next.searchParams.set("page", "2"); return { status: 200, body: [review], headers: { link: `<${next}>; rel="next"` } };
      }
      return standard(request);
    });
    await assert.rejects(fixture.api.collectWatch({ binding, cache: null })); await fixture.assertClean();
  });
});

test("rate-limited reads honor both Retry-After and exhausted reset without retrying", async t => {
  for (const status of [403, 429]) await t.test(String(status), async t => {
    const fixture = await ownedGitHubFixture(t, () => ({ status, body: { message: "fixture rate limit" },
      headers: { "retry-after": "120", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 180) } }));
    await assert.rejects(fixture.api.collectWatch({ binding, cache: null }), error => error instanceof GitHubBrokerRefused &&
      error.retryAfterMs !== undefined && error.retryAfterMs > 170_000 && error.retryAfterMs <= 180_000);
    assert.equal(fixture.received.length, 1); await fixture.assertClean();
  });
});

test("the explicit page and aggregate byte limits refuse incomplete history", async t => {
  for (const mode of ["pages", "bytes"]) await t.test(mode, async t => {
    const fixture = await ownedGitHubFixture(t, request => {
      if (!request.path.includes("/reviews?")) return standard(request);
      if (mode === "bytes") return { status: 200, body: Array.from({ length: 9 }, (_, index) => ({ ...review, id: index + 1, body: "x".repeat(250_000) })) };
      const next = new URL(`https://api.github.com${request.path}`); next.searchParams.set("page", String(Number(next.searchParams.get("page")) + 1));
      return { status: 200, body: [review], headers: { link: `<${next}>; rel="next"` } };
    });
    await assert.rejects(fixture.api.collectWatch({ binding, cache: null }), error => error instanceof GitHubWatchRefused && error.reason === "read_limit");
    assert.equal(fixture.received.length, mode === "pages" ? 65 : 2); await fixture.assertClean();
  });
});
