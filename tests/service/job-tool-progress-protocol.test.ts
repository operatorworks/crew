import assert from "node:assert/strict";
import test from "node:test";
import { commandProgressFrame, dockerLogText, lastCommandProgress } from "../../src/service/job-tool-progress-protocol.ts";
import { runtimeProgress } from "../../src/service/job-runtime-state.ts";

const frame = { version: 1, kind: "command_progress", stdout: { text: "e\u0301 🪶\u0000", totalBytes: 9, truncated: false }, stderr: { text: "", totalBytes: 0, truncated: false } };
function dockerFrame(stream: number, text: string) {
  const body = Buffer.from(text), header = Buffer.alloc(8); header[0] = stream; header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

test("Docker log framing preserves fragmented UTF-8 and refuses stream confusion, invalid bytes and excessive data", () => {
  const text = "e\u0301 🪶", bytes = Buffer.from(text), head = Buffer.alloc(8), tail = Buffer.alloc(8);
  head[0] = tail[0] = 2; head.writeUInt32BE(4, 4); tail.writeUInt32BE(bytes.length - 4, 4);
  assert.equal(dockerLogText(Buffer.concat([head, bytes.subarray(0, 4), tail, bytes.subarray(4)]), 2, 100), text);
  assert.throws(() => dockerLogText(dockerFrame(1, text), 2, 100));
  assert.throws(() => dockerLogText(dockerFrame(2, text).subarray(0, -1), 2, 100));
  assert.throws(() => dockerLogText(dockerFrame(2, text), 2, 1));
  const invalid = dockerFrame(2, "x"); invalid[8] = 0xff;
  assert.throws(() => dockerLogText(invalid, 2, 100));
  const reserved = dockerFrame(2, "x"); reserved[1] = 1;
  assert.throws(() => dockerLogText(reserved, 2, 100));
});

test("only a complete bounded progress line is display data; repository output cannot supply execution evidence", () => {
  const first = JSON.stringify(frame), second = JSON.stringify({ ...frame, stdout: { ...frame.stdout, text: "Later output", totalBytes: 12 } });
  assert.deepEqual(lastCommandProgress(first + "\n" + second.slice(0, 30)), frame);
  assert.equal(lastCommandProgress(first), null);
  assert.equal(lastCommandProgress(first + "\n" + second + "\n")?.stdout.text, "Later output");
  assert.deepEqual(lastCommandProgress("rotated line fragment\n" + first + "\n"), frame);
  assert.equal(lastCommandProgress("x".repeat(1_048_577)), null);
  for (const extra of [{ exit: { noDescendants: true } }, { operationId: "pretend-operation" }, { acknowledged: true }]) {
    assert.equal(commandProgressFrame.safeParse({ ...frame, ...extra }).success, false);
  }
  assert.equal(commandProgressFrame.safeParse({ ...frame, stdout: { ...frame.stdout, text: "\u0000".repeat(32768) } }).success, false);
  assert.equal(commandProgressFrame.safeParse({ ...frame, stdout: { ...frame.stdout, text: "bad\ud800" } }).success, false);
  assert.equal(commandProgressFrame.safeParse({ ...frame, stdout: { ...frame.stdout, totalBytes: Number.MAX_SAFE_INTEGER } }).success, true);
  assert.equal(commandProgressFrame.safeParse({ ...frame, stdout: { ...frame.stdout, totalBytes: Number.MAX_SAFE_INTEGER }, stderr: { ...frame.stderr, totalBytes: 1 } }).success, false);
  const target = { jobId: "10000000-0000-4000-8000-000000000001", operationId: "20000000-0000-4000-8000-000000000001",
    attemptId: "30000000-0000-4000-8000-000000000001", generation: 1, inputDigest: "a".repeat(64) };
  assert.equal(runtimeProgress.safeParse({ ...target, kind: "available", toolKind: "command", frame }).success, true);
  assert.equal(runtimeProgress.safeParse({ ...target, kind: "available", toolKind: "write", frame }).success, false);
  assert.equal(runtimeProgress.safeParse({ ...target, kind: "available", toolKind: "command", frame, noDescendants: true }).success, false);
});
