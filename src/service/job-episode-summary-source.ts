import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { parseCodingCheckpoint } from "./pi-coding-state.ts";
import { codingSummaryInput } from "./pi-coding-summary-state.ts";

// The episode owner supplies its sealed manifest. It remains reference data;
// the inference journal binds the full source without interpreting its prose.
const sourceFields = { kind: z.literal("episode_summary_source"), checkpoint: z.unknown().transform(parseCodingCheckpoint),
  manifest: z.json().refine(value => Buffer.byteLength(JSON.stringify(value)) <= 65536) };
export const codingSummarySource = z.discriminatedUnion("version", [z.strictObject({ ...sourceFields, version: z.literal(1) }),
  z.strictObject({ ...sourceFields, version: z.literal(2), facts: z.json().refine(value => Buffer.byteLength(JSON.stringify(value)) <= 8 * 1024 * 1024) }),
  z.strictObject({ ...sourceFields, version: z.literal(3), facts: z.json().refine(value => Buffer.byteLength(JSON.stringify(value)) <= 8 * 1024 * 1024) })]);

function excerpt(bytes: Buffer, edge: "head" | "tail", count: number) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let trim = 0; trim < 4; trim++) {
    try { return decoder.decode(edge === "head" ? bytes.subarray(0, count - trim) : bytes.subarray(bytes.length - count + trim)); }
    catch { /* Retry only a split UTF-8 character at the excerpt boundary. */ }
  }
  throw new Error("Invalid summary source encoding");
}

/** Persist this representation once with its request. Full source stays in its
 * immutable private artifact and the append-only job history. */
export function codingSummaryRequest(input: { sourceId: string; source: unknown; sessionId: string }) {
  const source = codingSummarySource.parse(input.source), encoded = JSON.stringify(source), bytes = Buffer.from(encoded);
  const checkpointBytes = Buffer.from(JSON.stringify(source.checkpoint));
  const sourceDigest = canonicalDigest(source);
  const referenceText = bytes.length <= 120000 ? encoded : JSON.stringify({ kind: "episode_summary_source_excerpt", version: 1,
    sourceId: input.sourceId, sourceDigest, originalBytes: bytes.length, truncated: true, manifest: source.manifest,
    excerptOf: "checkpoint", checkpointBytes: checkpointBytes.length, checkpointDigest: canonicalDigest(source.checkpoint),
    head: excerpt(checkpointBytes, "head", 16000), tail: excerpt(checkpointBytes, "tail", 8000),
    omitted: "The middle of the checkpoint is omitted; the complete manifest is included. Full source remains in the private source artifact and canonical job history." });
  return codingSummaryInput.parse({ jobId: source.checkpoint.jobId, episodeId: source.checkpoint.episodeId, sessionId: input.sessionId,
    sourceId: input.sourceId, sourceDigest, referenceText, model: source.checkpoint.model });
}
