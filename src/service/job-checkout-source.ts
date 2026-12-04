import type { PoolClient } from "pg";
import { z } from "zod";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { JobStore } from "./job-store.ts";
import { repositoryBinding } from "./job-publication.ts";
import { brokerAttempt, brokerWorkspacePreparation } from "./job-broker-contract.ts";
import { brokerEffectCompletion } from "./job-broker-completion-contract.ts";
import { effectRetirement, retirementMatchesCompletion } from "./job-effect-contract.ts";
import { checkoutSourceRequest, checkoutSourceSelection } from "./job-checkout-source-contract.ts";

const hold = () => new OperationRefused("operation_conflict");

/** SQL preparation only: lock current owner/job authority and select an exact
 * completed, delivered, retired fetch. No Git, filesystem, IPC or network IO. */
export async function prepareCheckoutSource(db: PoolClient, input: unknown) {
  const value = checkoutSourceRequest.parse(input), job = await new JobStore().get(db, value.ownerId, value.jobId, true);
  if (job.desired !== "running" || job.work === "merged" || job.work === "closed_unmerged") throw hold();
  const saved = await new JobOperations().get(db, { ownerId: value.ownerId, operationId: value.fetchOperationId }), prepared = saved.prepared;
  if (saved.jobId !== value.jobId || saved.kind !== "fetch_repository" || saved.backend !== "broker" || !saved.delivered ||
      !prepared || prepared.backend !== "broker" || prepared.recipe.kind !== "fetch") throw hold();
  const parsed = brokerEffectCompletion.safeParse(saved.state); if (!parsed.success) throw hold();
  const completion = parsed.data, request = publicationToolRequests.fetch_repository.parse(saved.input);
  const { backend: _, ...evidence } = completion.evidence;
  if (!brokerAttempt.safeParse({ ...completion.target, prepared, phase: { ...evidence, kind: "completed", result: completion.result } }).success || canonicalDigest(request) !== saved.inputDigest ||
      canonicalDigest(prepared.recipe.plan) !== canonicalDigest({ jobId: value.jobId, operationId: saved.operationId, repository: request.repository, branch: request.branch, transport: request.transport })) throw hold();
  const { rows: [retirement] } = await db.query(`SELECT effect_result_receipt AS receipt, runtime_result_receipt AS legacy, physical_start_nonce IS NOT NULL AS claimed,
      birbcrew_ts.job_physical_start_receipt(operation) AS start
    FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`, [value.ownerId, value.jobId, value.fetchOperationId]);
  if (!retirement?.receipt || retirement.legacy !== null || retirement.claimed !== true || canonicalDigest(retirement.start) !== canonicalDigest(completion.evidence.start)) throw hold();
  const retired = effectRetirement.safeParse(codingJson.read(retirement.receipt)); if (!retired.success) throw hold();
  const acknowledgment = retired.data;
  if (!retirementMatchesCompletion(completion, acknowledgment)) throw hold();
  const { rows: [bindingRow] } = await db.query(`SELECT record FROM birbcrew_ts.job_repository_bindings
    WHERE owner_id=$1 AND job_id=$2 ORDER BY revision DESC LIMIT 1`, [value.ownerId, value.jobId]);
  if (!bindingRow) throw hold();
  const binding = repositoryBinding.parse(codingJson.read(bindingRow.record));
  if (binding.ownerId !== value.ownerId || binding.jobId !== value.jobId || binding.revision !== prepared.bindingRevision || binding.scopeDigest !== prepared.authorizationDigest ||
      binding.transport !== request.transport || canonicalDigest(binding.repository) !== canonicalDigest(request.repository) || job.repository !== `${binding.repository.owner}/${binding.repository.name}`) throw hold();
  const { rows: [execution] } = await db.query(`SELECT e.adoption_id AS "adoptionId",e.broker_workspace AS workspace,
      c.installation_id AS "installationId",c.instance_id AS "instanceId"
    FROM birbcrew_ts.job_executions e CROSS JOIN birbcrew_ts.recovery_control c
    WHERE e.owner_id=$1 AND e.job_id=$2 AND e.generation=$3 AND e.state->>'kind'='active'`, [value.ownerId, value.jobId, value.generation]);
  if (!execution?.workspace) throw hold();
  const current = z.strictObject({ adoptionId: z.uuid(), workspace: brokerWorkspacePreparation, installationId: z.uuid(), instanceId: z.uuid() }).parse(codingJson.read(execution));
  const workspace = current.workspace;
  if (workspace.jobId !== value.jobId || workspace.generation !== value.generation || workspace.adoptionId !== current.adoptionId ||
      workspace.identity.installationId !== current.installationId || workspace.identity.instanceId !== current.instanceId ||
      workspace.workspaceLeaseDigest !== prepared.workspaceLeaseDigest) throw hold();
  const selection = checkoutSourceSelection.safeParse({ version: 1, bindingRevision: binding.revision, authorizationDigest: binding.scopeDigest,
    retirementDigest: canonicalDigest(acknowledgment), read: { version: 1, expectedIdentity: workspace.identity,
      scope: { jobId: value.jobId, generation: value.generation, adoptionId: current.adoptionId }, completion, artifact: "bundle" } });
  if (!selection.success) throw hold(); return selection.data;
}
