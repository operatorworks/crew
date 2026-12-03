import type { PoolClient } from "pg";
import { z } from "zod";
import { commandReceiptSchema, createJobSchema, jobMessageActionSchema, jobAnswerActionSchema, jobEventSchema, questionCardSchema, githubRepositorySchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { ownerRepositoryMention } from "./job-repository-provenance.ts";

const integer = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const ownerTextFact = z.strictObject({ commandId: z.uuid(), admissionSequence: integer.positive(), appliedSequence: integer.positive(),
  sourceEventSequence: integer.positive(), receiptDigest: digest, kind: z.enum(["create", "message", "answer"]), text: z.string(), textDigest: digest,
  cardId: z.uuid().nullable(), nativeCallId: z.string().nullable(), question: z.string().nullable() });
export const ownerTextPayload = z.union([createJobSchema.extend({ kind: z.literal("create"), memberId: z.uuid() }), jobMessageActionSchema, jobAnswerActionSchema]);
const rowSchema = codingJobKey.extend({ commandId: z.uuid(), deviceId: z.uuid(), deviceOwnerId: z.string(), admission: integer.positive(),
  payload: ownerTextPayload, receipt: commandReceiptSchema, sourceEvents: z.tuple([jobEventSchema]), appliedEvent: jobEventSchema,
  card: z.strictObject({ body: questionCardSchema, version: integer.positive(), episodeId: z.uuid(), nativeCallId: z.string(), closed: z.boolean() }).nullable(),
  answerClosures: z.array(jobEventSchema).max(2) });

export class OwnerEvidenceConflict extends Error {
  constructor() { super("Authenticated owner evidence does not match its saved command, actor, event or accepted answer"); this.name = "OwnerEvidenceConflict"; }
}
const conflict = () => new OwnerEvidenceConflict();

// Revocation controls new requests. A previously accepted command keeps its original actor.
const select = `SELECT c.owner_id AS "ownerId",c.job_id AS "jobId",c.command_id AS "commandId",c.device_id AS "deviceId",
  d.owner_id AS "deviceOwnerId",c.admission_sequence::float8 AS admission,c.payload,c.receipt,
  ARRAY(SELECT event FROM birbcrew_ts.job_events e WHERE e.owner_id=c.owner_id AND e.job_id=c.job_id
    AND e.event->'payload'->>'commandId'=c.command_id::text ORDER BY e.sequence LIMIT 2) AS "sourceEvents",
  applied.event AS "appliedEvent",
  CASE WHEN q.card_id IS NULL THEN NULL ELSE jsonb_build_object('body',q.body,'version',q.version,'episodeId',q.episode_id,
    'nativeCallId',q.native_call_id,'closed',q.closed_at IS NOT NULL) END AS card,
  ARRAY(SELECT event FROM birbcrew_ts.job_events e WHERE e.owner_id=c.owner_id AND e.job_id=c.job_id
    AND e.event->'payload'->>'kind'='card_closed' AND e.event->'payload'->>'cardId'=c.payload->>'cardId'
    AND e.event->'payload'->>'version'=c.payload->>'version' AND e.event->'payload'->>'resolution'='answered'
    ORDER BY e.sequence LIMIT 2) AS "answerClosures"
  FROM birbcrew_ts.job_commands c LEFT JOIN birbcrew_ts.devices d ON d.device_id=c.device_id
  LEFT JOIN birbcrew_ts.job_cards q ON q.owner_id=c.owner_id AND q.job_id=c.job_id AND q.card_id::text=c.payload->>'cardId'
  LEFT JOIN birbcrew_ts.job_events applied ON applied.owner_id=c.owner_id AND applied.job_id=c.job_id
    AND applied.sequence=(c.receipt->'outcome'->>'eventSequence')::bigint`;

/** One validator for real owner text. Question, model and repository text never become authority. */
export class JobOwnerEvidence {
  private validate(input: unknown, key: z.infer<typeof codingJobKey>) {
    const parsed = rowSchema.safeParse(codingJson.read(input));
    if (!parsed.success) throw conflict();
    const row = parsed.data, { receipt, payload, appliedEvent, card } = row, [source] = row.sourceEvents;
    if (row.ownerId !== key.ownerId || row.deviceOwnerId !== key.ownerId || row.jobId !== key.jobId ||
        receipt.deviceId !== row.deviceId || receipt.commandId !== row.commandId || receipt.jobId !== key.jobId ||
        receipt.admissionSequence !== row.admission || receipt.payloadDigest !== canonicalDigest(payload) || receipt.outcome.kind !== "applied" ||
        source.jobId !== key.jobId || source.provenance !== "owner" || source.payload.kind !== "message" ||
        source.payload.commandId !== row.commandId || source.payload.messageId !== row.commandId || source.payload.text !== payload.text ||
        appliedEvent.jobId !== key.jobId || appliedEvent.sequence !== receipt.outcome.eventSequence ||
        appliedEvent.provenance !== "system" || appliedEvent.payload.kind !== "state" || source.sequence >= appliedEvent.sequence) throw conflict();
    if (payload.kind === "create" && (payload.jobId !== key.jobId || payload.commandId !== row.commandId ||
        payload.memberId !== appliedEvent.payload.job.memberId)) throw conflict();
    if (payload.kind === "answer") {
      const [closed] = row.answerClosures;
      if (!card || !card.closed || card.body.cardId !== payload.cardId || card.version !== payload.version || card.body.version !== payload.version ||
          card.nativeCallId !== card.body.nativeCallId || row.answerClosures.length !== 1 || !closed || closed.jobId !== key.jobId ||
          closed.provenance !== "owner" || closed.payload.kind !== "card_closed" || closed.payload.cardId !== payload.cardId ||
          closed.payload.version !== payload.version || closed.payload.resolution !== "answered" ||
          closed.sequence <= source.sequence || closed.sequence >= appliedEvent.sequence) throw conflict();
    } else if (card || row.answerClosures.length) throw conflict();
    const fact = ownerTextFact.parse({ commandId: row.commandId, admissionSequence: row.admission, appliedSequence: receipt.outcome.eventSequence,
      sourceEventSequence: source.sequence, receiptDigest: canonicalDigest(receipt), kind: payload.kind, text: payload.text, textDigest: canonicalDigest(payload.text),
      cardId: card?.body.cardId ?? null, nativeCallId: card?.nativeCallId ?? null, question: card?.body.question ?? null });
    return { actor: { ownerId: row.ownerId, deviceId: row.deviceId }, jobId: row.jobId, payload, receipt, fact };
  }

  async episode(db: PoolClient, input: unknown) {
    const value = codingJobKey.extend({ episodeId: z.uuid(), ownerCommandIds: z.array(z.uuid()).max(256) }).parse(input);
    const { rows } = await db.query(`${select} WHERE c.owner_id=$1 AND c.job_id=$2 AND c.receipt->'outcome'->>'kind'='applied' AND (
      (c.command_id=ANY($3::uuid[]) AND c.payload->>'kind' IN ('create','message','answer')) OR
      (c.payload->>'kind'='answer' AND q.episode_id=$4))
      ORDER BY (c.receipt->'outcome'->>'eventSequence')::bigint,c.admission_sequence LIMIT 257`,
    [value.ownerId,value.jobId,value.ownerCommandIds,value.episodeId]);
    if (rows.length > 256) throw conflict();
    return rows.map(row => this.validate(row, value).fact);
  }

  async appliedPage(db: PoolClient, input: unknown) {
    const value = codingJobKey.extend({ after: integer.default(0), limit: z.int().min(1).max(100).default(100) }).parse(input);
    const { rows } = await db.query(`${select} WHERE c.owner_id=$1 AND c.job_id=$2 AND c.admission_sequence>$3
      AND c.receipt->'outcome'->>'kind'='applied' AND c.payload->>'kind' IN ('create','message','answer')
      ORDER BY c.admission_sequence LIMIT $4`, [value.ownerId,value.jobId,value.after,value.limit + 1]);
    const evidence = rows.slice(0,value.limit).map(row => this.validate(row,value));
    return { evidence, next: rows.length > value.limit ? evidence.at(-1)?.fact.admissionSequence ?? null : null };
  }

  async repositorySource(db: PoolClient, input: unknown) {
    const value = codingJobKey.extend({ repository: githubRepositorySchema }).parse(input);
    let after = 0;
    for (;;) {
      const page = await this.appliedPage(db, { ownerId: value.ownerId, jobId: value.jobId, after });
      for (const source of page.evidence) {
        const mention = ownerRepositoryMention({ repository: value.repository, text: source.fact.text });
        if (mention) return { ...source, repository: value.repository, mention };
      }
      if (page.next === null) return null;
      after = page.next;
    }
  }
}
