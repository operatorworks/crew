import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { codexProcessChannel, observeCodexItemCompletions } from "../../src/service/codex.ts";
import { exitGraceMs } from "../../src/service/codex-subscription.ts";

test("a descendant that keeps the app-server pipes open does not hold the channel or drop a late frame", async () => {
  const child = spawn("sh", ["-c", "(sleep 0.2; printf frame-after-exit; sleep 20) >&1 0<&- &\nexit 0"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const channel = codexProcessChannel(child);
  const received: Buffer[] = [];
  let ended = 0;
  channel.listen({
    data: (bytes) => received.push(Buffer.from(bytes)),
    diagnostic: () => {},
    ended: () => { ended += 1; },
  });
  const started = Date.now();
  await new Promise((resolve) => child.once("exit", resolve));
  const write = channel.write(Buffer.from("late"), AbortSignal.timeout(exitGraceMs + 2_000));
  await assert.rejects(write);
  assert.equal(ended, 1);
  assert.ok(Buffer.concat(received).includes(Buffer.from("frame-after-exit")));
  assert.equal(child.stdout?.destroyed, true);
  assert.equal(child.stderr?.destroyed, true);
  assert.ok(Date.now() - started < 10_000);
  child.kill("SIGKILL");
});

test("disposing the listener during the exit grace still delivers the late frame", async () => {
  const child = spawn("sh", ["-c", "(sleep 0.2; printf frame-after-exit; sleep 20) >&1 0<&- &\nexit 0"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const channel = codexProcessChannel(child);
  const received: Buffer[] = [];
  let ended = 0;
  const detach = channel.listen({
    data: (bytes) => received.push(Buffer.from(bytes)),
    diagnostic: () => {},
    ended: () => { ended += 1; },
  });
  await new Promise((resolve) => child.once("exit", resolve));
  const write = channel.write(Buffer.from("late"), AbortSignal.timeout(exitGraceMs + 2_000));
  detach();
  await assert.rejects(write);
  assert.equal(ended, 1);
  assert.ok(Buffer.concat(received).includes(Buffer.from("frame-after-exit")));
  assert.equal(child.stdout?.destroyed, true);
  assert.equal(child.stderr?.destroyed, true);
  child.kill("SIGKILL");
});

test("item completion is noted after the adapter sees the same bytes, including a split line", () => {
  const noted: string[] = [];
  const forwarded: Buffer[] = [];
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  const channel = {
    listen(next: { data: (bytes: Uint8Array) => void; diagnostic: (bytes: Uint8Array) => void; ended: (reason: "process-exit") => void }) {
      deliver = (bytes) => next.data(bytes);
      return () => {};
    },
    write() { return Promise.resolve(); },
  };
  const wrapped = observeCodexItemCompletions(channel, (id) => noted.push(id));
  wrapped.listen({
    data: (bytes) => forwarded.push(Buffer.from(bytes)),
    diagnostic: () => {},
    ended: () => {},
  });
  const line = Buffer.from(JSON.stringify({
    method: "item/completed", params: { item: { id: "msg_wait", type: "agentMessage" } },
  }) + "\n" + JSON.stringify({ method: "turn/completed" }) + "\n");
  deliver!(line.subarray(0, 8));
  assert.deepEqual(noted, []);
  deliver!(line.subarray(8));
  assert.deepEqual(noted, ["msg_wait"]);
  assert.equal(Buffer.concat(forwarded).equals(line), true);
});

test("aborting a queued native write stops its reader before rejecting the handoff", { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, ["-e", "process.stdin.pause(); setInterval(() => {},1000)"], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  const channel = codexProcessChannel(child);
  channel.listen({ data() {}, diagnostic() {}, ended() {} });
  await assert.rejects(channel.write(Buffer.alloc(2_097_152, 32), AbortSignal.timeout(50)));
  assert.ok(child.exitCode !== null || child.signalCode !== null, "handoff rejected while old reader could still consume queued bytes");
  assert.equal(child.stdin?.destroyed, true);
});
