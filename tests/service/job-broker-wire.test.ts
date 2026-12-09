import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { candidateManifest, candidateReceiptFromManifest } from "../../src/service/job-candidate-contract.ts";
import { prepareCandidateTree } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob, encodeGitCommit, gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { brokerWorkerDiagnostic, brokerWorkerInput, brokerWorkerFacts, brokerWorkerOutput, brokerWorkerOutputMatches, brokerWorkerResult } from "../../src/service/job-broker-worker-contract.ts";
import { BrokerWireReader, BrokerWireRefused, brokerWorkerFrame } from "../../src/service/job-broker-wire.ts";
import { draftPullPlan, conversationCommentPlan, githubPublicationBody } from "../../src/service/job-github-contract.ts";

function fixture(format: typeof gitObjectFormat.options[number]) {
  const files = new Map([["binary", Buffer.from([0, 255, 1, 0, 10])], ["e\u0301 🪶.txt", Buffer.from("Exact bytes 🪶\n")]]);
  const tree = prepareCandidateTree({ format, entries: [...files].map(([path, bytes]) => ({ kind: "file", mode: "100644", path, bytes: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"), gitBlob: encodeGitBlob({ format, bytes }).id })) });
  const request = { jobId: randomUUID(), generation: 1, candidateId: randomUUID(), operationId: randomUUID(), attemptId: randomUUID(), bindingRevision: 1,
    parentTreeDigest: "a".repeat(64), parentGitTree: tree.gitTree, format, tracked: [], newPaths: [...files.keys()] };
  const manifest = candidateManifest.parse({ version: 1, request, requestDigest: canonicalDigest(request), installationId: randomUUID(), policyDigest: "b".repeat(64),
    leaseDigest: "c".repeat(64), selectionDigest: "d".repeat(64), entries: tree.entries, treeDigest: tree.treeDigest, gitTree: tree.gitTree,
    bytes: [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0), capturedAt: new Date().toISOString() });
  const author = { name: "Fixture", email: "fixture@example.invalid", unixSeconds: 1700000000 };
  const plan = { format, tree: tree.gitTree, parent: null, author, committer: author, message: "Exact bytes e\u0301 🪶" };
  const prepared = { version: 1, backend: "broker", kind: "commit_candidate", descriptorDigest: "1".repeat(64), bindingRevision: 1,
    authorizationDigest: "2".repeat(64), workspaceLeaseDigest: "3".repeat(64), recipe: { kind: "commit", plan, candidate: candidateReceiptFromManifest(manifest) } };
  const input = brokerWorkerInput.parse({ version: 1, kind: "candidate_commit", credentials: { kind: "none" }, manifest, maxBytes: 1048576,
    programs: { credentialHelper: "/usr/libexec/crew/git-credential", hooksDirectory: "/usr/libexec/crew/hooks" }, intent: {
      ownerId: "fixture", jobId: request.jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), backend: "broker", inputDigest: "4".repeat(64), preparedDigest: canonicalDigest(prepared), prepared } });
  if (input.kind !== "candidate_commit") assert.fail();
  const body = Buffer.concat(manifest.entries.map(entry => { const bytes = files.get(entry.path); assert.ok(bytes); return bytes; }));
  return { input, body, plan };
}
async function* chunks(bytes: Buffer, length = 3) { for (let start = 0; start < bytes.length; start += length) yield bytes.subarray(start, start + length); }
async function collect(source: AsyncIterable<Uint8Array>) { const result: Buffer[] = []; for await (const bytes of source) result.push(Buffer.from(bytes)); return Buffer.concat(result); }

for (const format of gitObjectFormat.options) test(`fragmented ${format} worker frames preserve exact binary blobs and Unicode metadata`, async () => {
  const { input, body } = fixture(format), packet = await collect(brokerWorkerFrame(input, chunks(body)));
  const reader = new BrokerWireReader(chunks(packet, 1)), parsed = await reader.header();
  assert.deepEqual(parsed, input);
  const received: Buffer[] = [];
  for (const entry of input.manifest.entries) received.push(await collect(reader.blob(entry.bytes)));
  assert.deepEqual(Buffer.concat(received), body); await reader.end();
});
test("worker framing refuses noncanonical or oversized lengths before allocating their declared payload", async () => {
  for (const prefix of [Buffer.from("ffffffff\n"), Buffer.from("00000000\n"), Buffer.from("0000000g\n"), Buffer.from([0xb0, 48, 48, 48, 48, 48, 48, 49, 10])]) {
    await assert.rejects(new BrokerWireReader(chunks(prefix)).header(), BrokerWireRefused);
  }
});
test("candidate frame boundaries refuse missing, extra and mismatched declared bytes", async () => {
  const { input, body } = fixture("sha1");
  await assert.rejects(collect(brokerWorkerFrame(input, chunks(body.subarray(1)))), BrokerWireRefused);
  await assert.rejects(collect(brokerWorkerFrame(input, chunks(Buffer.concat([body, Buffer.from([0])])))), BrokerWireRefused);
  const packet = await collect(brokerWorkerFrame(input, chunks(body))), short = new BrokerWireReader(chunks(packet.subarray(0, packet.length - 1)));
  await short.header(); await assert.rejects(collect(short.blob(body.length)), BrokerWireRefused);
  const extra = new BrokerWireReader(chunks(Buffer.concat([packet, Buffer.from([0])])));
  await extra.header(); await collect(extra.blob(body.length)); await assert.rejects(extra.end(), BrokerWireRefused);
  assert.equal(brokerWorkerInput.safeParse({ ...input, manifest: { ...input.manifest, bytes: input.manifest.bytes + 1 } }).success, false);
});
test("worker candidate input and output remain bound to their exact immutable target and receipt", () => {
  const { input, plan } = fixture("sha1");
  assert.equal(brokerWorkerInput.safeParse({ ...input, manifest: { ...input.manifest, selectionDigest: "0".repeat(64) } }).success, false);
  const facts = brokerWorkerFacts.parse({ kind: "commit", commit: encodeGitCommit(plan).id, tree: plan.tree, parent: null,
    metadataDigest: canonicalDigest(plan), manifestDigest: canonicalDigest(input.manifest) });
  const { prepared: _, ...target } = input.intent;
  const output = brokerWorkerOutput.parse({ version: 1, target, recipeDigest: canonicalDigest(input.intent.prepared.recipe), facts, result: brokerWorkerResult(facts) });
  assert.equal(brokerWorkerOutputMatches(input, output), true);
  if (facts.kind !== "commit") assert.fail("Missing commit facts");
  for (const badFacts of [
    { ...facts, commit: encodeGitCommit({ ...plan, message: "Different message" }).id },
    { ...facts, tree: facts.commit }, { ...facts, parent: facts.commit },
    { ...facts, metadataDigest: "0".repeat(64) }, { ...facts, manifestDigest: "0".repeat(64) },
  ]) {
    const bad = brokerWorkerOutput.parse({ ...output, facts: badFacts, result: brokerWorkerResult(badFacts) });
    assert.equal(brokerWorkerOutputMatches(input,bad),false,"A self-consistent reply cannot change the prepared commit");
  }

  assert.equal(brokerWorkerOutputMatches(input, { ...output, target: { ...output.target, attemptId: randomUUID() } }), false);
  assert.equal(brokerWorkerOutput.safeParse({ ...output, result: { text: "fabricated success", isError: false } }).success, false);
});

test("broker read diagnostics retain only bounded public codes", () => {
  const diagnostic = { event: "crew.broker.read_refused", phase: "github", reason: "github_unavailable", networkFailure: "EAI_AGAIN" };
  assert.deepEqual(brokerWorkerDiagnostic.parse(diagnostic), diagnostic);
  for (const value of [
    { ...diagnostic, message: "synthetic credential must never be logged" },
    { ...diagnostic, reason: "synthetic credential must never be logged" },
    { ...diagnostic, networkFailure: "https://synthetic-private-endpoint.invalid" },
    { ...diagnostic, phase: "arbitrary subprocess error" },
  ]) assert.equal(brokerWorkerDiagnostic.safeParse(value).success, false);
});

test("self-consistent PR and comment worker replies cannot replace the saved publication plan", () => {
  const source = fixture("sha1").input, principal = { id: 1234, login: "fixture" }, timestamp = "2026-12-06T00:00:00Z";
  const draft = draftPullPlan.parse({ repository: { host: "github.com", owner: "fixture", name: "repository" }, repositoryId: 99,
    jobId: source.intent.jobId, operationId: source.intent.operationId, principalId: principal.id,
    head: `codex/crew-${source.intent.jobId}`, base: "main", target: { format: "sha1", hex: "a".repeat(40) }, title: "Saved title", text: "Saved literal reply 🪶" });
  const { title: _title, ...commentIdentity } = draft;
  const comment = conversationCommentPlan.parse({ ...commentIdentity, number: 17, pullId: 4321 });
  const repo = { id: 99, full_name: "fixture/repository" };
  const pull = { id: 4321, number: 17, node_id: "PR_fixture", state: "open", draft: true, title: draft.title,
    body: githubPublicationBody(draft), user: principal, head: { ref: draft.head, sha: draft.target.hex, repo },
    base: { ref: draft.base, sha: "b".repeat(40), repo }, html_url: "https://github.com/fixture/repository/pull/17",
    created_at: timestamp, updated_at: timestamp, merged_at: null };
  const reply = { id: 551, node_id: "IC_fixture", body: githubPublicationBody(comment), user: principal,
    issue_url: "https://api.github.com/repos/fixture/repository/issues/17", html_url: "https://github.com/fixture/repository/pull/17#issuecomment-551",
    created_at: timestamp, updated_at: timestamp };
  for (const kind of ["create_draft", "reply"]) {
    const recipe = kind === "create_draft" ? { kind, plan: draft } : { kind, plan: comment };
    const prepared = { version: 1, backend: "broker", kind: kind === "create_draft" ? "create_draft_pr" : "reply_to_conversation",
      descriptorDigest: "1".repeat(64), bindingRevision: 1, authorizationDigest: "2".repeat(64), workspaceLeaseDigest: "3".repeat(64), recipe };
    const input = brokerWorkerInput.parse({ version: 1, kind: "recipe", credentials: { kind: "https", token: "fixture_only_unused_credential" },
      maxBytes: source.maxBytes, programs: source.programs, intent: { ...source.intent, prepared, preparedDigest: canonicalDigest(prepared) } });
    const facts = brokerWorkerFacts.parse(kind === "create_draft" ? { kind, pull } : { kind, comment: reply });
    const { prepared: _prepared, ...target } = input.intent;
    const output = brokerWorkerOutput.parse({ version: 1, target, recipeDigest: canonicalDigest(recipe), facts, result: brokerWorkerResult(facts) });
    assert.equal(brokerWorkerOutputMatches(input, output), true);
    const substituted = facts.kind === "create_draft" ? [
      { ...facts, pull: { ...facts.pull, body: facts.pull.body + " changed" } },
      { ...facts, pull: { ...facts.pull, user: { ...principal, id: 321 } } },
      { ...facts, pull: { ...facts.pull, head: { ...facts.pull.head, sha: "c".repeat(40) } } },
    ] : facts.kind === "reply" ? [
      { ...facts, comment: { ...facts.comment, body: facts.comment.body + " changed" } },
      { ...facts, comment: { ...facts.comment, user: { ...principal, id: 321 } } },
      { ...facts, comment: { ...facts.comment, issue_url: facts.comment.issue_url.replace("issues/17", "issues/18") } },
    ] : [];
    assert.equal(substituted.length, 3);
    for (const value of substituted) {
      const changed = brokerWorkerFacts.parse(value);
      const envelope = brokerWorkerOutput.parse({ ...output, facts: changed, result: brokerWorkerResult(changed) });
      assert.equal(brokerWorkerOutputMatches(input, envelope), false, "A matching envelope cannot authorize different publication facts");
    }
  }
});

test("fetch facts preserve historical bundles and bind new source inventories to the fetched commit", () => {
  const { input, plan } = fixture("sha1"), commit = encodeGitCommit(plan).id;
  const legacy = { kind: "fetch", commit, ref: `refs/crew/fetch/${input.intent.operationId}`,
    bundle: { version: 1, bundleId: input.intent.operationId, commit, bytes: 100, digest: "a".repeat(64) } };
  assert.deepEqual(brokerWorkerFacts.parse(legacy), legacy);
  const sourceTree = { version: 1, sourceId: input.intent.operationId, commit, gitTree: plan.tree, treeDigest: input.manifest.treeDigest,
    manifestDigest: "b".repeat(64), metadataBytes: 1024, bytes: input.manifest.bytes, entries: input.manifest.entries.length };
  assert.equal(brokerWorkerFacts.safeParse({ ...legacy, sourceTree }).success, true);
  assert.equal(brokerWorkerFacts.safeParse({ ...legacy, sourceTree: { ...sourceTree, commit: plan.tree } }).success, false);
  assert.equal(brokerWorkerFacts.safeParse({ ...legacy, sourceTree: { ...sourceTree, sourceId: randomUUID() } }).success, false);
  assert.equal(brokerWorkerFacts.safeParse({ ...legacy, bundle: { ...legacy.bundle, commit: plan.tree } }).success, false);
});
