import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { approvalCardSchema, commandReceiptSchema, githubRepositorySchema, jobActionSchema, publicationToolKind, publicationToolRequests } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobStore } from "./job-store.ts";
import { JobOwnerEvidence, ownerTextFact, ownerTextPayload } from "./job-owner-evidence.ts";
import { OperationRefused } from "./job-operations.ts";
import { ownerRepositoryMention, repositoryMentionSchema } from "./job-repository-provenance.ts";
import { brokerPrepared, brokerWorkspacePreparation, qualifiedCommitPrepared, qualifiedPushPrepared,
  publicationPrepared } from "./job-broker-contract.ts";
import { publicationBounds, publicationPreparationFits } from "./job-publication-bounds.ts";
import { preparePublicationObservationContext, preparePublicationWriteObservation } from "./job-publication-observation.ts";
import { publicationObservationSourceFacts, publicationObservationReadPlan, publicationObservationSummaryFor } from "./job-publication-observation-contract.ts";
import { githubPublicationDraftPlan, githubPublicationReplyPlan, githubPublicationWriteObservationMatches } from "./job-github-publication-contract.ts";
import { jobOperationDescriptor } from "./job-tool-catalog.ts";
import { encodeGitCommit, gitCommitPlan } from "./job-git-objects.ts";
import { prepareCommitSource } from "./job-commit-source.ts";
import { repositoryApprovalWaits } from "./job-approval-waits.ts";
import { parseCodingCheckpoint, settleCodingTool } from "./pi-coding-state.ts";
import { workflowPublicationScope, workflowPublicationAuthority } from "./job-workflow-approval-contract.ts";
import { publicationPreparationInput } from "./job-publication-preparation.ts";
import { publicationWorkflow } from "./job-workflow-approval-preparation.ts";
import { preparePublicationSource } from "./job-publication-source.ts";
import { JobWatch } from "./job-watch.ts";

const publicationToolRequest = z.discriminatedUnion("kind", [publicationToolRequests.read_github_issue, publicationToolRequests.fetch_repository]);
const metadataToolRequest = z.discriminatedUnion("kind", [publicationToolRequests.read_publication_state,
  publicationToolRequests.create_draft_pr,publicationToolRequests.reply_to_pr]);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const defaultRepositoryTransport = "ssh";
const repositoryRequest = codingJobKey.extend({ repository: githubRepositorySchema, transport: z.enum(["ssh", "https"]) });
export const repositoryBindingScope = repositoryRequest.extend({ kind: z.literal("repository_binding"), version: z.literal(1), previousRevision: integer });
const approvalScope = z.discriminatedUnion("kind",[repositoryBindingScope,workflowPublicationScope]);
const textAuthority = z.strictObject({ kind: z.literal("owner_text"), actor: z.strictObject({ ownerId: z.string(), deviceId: z.uuid() }),
  jobId: z.uuid(), payload: ownerTextPayload, receipt: commandReceiptSchema, fact: ownerTextFact,
  mention: repositoryMentionSchema });
const repositoryDecision = jobActionSchema.transform((action, ctx) => {
  if (action.kind === "decide") return action;
  ctx.issues.push({code:"custom",message:"Expected an owner decision",input:action}); return z.NEVER;
});
const approvalAuthority = z.strictObject({ kind: z.literal("owner_approval"), actor: z.strictObject({ ownerId: z.string(), deviceId: z.uuid() }),
  jobId: z.uuid(), payload: repositoryDecision, receipt: commandReceiptSchema, card: approvalCardSchema, scope: repositoryBindingScope });
const authority = z.discriminatedUnion("kind", [textAuthority, approvalAuthority]);
export const repositoryBinding = repositoryRequest.extend({ version: z.literal(1), revision: integer.positive(), authority, scopeDigest: digest })
  .refine(value => {
    const scope = repositoryBindingScope.parse({ ownerId: value.ownerId, jobId: value.jobId, repository: value.repository,
      transport: value.transport, kind: "repository_binding", version: 1, previousRevision: value.revision - 1 });
    const source = value.authority, receipt = source.receipt;
    if (source.kind === "owner_approval") return canonicalDigest(scope) === value.scopeDigest && canonicalDigest(source.scope) === value.scopeDigest &&
      source.card.scopeDigest === value.scopeDigest && source.payload.cardId === source.card.cardId && source.payload.version === source.card.version &&
      source.payload.choice === "approve" && source.actor.ownerId === value.ownerId && source.jobId === value.jobId && receipt.jobId === value.jobId &&
      receipt.deviceId === source.actor.deviceId && receipt.outcome.kind === "applied" && receipt.payloadDigest === canonicalDigest(source.payload);
    const fact = source.fact;
    return value.transport === defaultRepositoryTransport && value.scopeDigest === canonicalDigest(scope) && source.actor.ownerId === value.ownerId && source.jobId === value.jobId &&
      receipt.jobId === value.jobId && receipt.deviceId === source.actor.deviceId && receipt.commandId === fact.commandId &&
      receipt.outcome.kind === "applied" && receipt.outcome.eventSequence === fact.appliedSequence && receipt.admissionSequence === fact.admissionSequence &&
      receipt.payloadDigest === canonicalDigest(source.payload) && fact.receiptDigest === canonicalDigest(receipt) && fact.textDigest === canonicalDigest(fact.text) &&
      fact.kind === source.payload.kind && fact.text === source.payload.text && fact.sourceEventSequence < fact.appliedSequence &&
      canonicalDigest(source.mention) === canonicalDigest(ownerRepositoryMention({ repository: value.repository, text: fact.text }));
  });

/** Repository permission only. The sole operation journal still owns dispatch.
 * A changed repository or transport always yields a fresh owner-approval scope. */
export class JobPublication {
  private readonly jobs = new JobStore();
  private async current(db: PoolClient, key: z.infer<typeof codingJobKey>) {
    const { rows: [row] } = await db.query("SELECT record FROM birbcrew_ts.job_repository_bindings WHERE owner_id=$1 AND job_id=$2 ORDER BY revision DESC LIMIT 1", [key.ownerId,key.jobId]);
    return row ? repositoryBinding.parse(codingJson.read(row.record)) : null;
  }
  async openApproval(db: PoolClient, input: { ownerId: string; jobId: string; episodeId: string; nativeCallId: string; operationId: string; scope: z.infer<typeof approvalScope> },publication?:unknown) {
    const scope = approvalScope.parse(input.scope), scopeDigest = canonicalDigest(scope);
    const job = await this.jobs.get(db, input.ownerId, input.jobId, true);
    if (scope.ownerId !== input.ownerId || scope.jobId !== input.jobId || job.activeEpisode !== input.episodeId) throw new OperationRefused("operation_conflict");
    const { rows: [operation] } = await db.query(`SELECT input,state,prepared_json FROM birbcrew_ts.job_operations
      WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3 AND episode_id=$4 AND native_call_id=$5`,
      [input.ownerId,input.jobId,input.operationId,input.episodeId,input.nativeCallId]);
    const request = scope.kind === "repository_binding" ? publicationToolRequest.parse(codingJson.read(operation?.input)) :
      publicationToolRequests.push_commit.parse(codingJson.read(operation?.input));
    if (operation.state.kind !== "cancelled" || operation.state.reason !== "owner_approval" || operation.prepared_json !== null ||
        (scope.kind === "repository_binding" ? !("repository" in request) || canonicalDigest(request.repository) !== canonicalDigest(scope.repository) ||
          request.kind === "fetch_repository" && request.transport !== scope.transport : request.kind !== "push_commit" || request.commitId !== scope.commitId || !scope.requiresApproval))
      throw new OperationRefused("operation_conflict");
    let configurationDetail="";
    if (scope.kind === "workflow_publication") {
      const review=publicationWorkflow(publicationPreparationInput.parse(publication));
      if (canonicalDigest(review.scope) !== scopeDigest) throw new OperationRefused("operation_conflict");
      const shown:string[]=[];
      for (const change of review.comparison.changes) {
        const record=change.after ?? change.before;if (!record) throw new OperationRefused("operation_conflict");
        const line=`${change.before === null ? "Added" : change.after === null ? "Removed" : "Changed"}: ${JSON.stringify(record.path)}`;
        if (shown.length === 12 || Buffer.byteLength([...shown,line].join("\n"))>3000) break;
        shown.push(line);
      }
      configurationDetail=`\n\nSaved commit: ${scope.target.hex}\nBase: ${scope.baseRef} at ${scope.baseCommit.hex}\nConfiguration changes: ${review.comparison.changes.length} (${shown.length} shown).`+
        (shown.length ? "\n"+shown.join("\n") : "");
    }
    const repositoryDetail = scope.kind === "repository_binding" ?
      `Allow this job to use ${scope.repository.owner}/${scope.repository.name} on github.com with ${scope.transport} transport. This replaces repository binding revision ${scope.previousRevision}. The original repository request did not run; a new request is required after approval.` :
      `This saved version changes workflow or action configuration in ${scope.repository.owner}/${scope.repository.name}. These files run with repository CI authority. Approval covers only this version on ${scope.branch}. ${scope.analysis === "incomplete" ? "Some configuration could not be analyzed, so approval covers the complete saved version. " : ""}The original push did not run; a fresh request is required after approval.`;
    const card = approvalCardSchema.parse({ kind: "approval", cardId: randomUUID(), version: 1, operationId: input.operationId,
      nativeCallId: input.nativeCallId, title: scope.kind === "repository_binding" ? `Allow repository ${scope.repository.owner}/${scope.repository.name}?` : "Publish workflow changes?",
      detail:repositoryDetail+configurationDetail,
      scopeDigest, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() });
    await db.query(`INSERT INTO birbcrew_ts.job_cards(owner_id,job_id,card_id,version,body,episode_id,native_call_id,approval_scope)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [input.ownerId,input.jobId,card.cardId,card.version,codingJson.stringify(card),input.episodeId,input.nativeCallId,codingJson.stringify(scope)]);
    const {rows:[episode]} = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[input.ownerId,input.jobId,input.episodeId]);
    await repositoryApprovalWaits(db,input,parseCodingCheckpoint(codingJson.read(episode?.checkpoint)));
    await this.jobs.append(db, input.ownerId,input.jobId,"model",{kind:"card",card});
    await this.jobs.transition(db,input.ownerId,input.jobId,{desired:job.desired,execution:job.execution,work:"waiting_owner"});
    return card;
  }
  async expire(db: PoolClient, input: unknown) {
    const key = codingJobKey.parse(input), job = await this.jobs.get(db,key.ownerId,key.jobId,true);
    if (job.desired === "stopped" || job.execution.kind === "recovery_required") return;
    const {rows} = await db.query(`SELECT c.body,c.approval_scope,o.kind AS tool_name FROM birbcrew_ts.job_cards c JOIN birbcrew_ts.job_operations o ON o.operation_id::text=c.body->>'operationId' WHERE c.owner_id=$1 AND c.job_id=$2 AND c.closed_at IS NULL
      AND c.approval_scope IS NOT NULL AND (c.body->>'expiresAt')::timestamptz<=clock_timestamp() ORDER BY c.card_id`,[key.ownerId,key.jobId]);
    if (!rows.length) return;
    const {rows:[episode]} = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode]);
    let checkpoint = parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    const waits = await repositoryApprovalWaits(db,key,checkpoint);
    for (const row of rows) {
      const card = approvalCardSchema.parse(codingJson.read(row.body));
      const scope = approvalScope.parse(codingJson.read(row.approval_scope)), label = scope.kind === "workflow_publication" ? "Workflow" : "Repository";
      if (!waits.some(wait => wait.cardId === card.cardId)) throw new OperationRefused("operation_conflict");
      checkpoint = settleCodingTool(checkpoint,{role:"toolResult",toolCallId:card.nativeCallId,toolName:publicationToolKind.parse(row.tool_name),timestamp:Date.now(),isError:true,
        content:[{type:"text",text:`${label} approval expired. The original request did not run.`}]});
      await db.query("UPDATE birbcrew_ts.job_operations SET delivered_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3",[key.ownerId,key.jobId,card.operationId]);
      await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3",[key.ownerId,key.jobId,card.cardId]);
      await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"card_closed",cardId:card.cardId,version:card.version,resolution:"expired"});
      await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"message",messageId:randomUUID(),commandId:null,text:`${label} approval expired. Send a new instruction to continue; no ${scope.kind === "workflow_publication" ? "push" : "repository request"} was executed.`});
    }
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode,codingJson.stringify(checkpoint)]);
  }
  async decide(db: PoolClient, input: unknown) {
    const value = codingJobKey.extend({ commandId: z.uuid() }).parse(input);
    const job = await this.jobs.get(db,value.ownerId,value.jobId,true), receipt = await this.jobs.receipt(db,value.ownerId,value.jobId,value.commandId);
    if (receipt.outcome.kind !== "admitted") return receipt;
    const {rows:[command]} = await db.query("SELECT payload FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3",[value.ownerId,value.jobId,value.commandId]);
    const action = repositoryDecision.parse(command?.payload);
    const reject = async (reason: string) => {
      const next = commandReceiptSchema.parse({...receipt,outcome:{kind:"rejected",reason}});
      await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2",[value.ownerId,value.commandId,codingJson.stringify(next)]); return next;
    };
    if (job.desired === "stopped" || ["merged","closed_unmerged"].includes(job.work)) return reject("Job terminal");
    if (job.execution.kind === "recovery_required") throw new OperationRefused("operation_busy");
    const {rows:[row]} = await db.query(`SELECT c.body,c.approval_scope,c.episode_id,c.closed_at,o.kind AS tool_name FROM birbcrew_ts.job_cards c JOIN birbcrew_ts.job_operations o ON o.operation_id::text=c.body->>'operationId' WHERE c.owner_id=$1 AND c.job_id=$2 AND c.card_id=$3`,[value.ownerId,value.jobId,action.cardId]);
    if (!row?.approval_scope) return reject("Repository approval card not found");
    const card = approvalCardSchema.parse(codingJson.read(row.body)), scope = approvalScope.parse(codingJson.read(row.approval_scope));
    if (row.closed_at !== null) return reject("Card closed");
    if (card.version !== action.version || row.episode_id !== job.activeEpisode) return reject("Card version changed");
    if ((await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`,[value.jobId])).rowCount) throw new OperationRefused("operation_busy");
    const current = await this.current(db,value);
    if (scope.kind === "repository_binding" ? (current?.revision ?? 0) !== scope.previousRevision :
      !current || current.revision !== scope.bindingRevision || current.scopeDigest !== scope.authorizationDigest ||
        canonicalDigest(current.repository) !== canonicalDigest(scope.repository) || current.transport !== scope.transport) return reject("Repository binding changed");
    const {rows:[episode]} = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,job.activeEpisode]);
    const checkpoint = parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    if (!(await repositoryApprovalWaits(db,value,checkpoint)).some(wait => wait.cardId === card.cardId)) throw new OperationRefused("operation_conflict");
    if((await new JobWatch().interactionBoundary(db,{ownerId:value.ownerId,jobId:value.jobId,episodeId:job.activeEpisode,nativeCallId:card.nativeCallId})).kind==="stopping")return reject("Repair cycle ended");
    const {rows:[clock]} = await db.query("SELECT clock_timestamp() AS now");
    const now = z.coerce.date().parse(clock.now), expired = card.expiresAt !== null && Date.parse(card.expiresAt) <= now.getTime();
    const approved = !expired && action.choice === "approve";
    const next = settleCodingTool(checkpoint,{role:"toolResult",toolCallId:card.nativeCallId,toolName:publicationToolKind.parse(row.tool_name),timestamp:now.getTime(),isError:true,
      content:[{type:"text",text: scope.kind === "workflow_publication" ? approved ? "The owner approved publication of this exact workflow configuration. The original push did not run. Make a fresh push request." : expired ? "Workflow approval expired. The original push did not run." : "The owner rejected publication of this workflow configuration. The original push did not run." :
        approved ? "The owner approved this repository. The original request did not run. Make a fresh repository request." : expired ? "Repository approval expired. The original request did not run." : "The owner rejected repository access. The original request did not run."}]});
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,job.activeEpisode,codingJson.stringify(next)]);
    await db.query("UPDATE birbcrew_ts.job_operations SET delivered_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3",[value.ownerId,value.jobId,card.operationId]);
    await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3",[value.ownerId,value.jobId,card.cardId]);
    const event = await this.jobs.append(db,value.ownerId,value.jobId,expired ? "system" : "owner",{kind:"card_closed",cardId:card.cardId,version:card.version,resolution:expired ? "expired" : approved ? "approved" : "rejected"});
    const remaining = (await db.query("SELECT 1 FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL LIMIT 1",[value.jobId])).rowCount;
    const state = await this.jobs.transition(db,value.ownerId,value.jobId,{desired:job.desired,execution:job.execution,work:expired || remaining ? "waiting_owner" : "implementing"});
    const applied = commandReceiptSchema.parse({...receipt,outcome:expired ? {kind:"rejected",reason:"Card expired"} : {kind:"applied",eventSequence:state.latestEventSequence}});
    await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2",[value.ownerId,value.commandId,codingJson.stringify(applied)]);
    if (approved && scope.kind === "workflow_publication") {
      await db.query(`INSERT INTO birbcrew_ts.job_workflow_grants(grant_id,owner_id,job_id,card_id,command_id,device_id,source_event_sequence,scope,scope_digest,receipt_digest)
        VALUES($1,$2,$3,$1,$4,$5,$6,$7,$8,$9)`,[card.cardId,value.ownerId,value.jobId,value.commandId,receipt.deviceId,event.sequence,
        codingJson.stringify(scope),card.scopeDigest,canonicalDigest(applied)]);
    }
    if (approved && scope.kind === "repository_binding") {
      const binding = repositoryBinding.parse({ownerId:scope.ownerId,jobId:scope.jobId,repository:scope.repository,transport:scope.transport,version:1,revision:scope.previousRevision+1,scopeDigest:card.scopeDigest,
        authority:{kind:"owner_approval",actor:{ownerId:value.ownerId,deviceId:receipt.deviceId},jobId:value.jobId,payload:action,receipt:applied,card,scope}});
      await db.query(`INSERT INTO birbcrew_ts.job_repository_bindings(owner_id,job_id,revision,command_id,device_id,source_event_sequence,record) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [value.ownerId,value.jobId,binding.revision,value.commandId,receipt.deviceId,event.sequence,codingJson.stringify(binding)]);
      await this.jobs.recordRepository(db,value.ownerId,value.jobId,scope.repository);
    }
    return applied;
  }
  async prepare(db: PoolClient, input: { ownerId: string; jobId: string; generation: number; operationId: string; request: unknown },publication?:unknown) {
    const metadata = metadataToolRequest.safeParse(input.request);
    if (metadata.success) {
      await db.query("SAVEPOINT publication_metadata_selection");
      try {
        const result = await this.prepareMetadata(db,{ ...input, request: metadata.data });
        await db.query("RELEASE SAVEPOINT publication_metadata_selection");
        return result;
      }
      catch (error) {
        // This branch performs local selection only and grants no physical
        // start. Failed remote writes never enter this path.
        if (error instanceof OperationRefused && (error.code === "operation_conflict" || error.code === "not_found") ||
            error instanceof Error && "code" in error && error.code === "23514") {
          await db.query("ROLLBACK TO SAVEPOINT publication_metadata_selection");
          await db.query("RELEASE SAVEPOINT publication_metadata_selection");
          return { kind: "publication_refused" } as const;
        }
        throw error;
      }
    }
    const push = publicationToolRequests.push_commit.safeParse(input.request);
    if (push.success) return this.preparePush(db,{...input,request:push.data},publicationPreparationInput.parse(publication));
    const commit = publicationToolRequests.commit_candidate.safeParse(input.request);
    if (commit.success) return this.prepareCommit(db,{ ...input, request: commit.data });
    const request = publicationToolRequest.parse(input.request);
    const authorization = await this.prepareRepository(db, { ownerId: input.ownerId, jobId: input.jobId, repository: request.repository,
      transport: request.kind === "fetch_repository" ? request.transport : defaultRepositoryTransport });
    if (authorization.kind === "approval_required") return authorization;
    const { rows: [row] } = await db.query(`SELECT broker_workspace FROM birbcrew_ts.job_executions
      WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND state->>'kind'='active'`, [input.ownerId,input.jobId,input.generation]);
    if (!row?.broker_workspace) throw new OperationRefused("operation_busy");
    const workspace = brokerWorkspacePreparation.parse(row.broker_workspace);
    const descriptor = jobOperationDescriptor(request.kind);
    return { kind: "prepared", prepared: brokerPrepared.parse({ version: 1, backend: "broker", kind: request.kind,
      descriptorDigest: descriptor.descriptorDigest, bindingRevision: authorization.binding.revision,
      authorizationDigest: authorization.binding.scopeDigest, workspaceLeaseDigest: workspace.workspaceLeaseDigest,
      recipe: request.kind === "read_github_issue" ? { kind: "read_issue", plan: { repository: request.repository, number: request.number } } :
        { kind: "fetch", plan: { jobId: input.jobId, operationId: input.operationId, repository: request.repository, branch: request.branch, transport: request.transport } } }) } as const;
  }
  private async brokerWorkspace(db: PoolClient, input: { ownerId: string; jobId: string; generation: number },
    read: Pick<Awaited<ReturnType<typeof prepareCommitSource>>["source"]["read"],"scope"|"expectedIdentity">) {
    const { rows: [row] } = await db.query(`SELECT broker_workspace FROM birbcrew_ts.job_executions
      WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND state->>'kind'='active'`,[input.ownerId,input.jobId,input.generation]);
    const workspace = brokerWorkspacePreparation.parse(row?.broker_workspace);
    if (workspace.jobId !== input.jobId || workspace.generation !== input.generation || workspace.adoptionId !== read.scope.adoptionId ||
        canonicalDigest(workspace.identity) !== canonicalDigest(read.expectedIdentity)) throw new OperationRefused("operation_conflict");
    return workspace;
  }
  private async metadataWorkspace(db: PoolClient, input: { ownerId: string; jobId: string; generation: number }) {
    const { rows: [row] } = await db.query(`SELECT execution.broker_workspace FROM birbcrew_ts.job_executions execution
      CROSS JOIN birbcrew_ts.recovery_control control WHERE execution.owner_id=$1 AND execution.job_id=$2 AND execution.generation=$3
      AND execution.state->>'kind'='active' AND execution.broker_workspace->>'adoptionId'=execution.adoption_id::text
      AND execution.broker_workspace->'identity'->>'installationId'=control.installation_id::text
      AND execution.broker_workspace->'identity'->>'instanceId'=control.instance_id::text`,[input.ownerId,input.jobId,input.generation]);
    const workspace = brokerWorkspacePreparation.parse(row?.broker_workspace);
    if (workspace.jobId !== input.jobId || workspace.generation !== input.generation) throw new OperationRefused("operation_conflict");
    return workspace;
  }
  private async prepareMetadata(db: PoolClient, input: { ownerId: string; jobId: string; generation: number; operationId: string;
    request: z.infer<typeof metadataToolRequest> }) {
    const key = { ownerId: input.ownerId, jobId: input.jobId, generation: input.generation, operationId: input.operationId }, request = input.request;
    const workspace = await this.metadataWorkspace(db,key), common = { version: 4, backend: "broker",
      descriptorDigest: jobOperationDescriptor(request.kind).descriptorDigest, workspaceLeaseDigest: workspace.workspaceLeaseDigest } as const;
    if (request.kind === "read_publication_state") {
      const context = await preparePublicationObservationContext(db,key), source = publicationObservationSourceFacts(context.source);
      return this.metadataPreparation(db,{ ...common, kind: request.kind, context,
        bindingRevision: source.bindingRevision, authorizationDigest: source.authorizationDigest,
        recipe: { kind: "read_publication", plan: publicationObservationReadPlan(context), observationId: input.operationId,
          publication: publicationObservationSummaryFor(context) } });
    }
    const selected = await preparePublicationWriteObservation(db,{ ...key, observationId: request.observationId }), { source, observation, registration, facts } = selected,
      bound = { ...common, source, observation, bindingRevision: source.bindingRevision, authorizationDigest: source.authorizationDigest },
      plan = { repository: source.repository, repositoryId: facts.repository.id, jobId: input.jobId, operationId: input.operationId,
        principalId: facts.principal.id, head: `codex/crew-${input.jobId}`, base: source.baseRef, target: source.commit.facts.commit,
        baseCommit: source.remoteBase.sourceTree.commit, text: request.body };
    if (request.kind === "create_draft_pr") {
      const draft = githubPublicationDraftPlan.parse({ ...plan, title: request.title });
      if (registration !== null || !githubPublicationWriteObservationMatches({ kind: "draft", plan: draft },facts)) throw new OperationRefused("operation_conflict");
      return this.metadataPreparation(db,{ ...bound, kind: request.kind, recipe: { kind: "publication_draft", plan: draft } });
    }
    if (registration === null) throw new OperationRefused("operation_conflict");
    const reply = githubPublicationReplyPlan.parse({ ...plan, number: registration.identity.number, pullId: registration.identity.id, nodeId: registration.identity.nodeId });
    if (!githubPublicationWriteObservationMatches({ kind: "reply", plan: reply },facts)) throw new OperationRefused("operation_conflict");
    return this.metadataPreparation(db,{ ...bound, kind: request.kind, registration, recipe: { kind: "publication_reply", plan: reply } });
  }
  private async metadataPreparation(db: PoolClient, candidate: z.input<typeof publicationPrepared>) {
    if (!publicationPreparationFits(candidate)) return { kind: "capacity_required" } as const;
    const { rows: [row] } = await db.query("SELECT octet_length($1::jsonb::text) AS bytes",[JSON.stringify(candidate)]);
    if (z.int().nonnegative().parse(row?.bytes) + publicationBounds.acknowledgmentHeadroomBytes > publicationBounds.acknowledgmentBytes)
      return { kind: "capacity_required" } as const;
    return { kind: "prepared", prepared: publicationPrepared.parse(candidate) } as const;
  }
  private async preparePush(db:PoolClient,input:{ownerId:string;jobId:string;generation:number;operationId:string;
    request:z.infer<typeof publicationToolRequests.push_commit>},data:z.infer<typeof publicationPreparationInput>) {
    const read = await preparePublicationSource(db,{ownerId:input.ownerId,jobId:input.jobId,generation:input.generation,commitId:input.request.commitId});
    if (canonicalDigest(data.read) !== canonicalDigest(read)) throw new OperationRefused("operation_conflict");
    const workspace = await this.brokerWorkspace(db,input,read.target), {scope} = publicationWorkflow(data), scopeDigest = canonicalDigest(scope);
    let workflow:z.infer<typeof workflowPublicationAuthority>;
    if (scope.requiresApproval) {
      const {rows:[row]} = await db.query(`SELECT grant_id,command_id,receipt_digest FROM birbcrew_ts.job_workflow_grants
        WHERE owner_id=$1 AND job_id=$2 AND scope_digest=$3 AND consumed_by IS NULL FOR UPDATE`,[input.ownerId,input.jobId,scopeDigest]);
      if (!row) return {kind:"approval_required",scope,scopeDigest} as const;
      const grant = z.strictObject({grant_id:z.uuid(),command_id:z.uuid(),receipt_digest:digest}).parse(row);
      const {rowCount} = await db.query("UPDATE birbcrew_ts.job_workflow_grants SET consumed_by=$2 WHERE grant_id=$1 AND consumed_by IS NULL",[grant.grant_id,input.operationId]);
      if (rowCount !== 1) throw new OperationRefused("operation_conflict");
      workflow = workflowPublicationAuthority.parse({kind:"approved",scope,grantId:grant.grant_id,commandId:grant.command_id,receiptDigest:grant.receipt_digest});
    } else workflow = workflowPublicationAuthority.parse({kind:"unchanged",scope});
    return {kind:"prepared",prepared:qualifiedPushPrepared.parse({version:3,backend:"broker",kind:"push_commit",
      descriptorDigest:jobOperationDescriptor("push_commit").descriptorDigest,bindingRevision:read.selection.bindingRevision,
      authorizationDigest:read.selection.authorizationDigest,workspaceLeaseDigest:workspace.workspaceLeaseDigest,source:read.selection,workflow,
      recipe:{kind:"push",plan:{jobId:input.jobId,operationId:input.operationId,repository:read.selection.repository,transport:read.selection.transport,
        expectedOld:scope.expectedOld,target:read.selection.commit.facts.commit}}})} as const;
  }
  async validatePush(db:PoolClient,input:{ownerId:string;jobId:string;generation:number;operationId:string;request:unknown;prepared:z.infer<typeof qualifiedPushPrepared>}) {
    const request = publicationToolRequests.push_commit.parse(input.request), read = await preparePublicationSource(db,{ownerId:input.ownerId,
      jobId:input.jobId,generation:input.generation,commitId:request.commitId},{kind:"revalidate",operationId:input.operationId});
    const workspace = await this.brokerWorkspace(db,input,read.target), prepared = input.prepared;
    if (canonicalDigest(read.selection) !== canonicalDigest(prepared.source) || prepared.workspaceLeaseDigest !== workspace.workspaceLeaseDigest ||
        prepared.descriptorDigest !== jobOperationDescriptor("push_commit").descriptorDigest || prepared.recipe.plan.operationId !== input.operationId)
      throw new OperationRefused("operation_conflict");
    if (prepared.workflow.kind === "approved") {
      const grant = prepared.workflow;
      const {rowCount} = await db.query(`SELECT 1 FROM birbcrew_ts.job_workflow_grants WHERE owner_id=$1 AND job_id=$2 AND grant_id=$3
        AND consumed_by=$4 AND command_id=$5 AND receipt_digest=$6 AND scope_digest=$7`,[input.ownerId,input.jobId,grant.grantId,input.operationId,
        grant.commandId,grant.receiptDigest,canonicalDigest(grant.scope)]);
      if (rowCount !== 1) throw new OperationRefused("operation_conflict");
    }
  }
  private async prepareCommit(db: PoolClient, input: { ownerId: string; jobId: string; generation: number; operationId: string;
    request: z.infer<typeof publicationToolRequests.commit_candidate> }) {
    const request = input.request, source = await prepareCommitSource(db,{ ownerId: input.ownerId, jobId: input.jobId, generation: input.generation,
      candidateId: request.candidateId, reportIds: request.reportIds }), workspace = await this.brokerWorkspace(db,input,source.source.read);
    const { rows: [clock] } = await db.query("SELECT floor(extract(epoch FROM clock_timestamp()))::float8 AS seconds");
    const person = { name: "Crew", email: "crew@users.noreply.github.com", unixSeconds: z.int().nonnegative().parse(clock.seconds) };
    const plan = gitCommitPlan.parse({ format: source.qualification.candidate.gitTree.format, tree: source.qualification.candidate.gitTree,
      parent: source.parent.commit, author: person, committer: person, message: request.message });
    return { kind: "prepared", prepared: qualifiedCommitPrepared.parse({ version: 2, backend: "broker", kind: "commit_candidate",
      commitId: input.operationId, expectedCommit: encodeGitCommit(plan).id,
      descriptorDigest: jobOperationDescriptor("commit_candidate").descriptorDigest, bindingRevision: source.source.bindingRevision,
      authorizationDigest: source.source.authorizationDigest, workspaceLeaseDigest: workspace.workspaceLeaseDigest,
      parent: source.parent, qualification: source.qualification, recipe: { kind: "commit", candidate: source.qualification.candidate,
        plan } }) } as const;
  }
  async validateCommit(db: PoolClient, input: { ownerId: string; jobId: string; generation: number; operationId: string;
    request: unknown; prepared: z.infer<typeof qualifiedCommitPrepared> }) {
    const request = publicationToolRequests.commit_candidate.parse(input.request), source = await prepareCommitSource(db,{
      ownerId: input.ownerId, jobId: input.jobId, generation: input.generation, candidateId: request.candidateId, reportIds: request.reportIds,
    },{ kind: "revalidate", operationId: input.operationId }), workspace = await this.brokerWorkspace(db,input,source.source.read), prepared = input.prepared;
    if (prepared.descriptorDigest !== jobOperationDescriptor("commit_candidate").descriptorDigest || prepared.bindingRevision !== source.source.bindingRevision ||
        prepared.authorizationDigest !== source.source.authorizationDigest || prepared.workspaceLeaseDigest !== workspace.workspaceLeaseDigest ||
        canonicalDigest(prepared.qualification) !== canonicalDigest(source.qualification) || canonicalDigest(prepared.parent) !== canonicalDigest(source.parent) ||
        prepared.recipe.plan.message !== request.message) throw new OperationRefused("operation_conflict");
  }
  async prepareRepository(db: PoolClient, input: unknown) {
    const value = repositoryRequest.parse(input), key = { ownerId: value.ownerId, jobId: value.jobId };
    const job = await this.jobs.get(db, key.ownerId, key.jobId, true), current = await this.current(db, key);
    if (current && canonicalDigest(current.repository) === canonicalDigest(value.repository) && current.transport === value.transport) {
      if (job.repository !== `${current.repository.owner}/${current.repository.name}`) throw new OperationRefused("operation_conflict");
      return { kind: "bound", binding: current } as const;
    }
    if (job.desired !== "running" || ["stopped", "stopping", "recovery_required", "paused", "interrupted"].includes(job.execution.kind) ||
        ["merged", "closed_unmerged"].includes(job.work)) throw new OperationRefused("operation_busy");
    const scope = repositoryBindingScope.parse({ ...value, kind: "repository_binding", version: 1, previousRevision: current?.revision ?? 0 });
    const scopeDigest = canonicalDigest(scope);
    const source = current || value.transport !== defaultRepositoryTransport ? null : await new JobOwnerEvidence().repositorySource(db, { ...key, repository: value.repository });
    if (!source) return { kind: "approval_required", scope, scopeDigest } as const;
    const { repository: _, ...evidence } = source;
    const binding = repositoryBinding.parse({ ...value, version: 1, revision: 1, authority: { ...evidence, kind: "owner_text" }, scopeDigest });
    await db.query(`INSERT INTO birbcrew_ts.job_repository_bindings(owner_id,job_id,revision,command_id,device_id,source_event_sequence,record)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [value.ownerId,value.jobId,binding.revision,source.fact.commandId,source.actor.deviceId,source.fact.sourceEventSequence,codingJson.stringify(binding)]);
    await this.jobs.recordRepository(db, key.ownerId, key.jobId, value.repository);
    return { kind: "bound", binding } as const;
  }
}
