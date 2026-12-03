import type { PoolClient } from "pg";
import { z } from "zod";
import { commandReceiptSchema, githubRepositorySchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobStore } from "./job-store.ts";
import { JobOwnerEvidence, ownerTextFact, ownerTextPayload } from "./job-owner-evidence.ts";
import { OperationRefused } from "./job-operations.ts";
import { ownerRepositoryMention, repositoryMentionSchema } from "./job-repository-provenance.ts";

const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const repositoryRequest = codingJobKey.extend({ repository: githubRepositorySchema, transport: z.enum(["ssh", "https"]) });
export const repositoryBindingScope = repositoryRequest.extend({ kind: z.literal("repository_binding"), version: z.literal(1), previousRevision: integer });
const authority = z.strictObject({ kind: z.literal("owner_text"), actor: z.strictObject({ ownerId: z.string(), deviceId: z.uuid() }),
  jobId: z.uuid(), payload: ownerTextPayload, receipt: commandReceiptSchema, fact: ownerTextFact,
  mention: repositoryMentionSchema });
export const repositoryBinding = repositoryRequest.extend({ version: z.literal(1), revision: integer.positive(), authority, scopeDigest: digest })
  .refine(value => {
    const scope = repositoryBindingScope.parse({ ownerId: value.ownerId, jobId: value.jobId, repository: value.repository,
      transport: value.transport, kind: "repository_binding", version: 1, previousRevision: value.revision - 1 });
    const source = value.authority, receipt = source.receipt, fact = source.fact;
    return value.scopeDigest === canonicalDigest(scope) && source.actor.ownerId === value.ownerId && source.jobId === value.jobId &&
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
    const source = current ? null : await new JobOwnerEvidence().repositorySource(db, { ...key, repository: value.repository });
    if (!source) return { kind: "approval_required", scope, scopeDigest } as const;
    const { repository: _, ...evidence } = source;
    const binding = repositoryBinding.parse({ ...value, version: 1, revision: 1, authority: { ...evidence, kind: "owner_text" }, scopeDigest });
    await db.query(`INSERT INTO birbcrew_ts.job_repository_bindings(owner_id,job_id,revision,command_id,device_id,source_event_sequence,record)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [value.ownerId,value.jobId,binding.revision,source.fact.commandId,source.actor.deviceId,source.fact.sourceEventSequence,codingJson.stringify(binding)]);
    await this.jobs.recordRepository(db, key.ownerId, key.jobId, value.repository);
    return { kind: "bound", binding } as const;
  }
}
