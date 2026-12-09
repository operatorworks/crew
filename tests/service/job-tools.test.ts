import assert from "node:assert/strict";
import test from "node:test";
import { codingToolOutcome } from "../../src/service/job-tools.ts";
import { codingToolDefinitions, parseCodingTool } from "../../src/service/job-tool-catalog.ts";

test("coding tool proposals preserve exact file and shell text with explicit guarded edits", () => {
  const body = "\ufeff  e\u0301\n\tKeep this exactly.\n";
  assert.deepEqual(parseCodingTool({ name: "write_file", arguments: { path: "src/file.txt", text: body, expectedDigest: null } }), { kind: "write", path: "src/file.txt", text: body, expectedDigest: null });
  const command = "  printf '%s\\n' 'e\u0301'\n";
  assert.equal(parseCodingTool({ name: "run_command", arguments: { command, purpose: "test" } }).kind, "command");
  assert.deepEqual(parseCodingTool({ name: "run_command", arguments: { command, purpose: "test" } }), { kind: "command", command, purpose: "test", cwd: ".", timeoutMs: 600000 });
  assert.throws(() => parseCodingTool({ name: "write_file", arguments: { path: "src/file.txt", text: body } }));
});

test("failed commands remain errors even when the helper itself exited successfully", () => {
  const success = { kind: "command", exitCode: 0, signal: null, timedOut: false };
  assert.deepEqual(codingToolOutcome(success, "command", 0), { isError: false });
  for (const result of [{ ...success, exitCode: 42 }, { ...success, exitCode: null, signal: "SIGKILL" }, { ...success, timedOut: true }]) {
    assert.deepEqual(codingToolOutcome(result, "command", 0), { isError: true });
  }
  assert.deepEqual(codingToolOutcome({ kind: "failed", code: "file_changed" }, "write", 1), { isError: true });
  assert.throws(() => codingToolOutcome({ kind: "read" }, "command", 0));
  assert.throws(() => codingToolOutcome(success, "command", 1));
});

test("untrusted proposals cannot supply host paths, runtime flags, credentials or arbitrary remote operations", () => {
  for (const path of ["/etc/passwd", "../escape", "a/../../escape", "a\\escape", "a\0b", "a//b"]) {
    assert.throws(() => parseCodingTool({ name: "read_file", arguments: { path } }), path);
  }
  for (const extra of [{ env: { SECRET: "sentinel" } }, { dockerArgs: ["--privileged"] }, { network: "host" }, { timeoutMs: 600001 }, { kind: "publish" }]) {
    assert.throws(() => parseCodingTool({ name: "run_command", arguments: { command: "true", purpose: "test", ...extra } }));
  }
  for (const name of ["exec_host", "merge", "push", "checkout", "read_credentials"]) assert.throws(() => parseCodingTool({ name, arguments: {} }));
  assert.throws(() => parseCodingTool({ name: "write_file", arguments: { path: "large", text: "💥".repeat(65537), expectedDigest: null } }));
  assert.equal(codingToolDefinitions.length, 16);
  assert.ok(codingToolDefinitions.every(tool => tool.parameters.additionalProperties === false));
});

test("checkout accepts only a completed fetch reference and no clone options", () => {
  const fetchOperationId = "ffffffff-ffff-ffff-ffff-ffffffffffff";
  assert.deepEqual(parseCodingTool({ name: "checkout_repository", arguments: { fetchOperationId } }), { kind: "checkout_repository", fetchOperationId });
  for (const extra of [{ path: "/tmp/repository" }, { repository: { host: "github.com", owner: "other", name: "repository" } }, { command: "git clone" }, { remote: "ssh://other" }]) {
    assert.throws(() => parseCodingTool({ name: "checkout_repository", arguments: { fetchOperationId, ...extra } }));
  }
  assert.throws(() => parseCodingTool({ name: "checkout_repository", arguments: { fetchOperationId: "not-a-fetch" } }));
});

test("freeze accepts only bounded exact new paths while tracked source remains private authority", () => {
  const paths = ["nested/e\u0301-🪶.txt", "🪶".repeat(1024)];
  assert.deepEqual(parseCodingTool({ name: "freeze_candidate", arguments: { newPaths: paths } }),{ kind: "freeze_candidate", newPaths: paths });
  assert.deepEqual(parseCodingTool({ name: "freeze_candidate", arguments: { newPaths: [] } }),{ kind: "freeze_candidate", newPaths: [] });
  for (const invalid of [["."], ["../escape"], ["/escape"], ["a\\b"], ["a//b"], ["nested/.GiT/config"], ["x", "x"], ["\0"],
    ["x/".repeat(64)+"leaf"], ["🪶".repeat(1025)], Array.from({ length: 32769 },(_, index) => `file${index}`)]) {
    assert.throws(() => parseCodingTool({ name: "freeze_candidate", arguments: { newPaths: invalid } }));
  }
  for (const extra of [{ tracked: ["injected.txt"] },{ root: "/tmp/source" },{ candidateId: "arbitrary" }]) {
    assert.throws(() => parseCodingTool({ name: "freeze_candidate", arguments: { newPaths: [], ...extra } }));
  }
});

test("commit selects only a frozen candidate, named reports and exact message", () => {
  const candidateId = "ffffffff-ffff-ffff-ffff-ffffffffffff", report = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const message = "  Exact e\u0301 🪶 message\n";
  assert.deepEqual(parseCodingTool({ name: "commit_candidate", arguments: { candidateId, reportIds: [report.toUpperCase()], message } }),
    { kind: "commit_candidate", candidateId, reportIds: [report], message });
  for (const reportIds of [[],[report,report.toUpperCase()],Array.from({ length: 33 },() => report),["not-a-report"]])
    assert.throws(() => parseCodingTool({ name: "commit_candidate", arguments: { candidateId, reportIds, message } }));
  for (const extra of [{ parent: "a".repeat(40) },{ author: "Injected" },{ timestamp: 1 },{ repository: "other/repository" },{ report: { status: "passed" } }])
    assert.throws(() => parseCodingTool({ name: "commit_candidate", arguments: { candidateId, reportIds: [report], message, ...extra } }));
  for (const invalid of ["", "Nul\0message", "🪶".repeat(16385)])
    assert.throws(() => parseCodingTool({ name: "commit_candidate", arguments: { candidateId, reportIds: [report], message: invalid } }));
});


test("push selects only a saved commit without caller-supplied publication authority",()=>{
  const commitId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  assert.deepEqual(parseCodingTool({name:"push_commit",arguments:{commitId:commitId.toUpperCase()}}),{kind:"push_commit",commitId});
  for (const invalid of ["", "not-a-commit", "../commit"]) assert.throws(()=>parseCodingTool({name:"push_commit",arguments:{commitId:invalid}}));
  for (const extra of [{branch:"main"},{force:true},{repository:"other/repository"},{token:"sentinel"},{expectedOld:null},{approval:true}])
    assert.throws(()=>parseCodingTool({name:"push_commit",arguments:{commitId,...extra}}));
});

test("publication tools accept only a saved observation and bounded literal text", () => {
  const observationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title = "🪶".repeat(64), body = "\u0001".repeat(60000);
  assert.deepEqual(parseCodingTool({ name: "read_publication_state", arguments: {} }),{ kind: "read_publication_state" });
  assert.deepEqual(parseCodingTool({ name: "create_draft_pr", arguments: { observationId: observationId.toUpperCase(), title, body } }),
    { kind: "create_draft_pr", observationId, title, body });
  assert.deepEqual(parseCodingTool({ name: "reply_to_pr", arguments: { observationId, body } }),{ kind: "reply_to_pr", observationId, body });
  for (const extra of [{ repository: "other/repo" },{ head: "other" },{ base: "main" },{ commitId: observationId },{ pullRequestId: observationId },
    { principalId: 1 },{ token: "forbidden" },{ ready: true },{ merge: true },{ argv: ["api"] }]) {
    assert.throws(() => parseCodingTool({ name: "read_publication_state", arguments: extra }));
    assert.throws(() => parseCodingTool({ name: "create_draft_pr", arguments: { observationId, title, body, ...extra } }));
    assert.throws(() => parseCodingTool({ name: "reply_to_pr", arguments: { observationId, body, ...extra } }));
  }
  for (const invalid of ["", "not-an-observation", "../observation"]) assert.throws(() => parseCodingTool({ name: "reply_to_pr", arguments: { observationId: invalid, body } }));
  for (const invalid of ["", title + "🪶", "title\u0000"]) assert.throws(() => parseCodingTool({ name: "create_draft_pr", arguments: { observationId, title: invalid, body } }));
  for (const invalid of [body + "x", "🪶".repeat(15001), "body\u0000"]) assert.throws(() => parseCodingTool({ name: "reply_to_pr", arguments: { observationId, body: invalid } }));
  assert.throws(() => parseCodingTool({ name: "reply_to_conversation", arguments: { observationId, body } }));
});
