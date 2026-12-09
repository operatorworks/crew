import type { PoolClient } from "pg";
import { z } from "zod";
import { episodeContext } from "./job-episode-state.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { parseCodingCheckpoint } from "./pi-coding-state.ts";
import { planCodingSettlement } from "./pi-coding-capacity.ts";
import { defaultInstructions } from "./pi-state.ts";

/** Every effect and card uses the same immutable effective model policy before
 * accepting a batch's promise to receive complete owner answers. */
export class JobCodingCapacity {
  async plan(db: PoolClient, input: { ownerId: string; jobId: string }, checkpoint: unknown) {
    const state = parseCodingCheckpoint(checkpoint);
    if (state.jobId !== input.jobId) throw new Error("Coding capacity job binding changed");
    if (!state.pending?.slots.some(slot => slot.toolName === "ask_owner")) return planCodingSettlement(state);
    const { rows: [row] } = await db.query("SELECT snapshot_id,body FROM birbcrew_ts.job_context_snapshots WHERE owner_id=$1 AND job_id=$2", [input.ownerId,input.jobId]);
    if (!row) return planCodingSettlement(state, { kind: "unqualified" });
    const context = episodeContext.parse(JSON.parse(z.string().max(2097152).parse(row.body)));
    if (canonicalDigest(context) !== row.snapshot_id || canonicalDigest(context.policy.model) !== canonicalDigest(state.model)) throw new Error("Coding capacity context binding changed");
    return planCodingSettlement(state, { kind: "qualified", instructions: context.instructions ?? defaultInstructions,
      model: { contextWindow: context.policy.contextWindow, maxTokens: context.policy.maxTokens,
        inputLimits: context.policy.maxRequestBytes === null ? undefined : { maxRequestBytes: context.policy.maxRequestBytes } } });
  }
}
