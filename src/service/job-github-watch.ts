import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { githubPullBinding, githubCommentBinding, githubRepositoryName } from "./job-github-contract.ts";
import { githubWatchCollectionInput, githubWatchCache, githubWatchPage, githubWatchFeeds, githubWatchPolicy,
  githubWatchCheck, GitHubWatchRefused, type GitHubWatchResponse, type githubWatchValidator } from "./job-github-watch-contract.ts";

type Validator = z.infer<typeof githubWatchValidator>;
type Page = z.infer<typeof githubWatchPage>;
type Feed = Page["feed"];
type Reader = (path: string, validator: Validator | null) => Promise<GitHubWatchResponse>;
const refused = (reason: GitHubWatchRefused["reason"]) => new GitHubWatchRefused(reason);
function boundUrl(raw: string, origin: string, path: string) {
  const url = new URL(raw);
  return url.origin === origin && !url.username && !url.password && !url.search && url.pathname.toLowerCase() === path.toLowerCase();
}
function continuation(link: string | null, path: string, page: number) {
  if (link === null) return false;
  const entries = link.split(",").map(value => /^\s*<([^<>]+)>;\s*rel="(next|prev|first|last)"\s*$/.exec(value));
  if (entries.some(value => value === null)) throw refused("binding");
  const next = entries.filter(value => value?.[2] === "next");
  if (next.length > 1) throw refused("binding");
  if (!next.length) return false;
  const actual = new URL(next[0]?.[1] ?? ""), expected = new URL(`https://api.github.com${path}`);
  expected.searchParams.set("page", String(page + 1)); actual.searchParams.sort(); expected.searchParams.sort();
  if (actual.href !== expected.href) throw refused("binding");
  if (page >= githubWatchPolicy.pages) throw refused("read_limit");
  return true;
}

/** Fixed provider recipes only; the caller supplies the worker's private GET
 * transport. Cached representations never confer publication authority. */
export async function collectGitHubWatch(input: unknown, read: Reader) {
  const { binding, cache } = githubWatchCollectionInput.parse(input), bindingDigest = canonicalDigest(binding);
  if (cache !== null && cache.bindingDigest !== bindingDigest) throw refused("cache");
  const name = githubRepositoryName(binding.repository), apiPull = `/repos/${name}/pulls/${binding.registration.number}`,
    htmlPull = `/${name}/pull/${binding.registration.number}`;
  const saved = new Map(cache?.pages.map(page => [page.path, page])), pages: Page[] = [];
  let bytes = 0, pollIntervalMs = 0;
  const fetch = async (feed: Feed, path: string, conditional = true): Promise<Page> => {
    const prior = saved.get(path), validator = conditional && prior?.feed === feed ? { etag: prior.etag, lastModified: prior.lastModified } : null;
    const response = await read(path, validator);
    pollIntervalMs = Math.max(pollIntervalMs, response.pollIntervalMs ?? 0);
    if (response.status === 304 && (!conditional || !prior || prior.feed !== feed || (!prior.etag && !prior.lastModified))) throw refused("cache");
    if (response.status !== 200 && response.status !== 304) throw refused("binding");
    const checks = response.status === 200 && feed === "checks" ?
      z.object({ total_count: z.int().nonnegative(), check_runs: z.array(githubWatchCheck).max(100) }).parse(response.body) : null;
    const page = response.status === 304 ? prior : githubWatchPage.parse({ feed, path, etag: response.etag,
      lastModified: response.lastModified, link: response.link,
      ...(checks ? { totalCount: checks.total_count } : {}), value: checks ? checks.check_runs : response.body });
    if (!page) throw refused("cache");
    if (page.feed === "pull") {
      const pull = page.value, registered = binding.registration;
      if (!githubPullBinding(pull, binding.repository) || pull.id !== registered.id || pull.number !== registered.number ||
          pull.node_id !== registered.nodeId || pull.base.repo?.id !== registered.repositoryId || pull.head.repo?.id !== registered.repositoryId ||
          pull.head.repo.full_name.toLowerCase() !== name || pull.head.ref !== binding.head || pull.base.ref !== binding.base) throw refused("binding");
    } else if (page.feed === "reviews" || page.feed === "inline") {
      for (const item of page.value) if (!boundUrl(item.pull_request_url, "https://api.github.com", apiPull) ||
          new URL(item.pull_request_url).hash || !boundUrl(item.html_url, "https://github.com", htmlPull)) throw refused("binding");
    } else if (page.feed === "conversation") {
      if (page.value.some(item => !githubCommentBinding(item, binding.repository, binding.registration.number))) throw refused("binding");
    } else if (page.feed === "checks") {
      for (const item of page.value) if (!boundUrl(item.url, "https://api.github.com", `/repos/${name}/check-runs/${item.id}`) ||
          new URL(item.url).hash || item.head_sha !== head) throw refused("binding");
    } else if (page.feed === "statuses") {
      for (const item of page.value) if (!boundUrl(item.url, "https://api.github.com", `/repos/${name}/statuses/${head}`) || new URL(item.url).hash) throw refused("binding");
    }
    bytes += Buffer.byteLength(JSON.stringify(page));
    if (bytes > githubWatchPolicy.bytes) throw refused("read_limit");
    return page;
  };
  const first = await fetch("pull", apiPull);
  if (first.feed !== "pull") throw refused("binding");
  pages.push(first);
  const head = first.value.head.sha;
  const feeds = githubWatchFeeds.parse({ pull: first.value, reviews: [], inline: [], conversation: [], checks: [], statuses: [] });
  let updatedThrough = cache?.updatedThrough ?? null;
  if (first.value.state === "open" && first.value.merged_at === null) {
    const since = cache?.updatedThrough === null || cache === null ? null :
      new Date(Math.max(0, Date.parse(cache.updatedThrough) - githubWatchPolicy.overlapMs)).toISOString();
    const sources = [
      { feed: "reviews", path: `${apiPull}/reviews` }, { feed: "inline", path: `${apiPull}/comments` },
      { feed: "conversation", path: `/repos/${name}/issues/${binding.registration.number}/comments` },
      { feed: "checks", path: `/repos/${name}/commits/${head}/check-runs` },
      { feed: "statuses", path: `/repos/${name}/commits/${head}/statuses` },
    ] as const;
    for (const source of sources) {
      let checkTotal: number | null = null;
      const query = new URLSearchParams({ per_page: "100", page: "1" });
      if (source.feed === "checks") query.set("filter", "latest");
      if (since !== null && (source.feed === "inline" || source.feed === "conversation")) query.set("since", since);
      if (source.feed === "inline" || source.feed === "conversation") { query.set("sort", "updated"); query.set("direction", "asc"); }
      for (let index = 1;; index++) {
        query.set("page", String(index));
        const path = `${source.path}?${query}`, page = await fetch(source.feed, path);
        pages.push(page);
        switch (page.feed) {
          case "pull": throw refused("binding");
          case "reviews": feeds.reviews.push(...page.value); break;
          case "inline": feeds.inline.push(...page.value); break;
          case "conversation": feeds.conversation.push(...page.value); break;
          case "checks":
            if (page.totalCount > githubWatchPolicy.pages * 100) throw refused("read_limit");
            if (checkTotal !== null && page.totalCount !== checkTotal) throw refused("binding");
            checkTotal = page.totalCount; feeds.checks.push(...page.value); break;
          case "statuses": feeds.statuses.push(...page.value); break;
        }
        if (!continuation(page.link, path, index)) break;
      }
      if (source.feed === "checks" && new Set(feeds.checks.map(check => check.id)).size !== checkTotal) throw refused("binding");
    }
    // The complete batch describes one head. A moved head is recollected,
    // never admitted as current CI by combining two different observations.
    const last = await fetch("pull", apiPull, false);
    if (last.feed !== "pull") throw refused("binding");
    if (last.value.head.sha !== head || last.value.state !== first.value.state || last.value.merged_at !== first.value.merged_at) throw refused("head_changed");
    pages[0] = last; feeds.pull = last.value;
    for (const item of [...feeds.inline, ...feeds.conversation]) if (updatedThrough === null || Date.parse(item.updated_at) > Date.parse(updatedThrough)) updatedThrough = item.updated_at;
  }
  // List-statuses includes old runs. Only the newest observation for a context
  // describes its current state; a superseded failure is not a new failure.
  feeds.statuses = [...new Map([...feeds.statuses].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id).map(item => [item.context, item])).values()];
  const nextCache = githubWatchCache.parse({ bindingDigest, updatedThrough, pages });
  return { feeds: githubWatchFeeds.parse(feeds), cache: nextCache, pollIntervalMs };
}
