import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { nativeDatabase } from "./native-fixtures.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerMetadataFactsMatch, brokerWorkerFacts } from "../../src/service/job-broker-facts.ts";
import { githubPublicationDraftPlan, githubPublicationReadPlan, githubPublicationObservation } from "../../src/service/job-github-publication-contract.ts";
import { githubCompactPullFor, githubPublicationBody } from "../../src/service/job-github-contract.ts";

test("SQL and Node match compact publication facts against exact marked bytes and immutable identities", async t => {
  const { pool } = await nativeDatabase(t);
  const jobId = randomUUID(), repository = { host: "github.com", owner: "acme", name: "widget" },
    plan = githubPublicationDraftPlan.parse({ repository, repositoryId: 99, jobId, operationId: randomUUID(), principalId: 123,
      head: `codex/crew-${jobId}`, base: "main", target: { format: "sha1", hex: "a".repeat(40) }, baseCommit: { format: "sha1", hex: "b".repeat(40) },
      title: "\u0001".repeat(256), text: "\u0001".repeat(60000) }), recipe = { kind: "publication_draft", plan } as const,
    principal = { id: 123, login: "fixture" }, repo = { id: 99, full_name: "Acme/Widget" }, timestamp = "2026-12-03T00:00:00Z";
  const original = { id: 4321, number: 17, node_id: "PR_fixture", state: "open", draft: true, title: plan.title, body: githubPublicationBody(plan), user: principal,
    head: { ref: plan.head, sha: plan.target.hex, repo }, base: { ref: plan.base, sha: plan.baseCommit.hex, repo },
    html_url: "https://github.com/Acme/Widget/pull/17", created_at: timestamp, updated_at: timestamp, merged_at: null } as const;
  for (const [value, expected] of [
    [original,true], [{ ...original, state: "closed" },true], [{ ...original, body: original.body + "Changed" },false],
    [{ ...original, title: original.title + "Changed" },false], [{ ...original, user: { ...principal, id: 124 } },false],
    [{ ...original, head: { ...original.head, sha: "c".repeat(40) } },false], [{ ...original, draft: false },false],
  ] as const) {
    const facts = brokerWorkerFacts.parse({ kind: recipe.kind, pull: githubCompactPullFor(value) });
    assert.equal(brokerMetadataFactsMatch({ recipe, facts }),expected);
    assert.equal((await pool.query("SELECT birbcrew_ts.job_metadata_facts_match($1,$2) AS matches",[{ version: 4, recipe },facts])).rows[0].matches,expected);
  }
  const observation = githubPublicationObservation.parse({ version: 1, principal,
    repository: { ...repo, html_url: "https://github.com/Acme/Widget", default_branch: "other-default" },
    head: { ref: `refs/heads/${plan.head}`, commit: plan.target }, base: { ref: `refs/heads/${plan.base}`, commit: plan.baseCommit },
    pull: { kind: "absent", count: 0, scanDigest: canonicalDigest([]) } });
  for (const [observed, expected] of [[observation,false], [{ ...observation, head: { ...observation.head, commit: null } },true]] as const) {
    const facts = brokerWorkerFacts.parse({ kind: "publication_refused", recipe: recipe.kind, observation: observed });
    assert.equal(brokerMetadataFactsMatch({ recipe, facts }),expected);
    assert.equal((await pool.query("SELECT birbcrew_ts.job_metadata_facts_match($1,$2) AS matches",[{ version: 4, recipe },facts])).rows[0].matches,expected);
  }
  const read = { kind: "read_publication", plan: githubPublicationReadPlan.parse({ repository, jobId, head: plan.head, base: plan.base, registration: null }),
    observationId: randomUUID(), publication: { kind: "unpublished", commitId: randomUUID(), checks: { passed: 0, failed: 1, notRun: 1, cancelled: 0 } } } as const;
  const facts = brokerWorkerFacts.parse({ kind: read.kind, observationId: read.observationId, publication: read.publication, observation });
  assert.equal(brokerMetadataFactsMatch({ recipe: read, facts }),true);
  assert.equal((await pool.query("SELECT birbcrew_ts.job_metadata_facts_match($1,$2) AS matches",[{ version: 4, recipe: read },facts])).rows[0].matches,true);
  assert.equal((await pool.query("SELECT birbcrew_ts.job_github_string($1,100,1) AS matches",[JSON.stringify("😀".repeat(50))])).rows[0].matches,true);
  assert.equal((await pool.query("SELECT birbcrew_ts.job_github_string($1,100,1) AS matches",[JSON.stringify("😀".repeat(51))])).rows[0].matches,false);
});
