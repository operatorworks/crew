import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createCodingReference, codingReferenceMessage, codingReferenceBytes } from "../../src/service/pi-coding-references.ts";
import { appendCodingOwnerMessage, appendCodingReference, createCodingCheckpoint, parseCodingCheckpoint, requireCodingReferenceCapacity } from "../../src/service/pi-coding-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

function fixture() {
  const checkpoint = createCodingCheckpoint({ jobId: randomUUID(), episodeId: randomUUID(), model: { api: "fixture", provider: "fixture", id: "fixture" } });
  const identity = { jobId: checkpoint.jobId, episodeId: checkpoint.episodeId, operationId: randomUUID(), attemptId: randomUUID(),
    predecessorOperationId: randomUUID(), consentCommandId: randomUUID(), scopeDigest: "a".repeat(64), timestamp: 1 };
  return { checkpoint, identity };
}

test("runtime references remain separate from owner admissions and replay exactly", () => {
  const { checkpoint, identity } = fixture();
  for (const outcome of [{ kind: "completed", result: { text: "Separate result", isError: false }, resultArtifactId: randomUUID() },
    { kind: "retained_unknown", evidenceDigest: "b".repeat(64) }, { kind: "not_dispatched", reason: "owner_stop" }]) {
    const reference = createCodingReference({ ...identity, outcome });
    const next = appendCodingReference(checkpoint, reference);
    assert.equal(next.messages[0].role, "custom"); assert.deepEqual(next.ownerReceipts, []);
    assert.deepEqual(appendCodingReference(JSON.parse(JSON.stringify(next)), reference), next);
    assert.deepEqual(parseCodingCheckpoint(JSON.parse(JSON.stringify(next))), next);
    assert.throws(() => appendCodingReference(next, createCodingReference({ ...identity, timestamp: 2, outcome })), /delivery conflict/);
    assert.throws(() => parseCodingCheckpoint({ ...next, messages: [...next.messages, reference] }), /identity conflict/);
    assert.throws(() => appendCodingReference(checkpoint, createCodingReference({ ...identity, jobId: randomUUID(), outcome })), /identity conflict/);
    assert.throws(() => appendCodingReference(checkpoint, createCodingReference({ ...identity, episodeId: randomUUID(), outcome })), /identity conflict/);
    assert.equal(codingReferenceMessage.safeParse({ ...reference, content: "Changed projection" }).success, false);
  }
});

test("encoded reference bounds retain head/tail and the full result digest without changing its error status", () => {
  const { checkpoint, identity } = fixture();
  const result = { text: "HEAD" + "🪶\u0000".repeat(6000) + "TAIL", isError: true };
  const reference = createCodingReference({ ...identity, outcome: { kind: "completed", result, resultArtifactId: randomUUID() } });
  assert.ok(Buffer.byteLength(JSON.stringify(reference)) <= codingReferenceBytes);
  const outcome = reference.details.report.outcome; assert.equal(outcome.kind, "completed");
  if (outcome.kind !== "completed") throw new Error("Missing completed report");
  assert.equal(outcome.resultDigest, canonicalDigest(result)); assert.equal(outcome.originalBytes, Buffer.byteLength(result.text));
  assert.equal(outcome.truncated, true); assert.equal(outcome.isError, true);
  assert.ok(outcome.preview.startsWith("HEAD")); assert.ok(outcome.preview.endsWith("TAIL")); assert.ok(outcome.preview.isWellFormed());
  assert.deepEqual(appendCodingReference(checkpoint, reference).ownerReceipts, []);
});

test("an oversized reference cannot cross the checkpoint capacity boundary", () => {
  const f = fixture(); let checkpoint = f.checkpoint;
  for (let count = 0; count < 31; count++) checkpoint = appendCodingOwnerMessage(checkpoint, { commandId: randomUUID(), text: "x".repeat(65536), timestamp: count });
  checkpoint = appendCodingOwnerMessage(checkpoint, { commandId: randomUUID(), text: "x".repeat(50000), timestamp: 31 });
  const reference = createCodingReference({ ...f.identity, outcome: { kind: "completed", result: { text: "y".repeat(32768), isError: false }, resultArtifactId: randomUUID() } });
  const original = JSON.stringify(checkpoint);
  assert.throws(()=>requireCodingReferenceCapacity(checkpoint),/requires rollover before a linked operation/);
  assert.throws(() => appendCodingReference(checkpoint, reference), /requires rollover/);
  assert.equal(JSON.stringify(checkpoint), original);
});

test("reference admission reserves both encoded bytes and one message slot before an effect",()=>{
  const f=fixture();assert.deepEqual(requireCodingReferenceCapacity(f.checkpoint),f.checkpoint);
  const nearCount=parseCodingCheckpoint({...f.checkpoint,messages:Array.from({length:255},(_,timestamp)=>({role:"user",content:"Prior history",timestamp}))});
  const ready=requireCodingReferenceCapacity(nearCount);
  const reference=createCodingReference({...f.identity,outcome:{kind:"completed",result:{text:"\u0000".repeat(32768),isError:false},resultArtifactId:randomUUID()}});
  const full=appendCodingReference(ready,reference);assert.equal(full.messages.length,256);
  assert.throws(()=>requireCodingReferenceCapacity(full),/requires rollover before a linked operation/);
});
