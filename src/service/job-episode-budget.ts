import type { PoolClient } from "pg";
import { z } from "zod";
import { JobStore } from "./job-store.ts";
import { codingJson } from "./coding-json.ts";
import { parseCodingCheckpoint, CodingCapacityError } from "./pi-coding-state.ts";
import { maximumCodingOwnerAnswers } from "./pi-coding-capacity.ts";

export const codingEpisodeAdmissionLimit = 31;
const key = z.strictObject({ ownerId: z.string().min(1).max(256), jobId: z.uuid() });
const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** Count canonical admission facts, never an event watermark. An offered
 * question reserves its possible answer, including while the card is open.
 * Model admission leaves room for every answer a byte-admitted batch can offer. */
export class JobEpisodeBudget {
  private readonly jobs = new JobStore();
  async read(db: PoolClient, input: unknown) {
    const value = key.parse(input), job = await this.jobs.get(db, value.ownerId, value.jobId, true);
    const { rows: [row] } = await db.query(`SELECT checkpoint,
      (SELECT count(*)::float8 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3
        AND purpose->>'kind'='coding' AND (state->>'kind' IN ('started','completed','rejected','input_rejected','watch_rejected') OR
          (state->>'kind'='abandoned' AND state->>'wasStarted'='true'))) AS models,
      (SELECT count(*)::float8 FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3 AND body->>'kind'='question') AS answers
      FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3`, [value.ownerId,value.jobId,job.activeEpisode]);
    if (!row) throw new Error("Active coding episode is missing");
    const ownerAdmissions = row.checkpoint === null ? 0 : parseCodingCheckpoint(codingJson.read(row.checkpoint)).ownerReceipts.length;
    const modelAdmissions = count.parse(row.models), answerAdmissions = count.parse(row.answers), used = ownerAdmissions + modelAdmissions + answerAdmissions;
    return { episodeId: job.activeEpisode, ownerAdmissions, modelAdmissions, answerAdmissions, used,
      ownerFits: used + 1 <= codingEpisodeAdmissionLimit,
      modelFits: used + 1 + maximumCodingOwnerAnswers <= codingEpisodeAdmissionLimit };
  }
  async admitOwner(db: PoolClient, input: unknown) {
    const saved = await this.read(db, input); if (!saved.ownerFits) throw new CodingCapacityError(); return saved;
  }
  async admitModel(db: PoolClient, input: unknown) {
    const saved = await this.read(db, input); if (!saved.modelFits) throw new CodingCapacityError(); return saved;
  }
}
