import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { contentText, fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { brokerWorkerFacts } from "../../../src/service/job-broker-facts.ts";
import { gitObjectId, encodeGitCommit } from "../../../src/service/job-git-objects.ts";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import { pushReadPermissionTarget } from "../../../src/service/job-publication-readback-contract.ts";
import { codingJson } from "../../../src/service/coding-json.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "../../../src/service/job-effect-contract.ts";
import { operationEffectTarget, operationEffectAcknowledgment, operationEffectRetirement } from "../../../src/service/job-operation-effects.ts";
import { JobStore } from "../../../src/service/job-store.ts";
import { JobOperations } from "../../../src/service/job-operations.ts";
import { JobExecutions } from "../../../src/service/job-executions.ts";
import { candidateReceipt } from "../../../src/service/job-candidate-contract.ts";
import { qualificationStatus } from "../../../src/service/job-qualification-report.ts";
import { qualificationOutputText } from "../../../src/service/job-qualification-result-contract.ts";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import type { DeviceAuth } from "../../../src/service/device-auth.ts";
import type { MemberStore } from "../../../src/service/store.ts";
import type { JobEffects } from "../../../src/service/job-effects.ts";
import type { JobReconciler } from "../../../src/service/job-reconciliation.ts";
import { until } from "../delegation-control-fixture.mts";

export const checkoutPrompt = "fixture: remove only the known quota, relay and linked fixture files; fetch and check out fixture/repository main, then verify the installed history and bytes, qualify and commit the frozen candidate, push its exact commit to the job branch, freeze its committed tracked source, read publication state, create a draft PR and reply with the exact owned fixture text";
import { checkoutModelCalls, checkoutSqlPhysicalReceipts, checkoutMetadataRecoverySteps, checkoutMetadataRecoveryWaitMs } from "./checkout-journey-counts.mts";
import { publicationTitle, publicationDraftBody, publicationReplyBody } from "./publication-content.mts";
import { githubPublicationBody } from "../../../src/service/job-github-contract.ts";
const cleanupCommand = "rm -f -- identity relay-effects linked-effects linked-first-start";
const readbackCommand = "set -eu; git rev-parse HEAD; git status --porcelain=v1; git remote; git fsck --strict; cat README.md";
const qualificationCommand = `node --input-type=module -e 'import assert from "node:assert/strict";import fs from "node:fs";
assert.equal(process.cwd(),"/outputs/source");assert.equal(process.getuid(),65534);
assert.equal(fs.readFileSync("README.md","utf8"),"Owned SQL fetch é 🪶\\n");
assert.equal(fs.existsSync(".git"),false);assert.ok(!fs.existsSync("/workspace")||fs.readdirSync("/workspace").length===0);
assert.throws(()=>fs.writeFileSync("README.md","forbidden"),e=>e.code==="EROFS"||e.code==="EACCES");
assert.equal(fs.existsSync("/outputs/result.txt"),false);fs.writeFileSync("/outputs/result.txt","owned fresh output");
assert.equal(fs.readFileSync("/outputs/result.txt","utf8"),"owned fresh output");
console.log(JSON.stringify({readonlySourceWriteRefused:true,freshOutputsWritable:true,mutableWorkspaceAbsent:true,gitMetadataAbsent:true}));process.stderr.write(String.fromCharCode(0));'`;

/** Controlled proposals pass through the actual offline Native SDK. All
 * effects, source selection, physical starts and result delivery remain real. */
export function checkoutProposal(context: Context, expected: z.infer<typeof gitObjectId>) {
  const results = context.messages.filter(message => message.role === "toolResult").filter(message => message.toolCallId.startsWith("checkout-owned-"));
  for (const result of results) assert.equal(result.isError, false, contentText(result.content));
  if (!results.length) return fauxAssistantMessage([fauxToolCall("run_command", { command: cleanupCommand, purpose: "test" }, { id: "checkout-owned-cleanup" })], { stopReason: "toolUse" });
  assert.equal(results[0].toolCallId, "checkout-owned-cleanup");
  z.object({ exitCode: z.literal(0), stdout: z.object({ text: z.literal("") }), stderr: z.object({ text: z.literal("") }) })
    .parse(JSON.parse(contentText(results[0].content)));
  if (results.length === 1) return fauxAssistantMessage([fauxToolCall("fetch_repository", {
    repository: { host: "github.com", owner: "fixture", name: "repository" }, branch: "main", transport: "ssh",
  }, { id: "checkout-owned-fetch" })], { stopReason: "toolUse" });
  assert.equal(results[1].toolCallId, "checkout-owned-fetch");
  const fetched = brokerWorkerFacts.parse(JSON.parse(contentText(results[1].content)));
  assert.equal(fetched.kind, "fetch"); if (fetched.kind !== "fetch") throw new Error("Expected actual fetch result");
  assert.deepEqual(fetched.commit, expected);
  if (results.length === 2) return fauxAssistantMessage([fauxToolCall("checkout_repository", {
    fetchOperationId: fetched.bundle.bundleId,
  }, { id: "checkout-owned-install" })], { stopReason: "toolUse" });
  assert.equal(results[2].toolCallId, "checkout-owned-install");
  assert.deepEqual(JSON.parse(contentText(results[2].content)), { kind: "checkout_repository", outcome: "installed" });
  if (results.length === 3) return fauxAssistantMessage([fauxToolCall("run_command", {
    command: readbackCommand, purpose: "test",
  }, { id: "checkout-owned-readback" })], { stopReason: "toolUse" });
  assert.equal(results[3].toolCallId, "checkout-owned-readback");
  const readback = z.object({ exitCode: z.literal(0), stdout: z.object({ text: z.string() }), stderr: z.object({ text: z.literal("") }) })
    .parse(JSON.parse(contentText(results[3].content)));
  assert.equal(readback.stdout.text, expected.hex + "\nOwned SQL fetch é 🪶\n");
  if (results.length === 4) return fauxAssistantMessage([fauxToolCall("freeze_candidate", { newPaths: [] }, { id: "checkout-owned-freeze" })], { stopReason: "toolUse" });
  assert.ok(results.length>=5); assert.equal(results[4].toolCallId,"checkout-owned-freeze");
  const frozen = z.strictObject({ kind: z.literal("frozen_candidate"), receipt: candidateReceipt }).parse(JSON.parse(contentText(results[4].content)));
  assert.ok(fetched.sourceTree); assert.equal(frozen.receipt.treeDigest,fetched.sourceTree.treeDigest);
  assert.deepEqual(frozen.receipt.gitTree,fetched.sourceTree.gitTree); assert.equal(frozen.receipt.entries,fetched.sourceTree.entries);
  if(results.length===5)return fauxAssistantMessage([fauxToolCall("qualify_candidate",{candidateId:frozen.receipt.candidateId,
    check:{kind:"run",name:"Actual immutable source check",command:qualificationCommand,timeoutMs:10000}},{id:"checkout-owned-qualification"})],{stopReason:"toolUse"});
  assert.equal(results[5].toolCallId,"checkout-owned-qualification");
  const qualified=z.object({reportId:z.uuid(),kind:z.literal("qualification_report"),candidateId:z.literal(frozen.receipt.candidateId),treeDigest:z.literal(frozen.receipt.treeDigest),status:z.literal("passed")})
    .parse(JSON.parse(contentText(results[5].content)));assert.equal(qualified.status,"passed");
  if(results.length===6)return fauxAssistantMessage([fauxToolCall("qualify_candidate",{candidateId:frozen.receipt.candidateId,
    check:{kind:"not_run",name:"Unavailable Apple toolchain",reason:"This Linux fixture has no Xcode toolchain."}},{id:"checkout-owned-not-run"})],{stopReason:"toolUse"});
  assert.ok(results.length>=7);assert.equal(results[6].toolCallId,"checkout-owned-not-run");
  const unsupported=z.object({reportId:z.uuid(),kind:z.literal("qualification_report"),candidateId:z.literal(frozen.receipt.candidateId),treeDigest:z.literal(frozen.receipt.treeDigest),status:z.literal("not_run"),
    reason:z.literal("This Linux fixture has no Xcode toolchain.")}).parse(JSON.parse(contentText(results[6].content)));
  if(results.length===7)return fauxAssistantMessage([fauxToolCall("commit_candidate",{candidateId:frozen.receipt.candidateId,
    reportIds:[qualified.reportId,unsupported.reportId],message:"Owned qualified candidate é 🪶\n"},{id:"checkout-owned-commit"})],{stopReason:"toolUse"});
  assert.equal(results[7].toolCallId,"checkout-owned-commit");
  const committed=brokerWorkerFacts.parse(JSON.parse(contentText(results[7].content)));assert.ok(committed.kind==="commit" && committed.commitId && committed.sourceTree);
  assert.deepEqual(committed.parent,expected);assert.deepEqual(committed.tree,frozen.receipt.gitTree);assert.equal(committed.sourceTree.treeDigest,frozen.receipt.treeDigest);
  if(results.length===8)return fauxAssistantMessage([fauxToolCall("push_commit",{commitId:committed.commitId},{id:"checkout-owned-push"})],{stopReason:"toolUse"});
  assert.equal(results[8].toolCallId,"checkout-owned-push");
  const pushed=brokerWorkerFacts.parse(JSON.parse(contentText(results[8].content)));assert.ok(pushed.kind === "push");
  assert.deepEqual(pushed.target,committed.commit);assert.equal(pushed.ref,`refs/heads/codex/crew-${frozen.receipt.jobId}`);
  if(results.length===9)return fauxAssistantMessage([fauxToolCall("freeze_candidate",{newPaths:[]},{id:"checkout-owned-refreeze"})],{stopReason:"toolUse"});
  assert.ok(results.length>=10);assert.equal(results[9].toolCallId,"checkout-owned-refreeze");
  const next=z.strictObject({kind:z.literal("frozen_candidate"),receipt:candidateReceipt}).parse(JSON.parse(contentText(results[9].content)));
  assert.notEqual(next.receipt.candidateId,frozen.receipt.candidateId);assert.equal(next.receipt.treeDigest,frozen.receipt.treeDigest);
  assert.deepEqual(next.receipt.gitTree,committed.tree);
  if(results.length===10)return fauxAssistantMessage([fauxToolCall("read_publication_state",{},{id:"checkout-owned-publication-read"})],{stopReason:"toolUse"});
  assert.equal(results[10].toolCallId,"checkout-owned-publication-read");
  const publication=brokerWorkerFacts.parse(JSON.parse(contentText(results[10].content)));assert.equal(publication.kind,"read_publication");
  if(publication.kind!=="read_publication")assert.fail();
  assert.equal(publication.publication.kind,"published");assert.equal(publication.publication.commitId,committed.commitId);
  assert.deepEqual(publication.publication.checks,{passed:1,failed:0,notRun:1,cancelled:0});assert.equal(publication.observation.pull.kind,"absent");
  assert.deepEqual(publication.observation.head.commit,committed.commit);
  if(results.length===11)return fauxAssistantMessage([fauxToolCall("create_draft_pr",{observationId:publication.observationId,
    title:publicationTitle,body:publicationDraftBody},{id:"checkout-owned-draft"})],{stopReason:"toolUse"});
  assert.equal(results[11].toolCallId,"checkout-owned-draft");
  const draft=brokerWorkerFacts.parse(JSON.parse(contentText(results[11].content)));assert.equal(draft.kind,"publication_draft");
  if(draft.kind!=="publication_draft")assert.fail();assert.equal(draft.pull.draft,true);
  if(results.length===12)return fauxAssistantMessage([fauxToolCall("read_publication_state",{},{id:"checkout-owned-registered-read"})],{stopReason:"toolUse"});
  assert.equal(results[12].toolCallId,"checkout-owned-registered-read");
  const registered=brokerWorkerFacts.parse(JSON.parse(contentText(results[12].content)));assert.equal(registered.kind,"read_publication");
  if(registered.kind!=="read_publication")assert.fail();assert.equal(registered.observation.pull.kind,"registered");
  if(registered.observation.pull.kind!=="registered")assert.fail();assert.equal(registered.observation.pull.value.id,draft.pull.id);
  assert.equal(registered.observation.pull.value.draft,false,"An externally ready PR can receive a conversation reply");
  if(results.length===13)return fauxAssistantMessage([fauxToolCall("reply_to_pr",{observationId:registered.observationId,
    body:publicationReplyBody},{id:"checkout-owned-reply"})],{stopReason:"toolUse"});
  assert.equal(results.length,14);assert.equal(results[13].toolCallId,"checkout-owned-reply");
  assert.equal(brokerWorkerFacts.parse(JSON.parse(contentText(results[13].content))).kind,"publication_reply");
  return fauxAssistantMessage("Published the exact qualified commit, created its draft PR and replied with the exact text. The unavailable Apple check remains Not run.");
}

export async function checkoutJourney(input: { store: MemberStore; auth: DeviceAuth; bearer: string; ownerId: string; sourceJobId: string;
  effects: JobEffects; reconciler: JobReconciler; requests: () => number; expected: z.infer<typeof gitObjectId> }) {
  const jobs = new JobStore(), operations = new JobOperations(), executions = new JobExecutions();
  const key = { ownerId: input.ownerId, jobId: input.sourceJobId }, before = input.requests();
  const previous = await input.store.transaction(db => executions.get(db, key)); assert.equal(previous?.state.kind, "released");
  if (!previous) throw new Error("Missing existing fixture execution");
  const coverage = await input.effects.inventory({ jobId: key.jobId, generation: previous.generation });
  assert.deepEqual(coverage.runtime.registry.attempts.filter(attempt => attempt.jobId === key.jobId && !["retired", "cancelled"].includes(attempt.phase.kind))
    .map(attempt => ({ tool: attempt.toolKind, phase: attempt.phase.kind })), [], "Checkout fixture must run before intentionally retained unknown effects");
  const firstGeneration = previous.generation + 1;
  await input.auth.within(`Bearer ${input.bearer}`, (db, actor) => jobs.admit(db, actor, key.jobId, {
    commandId: randomUUID(), action: { kind: "message", text: checkoutPrompt },
  }));
  await input.reconciler.flush();
  const recovery = await until(async () => {
    const { rows: [row] } = await input.store.transaction(db => db.query(`SELECT card.body FROM birbcrew_ts.job_cards card
      JOIN birbcrew_ts.job_operations operation ON operation.owner_id=card.owner_id AND operation.job_id=card.job_id
        AND operation.operation_id::text=card.body->>'operationId'
      WHERE card.owner_id=$1 AND card.job_id=$2 AND card.closed_at IS NULL AND card.body->>'kind'='recovery'
        AND operation.native_call_id='checkout-owned-freeze'`,[key.ownerId,key.jobId]));
    if (!row) return undefined;
    const card = recoveryCardSchema.parse(row.body);
    return card.terminationProven && card.dispositions.includes("adopt_verified_result") ? card : undefined;
  },"Actual Root freeze retained across service death and verified recovery",120000);
  const resolveCommand = randomUUID();
  await input.auth.within(`Bearer ${input.bearer}`, (db, actor) => jobs.admit(db,actor,key.jobId,{ commandId: resolveCommand,
    action: { kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
      cardId: recovery.cardId, version: recovery.version, operationId: recovery.operationId, evidenceDigest: recovery.evidenceDigest, jobRevision: recovery.jobRevision } }));
  await input.reconciler.flush();
  const pushRecovery = await until(async () => {
    const { rows: [row] } = await input.store.transaction(db => db.query(`SELECT card.body FROM birbcrew_ts.job_cards card
      JOIN birbcrew_ts.job_operations operation ON operation.owner_id=card.owner_id AND operation.job_id=card.job_id
        AND operation.operation_id::text=card.body->>'operationId'
      WHERE card.owner_id=$1 AND card.job_id=$2 AND card.closed_at IS NULL AND card.body->>'kind'='recovery'
        AND operation.native_call_id='checkout-owned-push'`, [key.ownerId,key.jobId]));
    if (!row) return undefined;
    const card = recoveryCardSchema.parse(row.body);
    return card.terminationProven && card.dispositions.includes("adopt_verified_result") ? card : undefined;
  }, "Actual post-mutation push death and independently verified read-only recovery", 120000);
  const recoveredPush = await input.store.transaction(async db => {
    const operation = await operations.get(db, { ownerId: key.ownerId, operationId: pushRecovery.operationId });
    const journal = await operations.pushReadback(db, { ...key, operationId: operation.operationId });
    const execution = await executions.get(db, key);
    assert.ok(operation.state.kind === "uncertain" || operation.state.kind === "dispatched");
    assert.equal(operation.generation, firstGeneration + 8); assert.equal(execution?.generation, operation.generation);
    assert.equal(execution?.state.kind, "released"); assert.equal(input.requests(), before + 9);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [key.jobId])).rows[0].n, 0);
    assert.ok(journal?.verified); assert.equal(journal.probes.length, 1);
    assert.equal(journal.probes[0]?.kind, "settled");
    return { operationId: operation.operationId, journal };
  });
  await input.auth.within(`Bearer ${input.bearer}`, (db, actor) => jobs.admit(db, actor, key.jobId, { commandId: randomUUID(),
    action: { kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
      cardId: pushRecovery.cardId, version: pushRecovery.version, operationId: pushRecovery.operationId,
      evidenceDigest: pushRecovery.evidenceDigest, jobRevision: pushRecovery.jobRevision } }));
  await input.reconciler.flush();
  for (const { nativeCallId, calls } of checkoutMetadataRecoverySteps) {
    const card = await until(async () => {
      const { rows: [row] } = await input.store.transaction(db => db.query(`SELECT card.body FROM birbcrew_ts.job_cards card
        JOIN birbcrew_ts.job_operations operation ON operation.owner_id=card.owner_id AND operation.job_id=card.job_id
          AND operation.operation_id::text=card.body->>'operationId'
        WHERE card.owner_id=$1 AND card.job_id=$2 AND card.closed_at IS NULL AND card.body->>'kind'='recovery'
          AND operation.native_call_id=$3`, [key.ownerId, key.jobId, nativeCallId]));
      if (!row) return undefined; const card = recoveryCardSchema.parse(row.body);
      return card.terminationProven && card.dispositions.includes("adopt_verified_result") ? card : undefined;
    }, "Actual post-mutation metadata death and independent read-only recovery: " + nativeCallId, checkoutMetadataRecoveryWaitMs);
    await input.store.transaction(async db => {
      const operation = await operations.get(db, { ownerId: key.ownerId, operationId: card.operationId });
      const journal = await operations.pushReadback(db, { ...key, operationId: operation.operationId });
      const execution = await executions.get(db, key);
      assert.equal(operation.state.kind, "uncertain"); assert.equal(operation.generation, firstGeneration + calls - 1);
      assert.equal(execution?.state.kind, "released"); assert.equal(input.requests(), before + calls);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id=$1", [key.jobId])).rows[0].n, 0);
      assert.ok(journal?.verified); assert.equal(journal.version, 2); assert.equal(journal.probes.length, 1);
      assert.equal(journal.probes[0]?.kind, "settled");
    });
    await input.auth.within(`Bearer ${input.bearer}`, (db, actor) => jobs.admit(db, actor, key.jobId, { commandId: randomUUID(),
      action: { kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
        cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } }));
    await input.reconciler.flush();
  }
  await until(async () => {
    const execution = await input.store.transaction(db => executions.get(db, key));
    const job = await input.store.transaction(db => jobs.get(db, key.ownerId, key.jobId));
    return execution?.generation === previous.generation + checkoutModelCalls + 1 && execution.state.kind === "released" &&
      input.requests() === before + checkoutModelCalls + 1 && job.work === "watching_pr" || undefined;
  }, "Actual Native checkout, recovered freeze, qualification, honest Not run, final reply and prepared watch context", 120_000);
  const summary = await input.store.transaction(db => db.query(`SELECT state->>'kind' AS phase FROM birbcrew_ts.job_model_segments
    WHERE owner_id=$1 AND job_id=$2 AND purpose->>'kind'='episode_summary'`, [key.ownerId,key.jobId]));
  assert.deepEqual(summary.rows, [{ phase: "summary_completed" }]);
  const saved = await input.store.transaction(async db => {
    const { rows } = await db.query(`SELECT operation_id,physical_start_nonce,effect_result_receipt,
      birbcrew_ts.job_physical_start_receipt(operation) AS physical_receipt
      FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND job_id=$2
      AND native_call_id IN ('checkout-owned-cleanup','checkout-owned-fetch','checkout-owned-install','checkout-owned-readback','checkout-owned-freeze','checkout-owned-qualification','checkout-owned-not-run','checkout-owned-commit','checkout-owned-push','checkout-owned-refreeze',
        'checkout-owned-publication-read','checkout-owned-draft','checkout-owned-registered-read','checkout-owned-reply')
      ORDER BY generation`, [key.ownerId, key.jobId]);
    assert.equal(rows.length, 14);
    const [cleanupRow, fetchRow, checkoutRow, readRow, freezeRow, qualifiedRow, notRunRow, commitRow, pushRow, refreezeRow,...metadataRows] = rows; assert.equal(cleanupRow.physical_start_nonce, null);
    const fetch = await operations.get(db, { ownerId: key.ownerId, operationId: z.uuid().parse(fetchRow.operation_id) });
    const checkout = await operations.get(db, { ownerId: key.ownerId, operationId: z.uuid().parse(checkoutRow.operation_id) });
    const read = await operations.get(db, { ownerId: key.ownerId, operationId: z.uuid().parse(readRow.operation_id) });
    const freeze = await operations.get(db,{ ownerId: key.ownerId, operationId: z.uuid().parse(freezeRow.operation_id) });
    const qualified = await operations.get(db,{ ownerId: key.ownerId, operationId: z.uuid().parse(qualifiedRow.operation_id) });
    const notRun = await operations.get(db,{ ownerId: key.ownerId, operationId: z.uuid().parse(notRunRow.operation_id) });
    const committed = await operations.get(db,{ ownerId: key.ownerId, operationId: z.uuid().parse(commitRow.operation_id) });
    const pushed = await operations.get(db,{ ownerId: key.ownerId, operationId: z.uuid().parse(pushRow.operation_id) });
    const refrozen = await operations.get(db,{ ownerId: key.ownerId, operationId: z.uuid().parse(refreezeRow.operation_id) });
    assert.equal(committed.kind,"commit_candidate"); assert.equal(committed.generation,firstGeneration+7);
    assert.equal(refrozen.kind,"freeze_candidate"); assert.equal(refrozen.generation,firstGeneration+9);
    assert.equal(pushed.kind,"push_commit");assert.equal(pushed.generation,firstGeneration+8);
    assert.equal(fetch.kind, "fetch_repository"); assert.equal(fetch.generation, firstGeneration + 1);
    assert.equal(checkout.kind, "checkout_repository"); assert.equal(checkout.generation, firstGeneration + 2);
    assert.equal(read.kind, "command"); assert.equal(read.generation, firstGeneration + 3); assert.equal(readRow.physical_start_nonce, null);
    assert.equal(freeze.kind,"freeze_candidate"); assert.equal(freeze.generation,firstGeneration+4);
    assert.equal(qualified.kind,"qualify_candidate"); assert.equal(qualified.generation,firstGeneration+5);
    assert.equal(notRun.kind,"qualify_candidate"); assert.equal(notRun.generation,firstGeneration+6);
    for (const [operation, row] of [[fetch, fetchRow], [checkout, checkoutRow], [freeze,freezeRow], [qualified,qualifiedRow], [notRun,notRunRow], [committed,commitRow], [pushed,pushRow], [refrozen,refreezeRow]] as const) {
      assert.equal(operation.delivered, true); assert.equal(operation.state.kind, "completed");
      assert.match(row.physical_start_nonce, /^[a-f0-9]{64}$/);
      const completion = effectCompletion.parse(operation.state), retirement = effectRetirement.parse(codingJson.read(row.effect_result_receipt));
      assert.equal(completion.version, operation.kind === "push_commit" ? 3 : 2);
      assert.equal(retirementMatchesCompletion(completion, retirement), true);
      assert.equal(canonicalDigest(completion.version === 3 ? completion.evidence.original.start : completion.evidence.backend === "broker" || "kind" in completion.evidence ? completion.evidence.start : null), canonicalDigest(row.physical_receipt));
    }
    const completion = effectCompletion.parse(checkout.state);
    assert.ok(completion.evidence.backend === "runtime" && "kind" in completion.evidence && completion.evidence.kind === "checkout_repository" && completion.evidence.outcome.kind === "installed");
    assert.ok(checkout.prepared?.kind === "checkout_repository");
    assert.equal(checkout.prepared.source.read.completion.target.operationId, fetch.operationId);
    assert.deepEqual(completion.evidence.outcome.installation.plan.imported.bundle.commit, input.expected);
    assert.equal(completion.evidence.exit.noDescendants, true);
    const copied = effectCompletion.parse(freeze.state); assert.ok(copied.evidence.backend === "allocator" && "kind" in copied.evidence);
    assert.equal(copied.evidence.settlement.noActiveCopy,true);
    assert.notEqual(copied.evidence.settlement.actor.pid,copied.evidence.settlement.observedBy.pid);
    const checked=effectCompletion.parse(qualified.state), unsupported=effectCompletion.parse(notRun.state);
    assert.ok(checked.evidence.backend==="runtime" && "kind" in checked.evidence && checked.evidence.kind==="qualification_run");
    assert.equal(qualificationStatus(checked.evidence.report),"passed");assert.deepEqual(checked.evidence.report.candidate,copied.evidence.receipt);
    assert.ok(checked.evidence.report.execution.kind==="completed");
    const output=JSON.parse(qualificationOutputText(checked.evidence.report.execution.command.stdout));
    assert.equal(qualificationOutputText(checked.evidence.report.execution.command.stderr),"\u0000");
    assert.deepEqual(output,{readonlySourceWriteRefused:true,freshOutputsWritable:true,mutableWorkspaceAbsent:true,gitMetadataAbsent:true});
    assert.ok(unsupported.evidence.backend==="runtime" && "kind" in unsupported.evidence && unsupported.evidence.kind==="qualification_not_run");
    assert.equal(qualificationStatus(unsupported.evidence.report),"not_run");assert.equal("exit" in unsupported.evidence,false);
    assert.deepEqual(unsupported.evidence.report.candidate,copied.evidence.receipt);
    const commitCompletion=effectCompletion.parse(committed.state);assert.ok(commitCompletion.version===2 && commitCompletion.evidence.backend==="broker" && commitCompletion.evidence.worker?.facts.kind==="commit");
    assert.ok(committed.prepared?.backend==="broker" && committed.prepared.version===2);const prepared=committed.prepared, facts=commitCompletion.evidence.worker.facts;
    assert.equal(prepared.commitId,committed.operationId);assert.deepEqual(facts.commit,encodeGitCommit(prepared.recipe.plan).id);
    assert.deepEqual(prepared.recipe.candidate,copied.evidence.receipt);assert.deepEqual(prepared.recipe.plan.parent,input.expected);
    assert.deepEqual(prepared.qualification.reports.map(report=>report.reportId),[checked.evidence.report.reportId,unsupported.evidence.report.reportId]);
    const pushCompletion=effectCompletion.parse(pushed.state); assert.ok(pushCompletion.version === 3);
    const { original, read: pushRead } = pushCompletion.evidence;
    assert.equal(pushed.operationId, recoveredPush.operationId);
    assert.deepEqual(original, recoveredPush.journal.original);
    assert.deepEqual(pushRead.observation.target, facts.commit); assert.equal(pushRead.observation.ref, `refs/heads/codex/crew-${key.jobId}`);
    assert.deepEqual(pushRead.exit, { kind: "exit", code: 0 }); assert.equal(pushRead.death.procsEmpty, true);
    assert.notEqual(pushRead.permission.probeId, pushed.attemptId); assert.notEqual(pushRead.start.nonce, original.start.nonce);
    assert.notEqual(pushRead.handle.cgroupInode, original.handle.cgroupInode);
    assert.equal(pushRead.handle.views.mode, "read_only"); assert.equal(original.handle.views.mode, "mutation");
    assert.equal(original.exit.kind === "unobserved" || original.exit.kind === "signal" || original.exit.code !== 0, true);
    assert.ok(pushed.prepared?.backend === "broker" && pushed.prepared.version === 3);assert.equal(pushed.prepared.workflow.kind,"unchanged");
    assert.equal(pushed.prepared.source.commit.producer.operationId,committed.operationId);assert.equal(pushed.prepared.recipe.plan.expectedOld,null);
    assert.equal((await jobs.get(db,key.ownerId,key.jobId)).branch,`codex/crew-${key.jobId}`);
    assert.ok(refrozen.prepared?.kind==="freeze_candidate" && refrozen.prepared.source.version===2);
    assert.equal(refrozen.prepared.source.basis.parent.producer.operationId,committed.operationId);assert.deepEqual(refrozen.prepared.source.basis.parent.commit,facts.commit);
    assert.deepEqual(refrozen.prepared.manifest.commit,facts.commit);assert.deepEqual(refrozen.prepared.capture.newPaths,[]);
    assert.deepEqual(refrozen.prepared.capture.tracked,["README.md","payload.bin"]);
    const artifacts=(await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND body->>'kind'='test' AND body->>'treeDigest'=$3",[key.ownerId,key.jobId,copied.evidence.receipt.treeDigest])).rows;
    assert.deepEqual(artifacts.map(row=>row.body.status).sort(),["not_run","passed"]);
    const metadata=[];
    for(const [index,row] of metadataRows.entries()) {
      const operation=await operations.get(db,{ownerId:key.ownerId,operationId:z.uuid().parse(row.operation_id)});
      assert.equal(operation.kind,["read_publication_state","create_draft_pr","read_publication_state","reply_to_pr"][index]);
      assert.equal(operation.generation,firstGeneration+10+index);assert.equal(operation.delivered,true);
      assert.match(row.physical_start_nonce,/^[a-f0-9]{64}$/);
      const completed=effectCompletion.parse(operation.state),retired=effectRetirement.parse(codingJson.read(row.effect_result_receipt));
      assert.equal(retirementMatchesCompletion(completed,retired),true);
      assert.equal(completed.result.isError,false);assert.ok(operation.prepared?.backend==="broker" && operation.prepared.version===4);
      let observed: z.infer<typeof brokerWorkerFacts>;
      if (index % 2 === 0) {
        assert.ok(completed.version === 2 && completed.evidence.backend === "broker");
        assert.deepEqual(completed.evidence.start,row.physical_receipt); assert.equal(completed.evidence.death.procsEmpty,true);
        assert.equal(completed.evidence.handle.views.mode,"read_only"); assert.ok(completed.evidence.worker);
        observed = completed.evidence.worker.facts;
      } else {
        assert.ok(completed.version === 4); assert.deepEqual(completed.evidence.original.start,row.physical_receipt);
        assert.equal(completed.evidence.original.handle.views.mode,"mutation"); assert.equal(completed.evidence.original.death.procsEmpty,true);
        assert.equal(completed.evidence.read.handle.views.mode,"read_only"); assert.deepEqual(completed.evidence.read.exit,{kind:"exit",code:0});
        assert.equal(completed.evidence.read.start.nonce === completed.evidence.original.start.nonce,false);
        assert.ok(completed.evidence.read.observation.kind === "verified"); observed = completed.evidence.read.observation.facts;
      }
      if(operation.prepared.kind!=="read_publication_state") {
        const expectedBody=githubPublicationBody(operation.prepared.recipe.plan),fingerprint={utf8Bytes:Buffer.byteLength(expectedBody),sha256:createHash("sha256").update(expectedBody).digest("hex")};
        if(observed.kind==="publication_draft")assert.deepEqual(observed.pull.body,fingerprint);
        else {assert.equal(observed.kind,"publication_reply");if(observed.kind!=="publication_reply")assert.fail();assert.deepEqual(observed.comment.body,fingerprint);}
      }
      metadata.push(operation);
    }
    assert.equal((await jobs.get(db,key.ownerId,key.jobId)).pullRequest,"https://github.com/fixture/repository/pull/1");
    return { checkout, completion, containerId: completion.evidence.exit.containerId, candidate: copied.evidence.receipt, qualified, notRun, committed, pushed, refrozen, metadata, publishedTarget:facts.commit };
  });
  const retained = await input.effects.status(operationEffectTarget(saved.checkout));
  assert.equal(retained.backend, "runtime"); assert.equal(retained.attempt.phase.kind, "retired");
  const acknowledged = await input.effects.acknowledge(operationEffectAcknowledgment(saved.checkout));
  const repeatedRetirement = operationEffectRetirement(saved.checkout, acknowledged);
  assert.equal(retirementMatchesCompletion(saved.completion, repeatedRetirement), true);
  const pushed = effectCompletion.parse(saved.pushed.state); assert.equal(pushed.version, 3); if (pushed.version !== 3) assert.fail();
  const pushStatus = await input.effects.status(operationEffectTarget(saved.pushed)); assert.equal(pushStatus.backend, "broker"); if (pushStatus.backend !== "broker") assert.fail();
  const removedRead = pushStatus.attempt.reads?.find(probe => probe.permission.probeId === pushed.evidence.read.permission.probeId);
  assert.equal(removedRead?.physical?.kind, "removed", "The post-COMMIT hook must finish actual reader cleanup before releasing the result");
  assert.equal(removedRead?.phase.kind, "completed"); if (removedRead?.phase.kind !== "completed") assert.fail();
  assert.deepEqual(removedRead.phase.receipt, pushed.evidence.read, "Physical removal retains the entire immutable read receipt");
  assert.equal((await input.effects.readRetire(pushReadPermissionTarget(pushed.evidence.read.permission))).kind, "removed", "Repeated retirement rechecks physical absence");
  for(const operation of [saved.qualified,saved.notRun,saved.committed,saved.pushed,saved.refrozen,...saved.metadata]) {
    const completion = effectCompletion.parse(operation.state);
    if (completion.version === 4) {
      const status = await input.effects.status(operationEffectTarget(operation)); assert.ok(status.backend === "broker");
      const reader = status.attempt.reads?.find(probe => probe.permission.probeId === completion.evidence.read.permission.probeId);
      assert.ok(reader?.physical?.kind === "removed" && reader.phase.kind === "completed");
      assert.deepEqual(reader.phase.receipt, completion.evidence.read);
      assert.equal((await input.effects.readRetire(pushReadPermissionTarget(completion.evidence.read.permission))).kind,"removed");
    }
    const acknowledged=await input.effects.acknowledge(operationEffectAcknowledgment(operation));
    const retirement = operationEffectRetirement(operation, acknowledged);
    assert.equal(retirementMatchesCompletion(effectCompletion.parse(operation.state),retirement),true);
    if (retirement.version !== 2) {
      await input.store.transaction(db => operations.acknowledgeEffectResult(db, { ownerId: key.ownerId, observation: retirement }));
      assert.deepEqual(await input.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: operation.operationId })), operation);
    }
  }
  // The physical ACK is idempotent across adoption. SQL writes still require
  // the current generation; an old completed attempt cannot regain authority.
  await assert.rejects(input.store.transaction(db => operations.acknowledgeEffectResult(db, { ownerId: key.ownerId,
    observation: repeatedRetirement })), error => error instanceof Error && "code" in error && error.code === "stale_generation");
  assert.deepEqual(await input.store.transaction(db => operations.get(db, { ownerId: key.ownerId, operationId: saved.checkout.operationId })), saved.checkout);
  const unsettled = await input.store.transaction(db => db.query(`SELECT operation_id,kind,state->>'kind' AS phase,
    delivered_at IS NOT NULL AS delivered,birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt) AS acknowledged
    FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND (
      state->>'kind' IN ('reserved','dispatched','uncertain','authorized') OR
      (state->>'kind'='completed' AND (delivered_at IS NULL OR NOT birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt))) OR
      (state->>'kind' IN ('cancelled','cancelled_unstarted') AND delivered_at IS NULL)) ORDER BY operation_id LIMIT 16`,[key.ownerId,key.jobId]));
  assert.deepEqual(unsettled.rows,[],"A completed checkout/freeze journey must leave every operation delivered and acknowledged before another model turn");
  return { kind: "passed", realRootFetch: true, realRuntimeCheckout: true, independentGitReadback: true,
    actualSqlPhysicalReceipts: checkoutSqlPhysicalReceipts, nativeModelCalls: checkoutModelCalls, watchSummaryModelCalls: 1,
    preparedWatchContext: true, fullInstalledResultDeliveredAndAcknowledged: true,
    actualReadonlyQualificationContainer:true,sourceWriteRefused:true,freshOutputsWritable:true,treeBoundReportDelivered:true,notRunWithoutContainer:true,
    actualBrokerCommit:true,actualBrokerPush:true,postMutationDeathRecoveredBySeparateReadonlyNativeWorker:true,verifiedPushAdoptedByOwner:true,fullPushAckRepeatedAfterNewGeneration:true,winningReaderPhysicallyRemovedAfterCommittedAcknowledgment:true,immutableReadReceiptRetainedAfterRemoval:true,repeatedRetirementVerifiedAbsence:true,publishedBranch:`codex/crew-${key.jobId}`,publishedTarget:saved.publishedTarget,committedSourceRetained:true,refreezeUsesCommittedTrackedSource:true,
    actualBrokerPublicationReads:true,actualBrokerDraftCreation:true,actualBrokerConversationReply:true,literalPublicationBodiesMatched:true,
    draftAndReplyLostResponsesRecoveredBySeparateReadonlyWorkers:true,metadataOriginalDeathProven:true,metadataOwnerAdoptionAndFullAck:true,metadataSelectedReadersPhysicallyRemoved:true,
    actualRootCandidate: saved.candidate, rootCopyRecoveredAfterServiceDeath: true, verifiedCandidateAdoptedByOwner: true,
    retiredReadbackAndRepeatedAckPreservedResult: true, staleSqlAckRefused: true, existingAllocatedJobReused: true, containerId: saved.containerId };
}
