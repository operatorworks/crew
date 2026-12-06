import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { brokerTarget } from "../../src/service/job-broker-contract.ts";
import { BrokerSources } from "../../src/service/job-broker-sources.ts";

const scope = () => ({ jobId: randomUUID(), generation: 1 });
const target = (input = scope()) => brokerTarget.parse({ ...input, ownerId: "owner", operationId: randomUUID(), attemptId: randomUUID(), backend: "broker",
  inputDigest: "a".repeat(64), preparedDigest: "b".repeat(64) });
const live = () => new AbortController().signal;

test("an exact fence joins the real source FD and admits a complete dependency set only after every fence releases", async t => {
  const directory = await mkdtemp(join(tmpdir(), "crew-source-fences-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "bytes"); await writeFile(path, "owned source bytes\n");
  const owner = new BrokerSources(), current = scope(), a = target(current), b = target(current), c = target(current);
  const external = owner.external({ scope: current, originals: [a, b], signal: live() }); await external.ready;
  const file = await open(path, "r"); t.after(() => file.close());
  const first = owner.fence(a), second = owner.fence(b);
  assert.throws(() => owner.external({ scope: current, originals: [a], signal: live() }), /broker_recovery_required/);
  const dispatch = owner.dispatch({ scope: current, originals: [c, a, b], signal: live() });
  let admitted = false, joined = false;
  const ready = dispatch.ready.then(() => { admitted = true; });
  const joining = first.join().then(() => { joined = true; });
  await setImmediate(); assert.equal(joined, false); assert.equal(admitted, false);
  assert.equal(owner.snapshot().entries.find(entry => entry.readId === dispatch.readId)?.originals.length, 3);
  await file.close(); external.finish(true); await joining; await second.join();
  assert.equal(file.fd, -1);
  first.release(); await setImmediate(); assert.equal(admitted, false);
  second.release(); await ready; assert.equal(admitted, true);
  const consumed = await open(path, "r");
  try { assert.equal(await consumed.readFile("utf8"), "owned source bytes\n"); } finally { await consumed.close(); dispatch.finish(true); }
  assert.deepEqual(owner.snapshot().entries, []);
});

test("a failed close remains visible and cannot release its fence while its real descriptor remains open", async t => {
  const directory = await mkdtemp(join(tmpdir(), "crew-source-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = await open(join(directory, "bytes"), "w+"); t.after(() => file.close());
  const owner = new BrokerSources(), current = scope(), original = target(current);
  const source = owner.external({ scope: current, originals: [original], signal: live() }); await source.ready;
  const fence = owner.fence(original); source.finish(false);
  await assert.rejects(fence.join(), /broker_recovery_required/);
  assert.throws(() => fence.release(), /broker_recovery_required/);
  assert.equal(owner.snapshot().entries[0].cleanupFailed, true);
  assert.equal((await file.stat()).isFile(), true);
  await file.close(); source.finish(true); await fence.join(); fence.release();
  assert.deepEqual(owner.snapshot().entries, []);
});

test("a waiting dispatch owns no source admission, cancels without holding collection, and overlapping fences are reference counted", async () => {
  const owner = new BrokerSources(), current = scope(), original = target(current), cancellation = new AbortController();
  const first = owner.fence(original), second = owner.fence(original);
  assert.throws(() => first.release(), /broker_recovery_required/);
  const dispatch = owner.dispatch({ scope: current, originals: [original], signal: cancellation.signal });
  await first.join(); await second.join(); first.release();
  assert.equal(owner.snapshot().entries[0].stage, "waiting");
  assert.equal(owner.snapshot().fences[0].count, 1);
  cancellation.abort(); await assert.rejects(dispatch.ready, /broker_recovery_required/);
  assert.deepEqual(owner.snapshot().entries, []);
  second.release(); second.release();
  assert.deepEqual(owner.snapshot().fences, []);
});

test("external streams keep their thirty-two slots, dispatch has four, and invalid dependency sets leave no partial registration", async () => {
  const owner = new BrokerSources(), current = scope(), original = target(current);
  const external = Array.from({ length: 32 }, () => owner.external({ scope: current, originals: [], signal: live() }));
  assert.throws(() => owner.external({ scope: current, originals: [], signal: live() }), /broker_busy/);
  const dispatch = Array.from({ length: 4 }, () => owner.dispatch({ scope: current, originals: [original], signal: live() }));
  assert.throws(() => owner.dispatch({ scope: current, originals: [original], signal: live() }), /broker_busy/);
  for (const ticket of [...external, ...dispatch]) { await ticket.ready; ticket.finish(true); }
  const before = owner.snapshot();
  assert.throws(() => owner.external({ scope: current, originals: Array.from({ length: 6 }, () => target(current)), signal: live() }), /broker_recovery_required/);
  assert.throws(() => owner.external({ scope: current, originals: [original, { ...original, inputDigest: "c".repeat(64) }], signal: live() }), /broker_conflict/);
  assert.deepEqual(owner.snapshot(), before);
  const fences = Array.from({ length: 4 }, () => owner.fence(target(current)));
  assert.throws(() => owner.fence(target(current)), /broker_busy/);
  for (const fence of fences) { await fence.join(); fence.release(); }
});

test("source scope records only the job and generation from a full current workspace authority", async () => {
  const owner = new BrokerSources(), current = { ...scope(), adoptionId: randomUUID() };
  const source = owner.external({ scope: current, originals: [], signal: live() }); await source.ready;
  assert.deepEqual(owner.snapshot().entries[0].scope, { jobId: current.jobId, generation: current.generation });
  source.finish(true);
});
