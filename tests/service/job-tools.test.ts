import assert from "node:assert/strict";
import test from "node:test";
import { codingToolDefinitions, parseCodingTool } from "../../src/service/job-tools.ts";

test("coding tool proposals preserve exact file and shell text with explicit guarded edits", () => {
  const body = "\ufeff  e\u0301\n\tKeep this exactly.\n";
  assert.deepEqual(parseCodingTool({ name: "write_file", arguments: { path: "src/file.txt", text: body, expectedDigest: null } }), { kind: "write", path: "src/file.txt", text: body, expectedDigest: null });
  const command = "  printf '%s\\n' 'e\u0301'\n";
  assert.equal(parseCodingTool({ name: "run_command", arguments: { command, purpose: "test" } }).kind, "command");
  assert.deepEqual(parseCodingTool({ name: "run_command", arguments: { command, purpose: "test" } }), { kind: "command", command, purpose: "test", cwd: ".", timeoutMs: 600000 });
  assert.throws(() => parseCodingTool({ name: "write_file", arguments: { path: "src/file.txt", text: body } }));
});

test("untrusted proposals cannot supply host paths, runtime flags, credentials or publication operations", () => {
  for (const path of ["/etc/passwd", "../escape", "a/../../escape", "a\\escape", "a\0b", "a//b"]) {
    assert.throws(() => parseCodingTool({ name: "read_file", arguments: { path } }), path);
  }
  for (const extra of [{ env: { SECRET: "sentinel" } }, { dockerArgs: ["--privileged"] }, { network: "host" }, { timeoutMs: 600001 }, { kind: "publish" }]) {
    assert.throws(() => parseCodingTool({ name: "run_command", arguments: { command: "true", purpose: "test", ...extra } }));
  }
  for (const name of ["exec_host", "merge", "push", "checkout", "read_credentials"]) assert.throws(() => parseCodingTool({ name, arguments: {} }));
  assert.throws(() => parseCodingTool({ name: "write_file", arguments: { path: "large", text: "💥".repeat(65537), expectedDigest: null } }));
  assert.equal(codingToolDefinitions.length, 6);
  assert.ok(codingToolDefinitions.every(tool => tool.parameters.additionalProperties === false));
});
