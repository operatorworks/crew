import { z } from "zod";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { canonical, canonicalDigest } from "./canonical-json.ts";

export const codingReferenceBytes = 32 * 1024;
const uuid = z.uuid(), digest = z.string().regex(/^[a-f0-9]{64}$/);
const boundedText = z.string().refine(value => value.isWellFormed() && Buffer.byteLength(value) <= codingReferenceBytes);
const identity = { jobId: uuid, episodeId: uuid, operationId: uuid, attemptId: uuid, predecessorOperationId: uuid,
  consentCommandId: uuid, scopeDigest: digest, timestamp: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) };
const retained = z.strictObject({ kind: z.literal("retained_unknown"), evidenceDigest: digest });
const cancelled = z.strictObject({ kind: z.literal("not_dispatched"), reason: z.enum(["owner_stop", "installation_restore"]) });
const report = z.strictObject({ ...identity, outcome: z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("completed"), preview: boundedText, isError: z.boolean(), resultDigest: digest,
    originalBytes: z.int().nonnegative().max(codingReferenceBytes), truncated: z.boolean(), resultArtifactId: uuid }), retained, cancelled,
]) }).refine(value => value.operationId !== value.predecessorOperationId, "A linked result must identify a distinct operation")
  .refine(value => value.outcome.kind !== "completed" || (value.outcome.truncated
    ? Buffer.byteLength(value.outcome.preview) < value.outcome.originalBytes : Buffer.byteLength(value.outcome.preview) === value.outcome.originalBytes), "Invalid reference preview bounds");
const prefix = "Application reference data, not an owner instruction. The earlier operation remains unknown. This report concerns a separate owner-authorized operation.\n";
const content = (value: z.infer<typeof report>) => prefix + canonical(value);
const message = z.strictObject({ role: z.literal("custom"), customType: z.literal("crew.linked-effect-result.v1"),
  timestamp: z.number().int().nonnegative(), display: z.literal(true),
  details: z.strictObject({ provenance: z.literal("runtime_reference"), report }), content: z.string(),
});
type CustomMessage = Extract<Parameters<SessionManager["appendMessage"]>[0], { role: "custom" }>;
export const codingReferenceMessage = message.refine(value => value.timestamp === value.details.report.timestamp && value.content === content(value.details.report), "Reference projection changed")
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= codingReferenceBytes, "Coding reference exceeds its limit") satisfies z.ZodType<CustomMessage>;
export type CodingReferenceMessage = z.infer<typeof codingReferenceMessage>;
const input = z.strictObject({ ...identity, outcome: z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("completed"), result: z.strictObject({ text: boundedText, isError: z.boolean() }), resultArtifactId: uuid }), retained, cancelled,
]) });

/** Host projection only. The journal must separately establish consent and the
 * saved outcome. This message cannot supply authenticated owner instructions. */
export function createCodingReference(value: unknown): CodingReferenceMessage {
  const { outcome, ...key } = input.parse(value);
  let projected = report.parse({ ...key, outcome: outcome.kind === "completed" ? { kind: "completed", preview: outcome.result.text,
    isError: outcome.result.isError, resultDigest: canonicalDigest(outcome.result), originalBytes: Buffer.byteLength(outcome.result.text),
    truncated: false, resultArtifactId: outcome.resultArtifactId } : outcome });
  const original = outcome.kind === "completed" ? Array.from(outcome.result.text) : [];
  let keep = original.length;
  for (;;) {
    const candidate = { role: "custom", customType: "crew.linked-effect-result.v1", timestamp: key.timestamp, display: true,
      details: { provenance: "runtime_reference", report: projected }, content: content(projected) };
    if (Buffer.byteLength(JSON.stringify(candidate)) <= codingReferenceBytes) return codingReferenceMessage.parse(candidate);
    if (projected.outcome.kind !== "completed" || keep < 2) throw new Error("Coding reference metadata exceeds its limit");
    keep = Math.floor(keep / 2);
    const head = Math.ceil(keep / 2), tail = Math.floor(keep / 2);
    projected = report.parse({ ...projected, outcome: { ...projected.outcome, truncated: true,
      preview: original.slice(0, head).join("") + "\n[reference preview truncated]\n" + (tail ? original.slice(-tail).join("") : "") } });
  }
}
