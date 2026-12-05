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
import { brokerPrepared, brokerWorkspacePreparation, qualifiedCommitPrepared } from "./job-broker-contract.ts";
import { jobOperationDescriptor } from "./job-tool-catalog.ts";
import { encodeGitCommit, gitCommitPlan } from "./job-git-objects.ts";
import { prepareCommitSource } from "./job-commit-source.ts";
import { repositoryApprovalWaits } from "./job-approval-waits.ts";
import { parseCodingCheckpoint, settleCodingTool } from "./pi-coding-state.ts";

const publicationToolRequest = z.discriminatedUnion("kind", [publicationToolRequests.read_github_issue, publicationToolRequests.fetch_repository]);
const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const defaultRepositoryTransport = "ssh";
const repositoryRequest = codingJobKey.extend({ repository: githubRepositorySchema, transport: z.enum(["ssh", "https"]) });
export const repositoryBindingScope = repositoryRequest.extend({ kind: z.literal("repository_binding"), version: z.literal(1), previousRevision: integer });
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
  async openRepositoryApproval(db: PoolClient, input: { ownerId: string; jobId: string; episodeId: string; nativeCallId: string; operationId: string; scope: z.infer<typeof repositoryBindingScope> }) {
    const scope = repositoryBindingScope.parse(input.scope), scopeDigest = canonicalDigest(scope);
    const job = await this.jobs.get(db, input.ownerId, input.jobId, true);
    if (scope.ownerId !== input.ownerId || scope.jobId !== input.jobId || job.activeEpisode !== input.episodeId) throw new OperationRefused("operation_conflict");
    const { rows: [operation] } = await db.query(`SELECT input,state,prepared_json FROM birbcrew_ts.job_operations
      WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3 AND episode_id=$4 AND native_call_id=$5`,
      [input.ownerId,input.jobId,input.operationId,input.episodeId,input.nativeCallId]);
    const request = publicationToolRequest.parse(codingJson.read(operation?.input));
    if (operation.state.kind !== "cancelled" || operation.state.reason !== "owner_approval" || operation.prepared_json !== null ||
        canonicalDigest(request.repository) !== canonicalDigest(scope.repository) ||
        (request.kind === "fetch_repository" && request.transport !== scope.transport)) throw new OperationRefused("operation_conflict");
    const card = approvalCardSchema.parse({ kind: "approval", cardId: randomUUID(), version: 1, operationId: input.operationId,
      nativeCallId: input.nativeCallId, title: `Allow repository ${scope.repository.owner}/${scope.repository.name}?`,
      detail: `Allow this job to use ${scope.repository.owner}/${scope.repository.name} on github.com with ${scope.transport} transport. This replaces repository binding revision ${scope.previousRevision}. The original repository request did not run; a new request is required after approval.`,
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
    const {rows} = await db.query(`SELECT c.body,o.kind AS tool_name FROM birbcrew_ts.job_cards c JOIN birbcrew_ts.job_operations o ON o.operation_id::text=c.body->>'operationId' WHERE c.owner_id=$1 AND c.job_id=$2 AND c.closed_at IS NULL
      AND c.approval_scope IS NOT NULL AND (c.body->>'expiresAt')::timestamptz<=clock_timestamp() ORDER BY c.card_id`,[key.ownerId,key.jobId]);
    if (!rows.length) return;
    const {rows:[episode]} = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode]);
    let checkpoint = parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    const waits = await repositoryApprovalWaits(db,key,checkpoint);
    for (const row of rows) {
      const card = approvalCardSchema.parse(codingJson.read(row.body));
      if (!waits.some(wait => wait.cardId === card.cardId)) throw new OperationRefused("operation_conflict");
      checkpoint = settleCodingTool(checkpoint,{role:"toolResult",toolCallId:card.nativeCallId,toolName:publicationToolKind.parse(row.tool_name),timestamp:Date.now(),isError:true,
        content:[{type:"text",text:"Repository approval expired. The original request did not run."}]});
      await db.query("UPDATE birbcrew_ts.job_operations SET delivered_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3",[key.ownerId,key.jobId,card.operationId]);
      await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3",[key.ownerId,key.jobId,card.cardId]);
      await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"card_closed",cardId:card.cardId,version:card.version,resolution:"expired"});
      await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"message",messageId:randomUUID(),commandId:null,text:"Repository approval expired. Send a new instruction to continue; no repository request was executed."});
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
    const card = approvalCardSchema.parse(codingJson.read(row.body)), scope = repositoryBindingScope.parse(codingJson.read(row.approval_scope));
    if (row.closed_at !== null) return reject("Card closed");
    if (card.version !== action.version || row.episode_id !== job.activeEpisode) return reject("Card version changed");
    if ((await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`,[value.jobId])).rowCount) throw new OperationRefused("operation_busy");
    const current = await this.current(db,value);
    if ((current?.revision ?? 0) !== scope.previousRevision) return reject("Repository binding changed");
    const {rows:[episode]} = await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,job.activeEpisode]);
    const checkpoint = parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    if (!(await repositoryApprovalWaits(db,value,checkpoint)).some(wait => wait.cardId === card.cardId)) throw new OperationRefused("operation_conflict");
    const {rows:[clock]} = await db.query("SELECT clock_timestamp() AS now");
    const now = z.coerce.date().parse(clock.now), expired = card.expiresAt !== null && Date.parse(card.expiresAt) <= now.getTime();
    const approved = !expired && action.choice === "approve";
    const next = settleCodingTool(checkpoint,{role:"toolResult",toolCallId:card.nativeCallId,toolName:publicationToolKind.parse(row.tool_name),timestamp:now.getTime(),isError:true,
      content:[{type:"text",text: approved ? "The owner approved this repository. The original request did not run. Make a fresh repository request." : expired ? "Repository approval expired. The original request did not run." : "The owner rejected repository access. The original request did not run."}]});
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,job.activeEpisode,codingJson.stringify(next)]);
    await db.query("UPDATE birbcrew_ts.job_operations SET delivered_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3",[value.ownerId,value.jobId,card.operationId]);
    await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3",[value.ownerId,value.jobId,card.cardId]);
    const event = await this.jobs.append(db,value.ownerId,value.jobId,expired ? "system" : "owner",{kind:"card_closed",cardId:card.cardId,version:card.version,resolution:expired ? "expired" : approved ? "approved" : "rejected"});
    const remaining = (await db.query("SELECT 1 FROM birbcrew_ts.job_cards WHERE job_id=$1 AND closed_at IS NULL LIMIT 1",[value.jobId])).rowCount;
    const state = await this.jobs.transition(db,value.ownerId,value.jobId,{desired:job.desired,execution:job.execution,work:expired || remaining ? "waiting_owner" : "implementing"});
    const applied = commandReceiptSchema.parse({...receipt,outcome:expired ? {kind:"rejected",reason:"Card expired"} : {kind:"applied",eventSequence:state.latestEventSequence}});
    await db.query("UPDATE birbcrew_ts.job_commands SET receipt=$3 WHERE owner_id=$1 AND command_id=$2",[value.ownerId,value.commandId,codingJson.stringify(applied)]);
    if (approved) {
      const binding = repositoryBinding.parse({ownerId:scope.ownerId,jobId:scope.jobId,repository:scope.repository,transport:scope.transport,version:1,revision:scope.previousRevision+1,scopeDigest:card.scopeDigest,
        authority:{kind:"owner_approval",actor:{ownerId:value.ownerId,deviceId:receipt.deviceId},jobId:value.jobId,payload:action,receipt:applied,card,scope}});
      await db.query(`INSERT INTO birbcrew_ts.job_repository_bindings(owner_id,job_id,revision,command_id,device_id,source_event_sequence,record) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [value.ownerId,value.jobId,binding.revision,value.commandId,receipt.deviceId,event.sequence,codingJson.stringify(binding)]);
      await this.jobs.recordRepository(db,value.ownerId,value.jobId,scope.repository);
    }
    return applied;
  }
  async prepare(db: PoolClient, input: { ownerId: string; jobId: string; generation: number; operationId: string; request: unknown }) {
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
  private async commitWorkspace(db: PoolClient, input: { ownerId: string; jobId: string; generation: number },
    source: Awaited<ReturnType<typeof prepareCommitSource>>) {
    const { rows: [row] } = await db.query(`SELECT broker_workspace FROM birbcrew_ts.job_executions
      WHERE owner_id=$1 AND job_id=$2 AND generation=$3 AND state->>'kind'='active'`,[input.ownerId,input.jobId,input.generation]);
    const workspace = brokerWorkspacePreparation.parse(row?.broker_workspace), read = source.source.read;
    if (workspace.jobId !== input.jobId || workspace.generation !== input.generation || workspace.adoptionId !== read.scope.adoptionId ||
        canonicalDigest(workspace.identity) !== canonicalDigest(read.expectedIdentity)) throw new OperationRefused("operation_conflict");
    return workspace;
  }
  private async prepareCommit(db: PoolClient, input: { ownerId: string; jobId: string; generation: number; operationId: string;
    request: z.infer<typeof publicationToolRequests.commit_candidate> }) {
    const request = input.request, source = await prepareCommitSource(db,{ ownerId: input.ownerId, jobId: input.jobId, generation: input.generation,
      candidateId: request.candidateId, reportIds: request.reportIds }), workspace = await this.commitWorkspace(db,input,source);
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
    },{ kind: "revalidate", operationId: input.operationId }), workspace = await this.commitWorkspace(db,input,source), prepared = input.prepared;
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
