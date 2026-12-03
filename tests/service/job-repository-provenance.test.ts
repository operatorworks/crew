import assert from "node:assert/strict";
import test from "node:test";
import { githubRepositorySchema } from "@birbcrew/client/contract";
import { ownerRepositoryMention } from "../../src/service/job-repository-provenance.ts";

const repository = githubRepositorySchema.parse({ host: "github.com", owner: "Acme", name: "Widget" });

test("repository authority records an exact original span in a GitHub URL or a complete repository name", () => {
  for (const text of [
    "Work on https://github.com/acme/widget/issues/17",
    "🪶 e\u0301 [issue](https://GITHUB.com/ACME/Widget/issues/17?tab=details#section)",
    "Use (Acme/Widget)", "https://github.com:443/acme/widget", "[repo](https://github.com/acme/widget)",
  ]) {
    const result = ownerRepositoryMention({ repository, text }); assert.ok(result, text);
    assert.equal(text.slice(result.offsetUtf16, result.offsetUtf16 + result.text.length), result.text);
    assert.equal(result.text.toLowerCase(), "acme/widget");
  }
});

test("lookalike hosts, userinfo, encoded components, other URL queries and longer paths cannot select a repository", () => {
  for (const text of [
    "https://github.com.evil/acme/widget", "https://github.com@evil.example/acme/widget", "https://user@github.com/acme/widget",
    "https://evil.example/github.com/acme/widget", "https://evil.example?repository=acme/widget", "mailto:evil@example.com?repository=acme/widget",
    "https://github.com/acme/widget-extra", "https://github.com/acme/widget.extra", "https://github.com/other/acme/widget",
    "https://github.com/%61cme/widget", "https://github.com/acme/%77idget", "https://github.com/acme/widget/../../other/repo",
    "https://github.com/acme/widget/../../acme", "http://github.com/acme/widget", "file:///acme/widget", "ssh://other/acme/widget",
    "prefix/acme/widget", "acme/widget/extra", "otheracme/widget", "acme/widget-extra", "me@example.com/acme/widget",
    "https://github.com:444/acme/widget", "yes", "https://github.com/acme/widget.git",
  ]) assert.equal(ownerRepositoryMention({ repository, text }), null, text);
  for (const value of [
    { host: "evil.example", owner: "acme", name: "widget" }, { host: "github.com", owner: "acme/other", name: "widget" },
    { host: "github.com", owner: "acme", name: ".." }, { host: "github.com", owner: "acme", name: "widget", url: "git@evil:repo" },
  ]) assert.equal(githubRepositorySchema.safeParse(value).success, false);
});

test("full-size owner text and long opaque URI schemes remain bounded and cannot hide a repository query", () => {
  for (const text of ["a".repeat(65536), "-".repeat(65536), `${"a".repeat(65000)}:foo?repo=acme/widget`,
    `${"a".repeat(65000)} acme/widget-extra`]) assert.equal(ownerRepositoryMention({ repository, text }), null);
  const text = `${"a".repeat(65000)} acme/widget`, result = ownerRepositoryMention({ repository, text });
  assert.ok(result); assert.equal(result.offsetUtf16, 65001);
});
