import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, chmod, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { qualificationCheckSchema } from "@birbcrew/client/contract";
import { canonical, canonicalDigest } from "../../src/service/canonical-json.ts";
import { JobOperations } from "../../src/service/job-operations.ts";
import { physicalStartTarget, physicalStartDecision } from "../../src/service/job-physical-start-contract.ts";
import { physicalStartCatalogDigest } from "../../src/service/job-tool-catalog.ts";
import { observeCandidateActor } from "../../src/service/job-candidate-lifecycle.ts";
import { qualificationStorageWitness, qualificationNotRunReport, qualificationRunReport, observeQualificationStorageSettlement, qualificationNativeResult } from "../../src/service/job-qualification-report.ts";
import { runtimeQualificationStorageAttempt, runtimeQualificationRunAttempt } from "../../src/service/job-runtime-qualification-contract.ts";
import { operationEffectCompletion, operationEffectRetirement } from "../../src/service/job-operation-effects.ts";
import { effectsObservationMatches } from "../../src/service/job-effects-contract.ts";
import { operationEffectDispatch } from "../../src/service/job-operation-effects.ts";
import { qualificationOperationPreparation } from "../../src/service/job-qualification-contract.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { candidateManifest } from "../../src/service/job-candidate-contract.ts";
import { readCandidateBlob } from "../../src/service/job-candidate-storage.ts";
import { materializeCandidate, verifyMaterializedCandidate } from "../../src/service/job-candidate-materialization.ts";
import { prepareCommitSource } from "../../src/service/job-commit-source.ts";
import { encodeQualificationCommand, qualificationOutputText } from "../../src/service/job-qualification-result-contract.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { JobRecoveryResults } from "../../src/service/job-recovery-results.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { operationIdSchema } from "@birbcrew/client/contract";
import { operationInspection } from "../../src/service/job-restored-history-contract.ts";

async function retainRecoveryReport(db: PoolClient, operation: Awaited<ReturnType<JobOperations["get"]>>,
  attempt: z.infer<typeof runtimeQualificationStorageAttempt> | z.infer<typeof runtimeQualificationRunAttempt>, completion: unknown) {
  await db.query("SAVEPOINT qualification_recovery_conversion");
  try {
    const jobs = new JobStore(), job = await jobs.get(db, operation.ownerId, operation.jobId, true);
    await db.query("UPDATE birbcrew_ts.job_operations SET state='{\"kind\":\"uncertain\",\"reason\":\"lost_reply\"}' WHERE operation_id=$1", [operation.operationId]);
    await jobs.transition(db, operation.ownerId, operation.jobId, { desired: job.desired, work: "blocked",
      execution: { kind: "recovery_required", operationId: operationIdSchema.parse(operation.operationId) } });
    const inspection = operationInspection.parse({ kind: "current", observation: { backend: "runtime", attempt } });
    const result = await new JobRecoveryResults().record(db, { ownerId: operation.ownerId, jobId: operation.jobId, operationId: operation.operationId, inspection });
    assert.deepEqual(result, completion, "Recovery preserves the exact qualification report, start and settlement without a container-exit surrogate");
    const row = (await db.query("SELECT state,effect_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [operation.operationId])).rows[0];
    assert.equal(row.state.kind, "uncertain"); assert.equal(row.effect_result_receipt, null);
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT qualification_recovery_conversion"); await db.query("RELEASE SAVEPOINT qualification_recovery_conversion");
  }
}

/** This is a raw SQL boundary exercise inside a rolled-back savepoint. It
 * qualifies report storage and tamper checks, never container execution. */
export async function exerciseNotRunReport(db: PoolClient, input: { ownerId: string; operationId: string; prepared: z.infer<typeof qualificationOperationPreparation> }) {
  const operations = new JobOperations(), operation = await operations.get(db, { ownerId: input.ownerId, operationId: input.operationId }), target = physicalStartTarget.extend({ backend: z.literal("runtime") }).strip().parse(operation);
  const { source } = input.prepared, identity = source.read.expectedIdentity;
  await db.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1", [operation.operationId, JSON.stringify({ kind: "dispatched" })]);
  const claimed = physicalStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2) AS decision", [JSON.stringify({ ...target,
    installationId: identity.installationId, instanceId: identity.instanceId, nonce: "9".repeat(64) }), physicalStartCatalogDigest])).rows[0].decision);
  assert.equal(claimed.kind, "claimed");
  const actor = await observeCandidateActor(), policyDigest = "8".repeat(64), scope = source.read.scope;
  const witnessFacts = { version: 1, scope: { jobId: target.jobId, generation: target.generation }, observer: actor,
    observedAt: new Date().toISOString(), policyDigest, coverageDigest: "7".repeat(64), noRepositoryWriters: true };
  // Coverage is a declared controlled input; actor observation and the report's
  // storage settlement are actual current-host process evidence.
  const witness = qualificationStorageWitness.parse({ ...witnessFacts, evidenceDigest: canonicalDigest(witnessFacts) });
  const request = runtimeQualificationStorageAttempt.shape.request.parse(operation.input);
  const report = qualificationNotRunReport.parse({ version: 1, kind: "not_run", reportId: input.prepared.reportId, target,
    candidate: source.read.candidate, checkDigest: canonicalDigest(request.check), checkName: request.check.name, policyDigest,
    finishedAt: new Date().toISOString(), reason: request.check.reason, witness });
  const settlement = await observeQualificationStorageSettlement(actor); assert.ok(settlement);
  const attempt = runtimeQualificationStorageAttempt.parse({ ...target, version: 5, request, prepared: input.prepared, nonce: claimed.receipt.nonce,
    toolKind: "qualify_candidate", containerName: "crew-attempt-" + target.attemptId, actor, witness,
    phase: { kind: "completed", start: claimed.receipt, report, settlement, result: qualificationNativeResult(report) } });
  const completion = operationEffectCompletion(operation, { backend: "runtime", attempt }); assert.ok(completion && "evidence" in completion);
  assert.equal("exit" in completion.evidence, false);
  assert.equal(JSON.parse(completion.result.text).status, "not_run");
  assert.equal(completion.result.isError, false);
  assert.equal(effectsObservationMatches(operationEffectDispatch(operation), { backend: "runtime", attempt }), true);
  await retainRecoveryReport(db, operation, attempt, completion);
  for (const corruption of ["candidate", "check", "start", "passed", "container", "settlement"] as const) {
    const value = structuredClone(completion); assert.ok(value.evidence.backend === "runtime" && "kind" in value.evidence && value.evidence.kind === "qualification_not_run");
    if (corruption === "candidate") value.evidence.report.candidate.candidateId = randomUUID();
    if (corruption === "check") value.evidence.report.checkDigest = "0".repeat(64);
    if (corruption === "start") value.evidence.start.nonce = "0".repeat(64);
    if (corruption === "passed") value.result.text = JSON.stringify({ ...JSON.parse(value.result.text), status: "passed" });
    const raw = corruption === "container" ? { ...value, evidence: { ...value.evidence, exit: { exitCode: 0 } } } : corruption === "settlement" ?
      { ...value, evidence: { ...value.evidence, settlement: { ...value.evidence.settlement, noActiveStorageWork: false } } } : value;
    await db.query("SAVEPOINT qualification_report_tamper");
    await assert.rejects(db.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1", [target.operationId, JSON.stringify(raw)]), /qualification|Not run/, corruption);
    await db.query("ROLLBACK TO SAVEPOINT qualification_report_tamper"); await db.query("RELEASE SAVEPOINT qualification_report_tamper");
  }
  const completed = await operations.completeEvidence(db, completion);
  const artifact = (await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND body->>'kind'='test' AND strpos(body->>'content',$3)>0", [target.ownerId,target.jobId,"Report: "+report.reportId])).rows[0].body;
  assert.equal(artifact.status, "not_run"); assert.equal(artifact.treeDigest, report.candidate.treeDigest); assert.match(artifact.content, /Source boundary only/); assert.equal(artifact.exitCode, null);
  await operations.delivered(db, { ownerId: target.ownerId, jobId: target.jobId, generation: target.generation, operationId: target.operationId, attemptId: target.attemptId });
  assert.ok(attempt.phase.kind === "completed"); const { result: _result, ...phase } = attempt.phase;
  const retired = runtimeQualificationStorageAttempt.parse({ ...attempt, phase: { ...phase, kind: "retired", resultDigest: canonicalDigest(completion.result) } });
  const acknowledgment = operationEffectRetirement(completed, { backend: "runtime", attempt: retired });
  await operations.acknowledgeEffectResult(db, { ownerId: target.ownerId, observation: acknowledgment });
  await operations.acknowledgeEffectResult(db, { ownerId: target.ownerId, observation: acknowledgment });
  const row = (await db.query("SELECT state,effect_result_receipt FROM birbcrew_ts.job_operations WHERE operation_id=$1", [target.operationId])).rows[0];
  assert.deepEqual(codingJson.read(row.state), completion); assert.deepEqual(row.effect_result_receipt, acknowledgment);
  assert.equal(scope.jobId, target.jobId);
}

/** Source bytes and mutation detection are actual; container metadata is
 * controlled input to the SQL result boundary, not physical Docker proof. */
export async function exerciseRunReports(db: PoolClient, input: { ownerId: string; episodeId: string; root: string; prepared: z.infer<typeof qualificationOperationPreparation> }) {
  const candidate = input.prepared.source.read.candidate;
  const manifest = candidateManifest.parse(JSON.parse(await readFile(join(input.root, "candidates", candidate.candidateId + ".json"), "utf8")));
  const source = { manifest, async *blobs() { for (const entry of manifest.entries) {
    const file = await open(join(input.root, "candidates/objects", entry.digest), "r");
    try { yield* readCandidateBlob({ file, uid: process.getuid?.() ?? -1, device: (await file.stat({ bigint: true })).dev.toString(),
      bytes: entry.bytes, digest: entry.digest, format: manifest.request.format }); } finally { await file.close(); }
  } } };
  for (const [status,stdout,version] of [["passed","checked",1],["passed","checked",2],["failed","checked",2],["invalid_candidate","checked",2],["passed","checked\u0000 e\u0301 🪶",2]] as const) {
    await db.query("SAVEPOINT qualification_run_report");
    const prepared = { ...input.prepared, reportId: randomUUID() }, operationId = randomUUID(), attemptId = randomUUID(),
      check = qualificationCheckSchema.options[0].parse({ kind: "run", name: "Controlled SQL run receipt", command: "printf checked" }),
      request = { kind: "qualify_candidate", candidateId: candidate.candidateId, check }, scope = prepared.source.read.scope;
    await db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
      VALUES($1,$2,$3,'qualification-run-boundary','qualify_candidate',$4,$5,$6,$7,$8,'{"kind":"reserved"}','runtime','candidate_qualification',$9,'sql_nonce_v1')`,
      [input.ownerId,scope.jobId,input.episodeId,operationId,attemptId,scope.generation,codingJson.stringify(request),canonicalDigest(request),canonical(prepared)]);
    const operations = new JobOperations(), operation = await operations.get(db, { ownerId: input.ownerId, operationId }), target = physicalStartTarget.strip().parse(operation), identity = prepared.source.read.expectedIdentity;
    await db.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1", [operationId,JSON.stringify({ kind: "dispatched" })]);
    const start = physicalStartDecision.parse((await db.query("SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2) AS decision", [JSON.stringify({ ...target,
      installationId: identity.installationId, instanceId: identity.instanceId, nonce: "9".repeat(64) }),physicalStartCatalogDigest])).rows[0].decision);
    const directory = join(input.root, "controlled-run-source-" + status + "-" + operationId); await mkdir(directory, { mode: 0o700 });
    const device = (await lstat(directory, { bigint: true })).dev.toString();
    const configuration = { directory, device }, signal = AbortSignal.timeout(10000), receipt = await materializeCandidate({ receipt: candidate, configuration, signal, source });
    let postcondition: z.infer<typeof qualificationRunReport>["postcondition"] = { kind: "unchanged", metadataDigest: receipt.metadataDigest };
    if (status === "invalid_candidate") {
      const path = join(directory, "tracked.txt"); await chmod(path, 0o644); await writeFile(path, "Changed by the trusted fixture\n"); await chmod(path, 0o444);
      await assert.rejects(verifyMaterializedCandidate({ receipt, configuration, signal, manifest }));
      postcondition = { kind: "unproven", evidenceDigest: canonicalDigest({ original: receipt, sourceMutationObserved: true }) };
    } else await verifyMaterializedCandidate({ receipt, configuration, signal, manifest });
    await chmod(directory, 0o700);
    for (const entry of manifest.entries) {
      const parts = entry.path.split("/");
      for (let depth=1;depth<parts.length;depth++) await chmod(join(directory,...parts.slice(0,depth)),0o700);
    }
    const command = {kind:"command",purpose:"test",exitCode:status === "failed" ? 1 : 0,signal:null,timedOut:false,
      stdout:{text:stdout,totalBytes:Buffer.byteLength(stdout),truncated:false},stderr:{text:"",totalBytes:0,truncated:false}};
    const report = qualificationRunReport.parse({ version, kind: "run", reportId: prepared.reportId, target, candidate, checkName: check.name, checkDigest: canonicalDigest(check),
      policyDigest: "8".repeat(64), finishedAt: new Date().toISOString(), imageId: "sha256:" + "7".repeat(64), source: receipt, sourceMountDigest: "6".repeat(64), postcondition,
      execution: { kind: "completed", exit: { containerId: "5".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "4".repeat(64) },
        command:version === 2 ? encodeQualificationCommand(command) : command } });
    assert.ok(report.execution.kind === "completed");assert.equal(qualificationOutputText(report.execution.command.stdout),stdout);
    const completion = { kind: "completed", version: 2, target, result: qualificationNativeResult(report), evidence: { backend: "runtime", kind: "qualification_run", start: start.receipt, report } };
    const observed = runtimeQualificationRunAttempt.parse({ ...target, version: 4, request, prepared, toolKind: "qualify_candidate", nonce: start.receipt.nonce,
      containerName: "crew-attempt-" + attemptId, phase: { kind: "completed", start: start.receipt, report, result: completion.result } });
    await retainRecoveryReport(db, operation, observed, completion);
    assert.equal(JSON.parse(completion.result.text).status, status);
    for (const corruption of ["source", "check", "start", "mount", "status", "output", "encoding"] as const) {
      if (version === 1 && (corruption === "output" || corruption === "encoding")) continue;
      const value = structuredClone(completion);
      let corrupt:unknown=value;
      if(corruption === "source")value.evidence.report.source.candidate.candidateId = randomUUID();
      if(corruption === "check")value.evidence.report.checkDigest = "0".repeat(64);
      if(corruption === "start")value.evidence.start.nonce = "0".repeat(64);
      if(corruption === "mount")value.evidence.report.sourceMountDigest = "unproven";
      if(corruption === "status")value.result.text = JSON.stringify({ ...JSON.parse(value.result.text), status: "running" });
      if (corruption === "output" || corruption === "encoding") {
        const report=value.evidence.report;assert.ok(report.version === 2 && report.execution.kind === "completed");
        const stdout={...report.execution.command.stdout,...(corruption === "output" ? {bytes:"AB=="} : {encoding:"raw"})};
        corrupt={...value,evidence:{...value.evidence,report:{...report,execution:{...report.execution,command:{...report.execution.command,stdout}}}}};
      }
      await db.query("SAVEPOINT qualification_run_tamper");
      await assert.rejects(db.query("UPDATE birbcrew_ts.job_operations SET state=$2 WHERE operation_id=$1",[operationId,codingJson.stringify(corrupt)]),/qualification/,corruption);
      await db.query("ROLLBACK TO SAVEPOINT qualification_run_tamper");await db.query("RELEASE SAVEPOINT qualification_run_tamper");
    }
    const completed = await operations.completeEvidence(db, completion);
    const artifact = (await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND body->>'kind'='test' AND strpos(body->>'content',$3)>0", [input.ownerId,scope.jobId,"Report: "+report.reportId])).rows[0].body;
    assert.equal(artifact.treeDigest,candidate.treeDigest);assert.equal(artifact.status,status === "invalid_candidate" ? "failed" : status);
    assert.equal(artifact.exitCode,status === "failed" ? 1 : 0);
    const phase = { kind: "retired", start: start.receipt, report, resultDigest: canonicalDigest(completion.result) };
    const retired = runtimeQualificationRunAttempt.parse({ ...target, version: 4, request, prepared, toolKind: "qualify_candidate", nonce: start.receipt.nonce,
      containerName: "crew-attempt-" + attemptId, phase });
    await operations.delivered(db,{ ownerId: input.ownerId, jobId: scope.jobId, generation: scope.generation, operationId, attemptId });
    const acknowledgment = operationEffectRetirement(completed,{ backend: "runtime", attempt: retired });
    await operations.acknowledgeEffectResult(db,{ ownerId: input.ownerId, observation: acknowledgment });
    await operations.acknowledgeEffectResult(db,{ ownerId: input.ownerId, observation: acknowledgment });
    const selected = { ownerId: input.ownerId, jobId: scope.jobId, generation: scope.generation, candidateId: candidate.candidateId, reportIds: [prepared.reportId] };
    if (status === "invalid_candidate") {
      await assert.rejects(prepareCommitSource(db,{ ...selected, reportIds: [input.prepared.reportId] }),/operation_conflict/,
        "An invalid candidate remains ineligible even when only its earlier Not run report is selected");
    } else {
      assert.deepEqual((await prepareCommitSource(db,selected)).reports.map(report=>report.status),[status]);
      // A selected report's exact output must survive the real SQL commit
      // preparation boundary, including text PostgreSQL jsonb cannot encode.
      const commitId=randomUUID(),request={kind:"commit_candidate",candidateId:candidate.candidateId,reportIds:[prepared.reportId],message:"Selected controlled run report"};
      const publication=await new JobPublication().prepare(db,{ownerId:input.ownerId,jobId:scope.jobId,generation:scope.generation,operationId:commitId,request});
      assert.ok(publication.kind === "prepared" && publication.prepared.version === 2);
      await db.query(`INSERT INTO birbcrew_ts.job_operations(owner_id,job_id,episode_id,native_call_id,kind,operation_id,attempt_id,generation,input,input_digest,state,backend,capability,prepared_json,physical_start_protocol)
        VALUES($1,$2,$3,'qualification-output-commit-boundary','commit_candidate',$4,$5,$6,$7,$8,'{"kind":"reserved"}','broker','local_commit',$9,'sql_nonce_v1')`,
        [input.ownerId,scope.jobId,input.episodeId,commitId,randomUUID(),scope.generation,codingJson.stringify(request),canonicalDigest(request),canonical(publication.prepared)]);
    }
    await db.query("ROLLBACK TO SAVEPOINT qualification_run_report");await db.query("RELEASE SAVEPOINT qualification_run_report");
  }
}
