import assert from "node:assert/strict";
import type { modelFixture } from "./job-model-fixtures.ts";
import { JobEpisodes } from "../../src/service/job-episodes.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { WatchModelRefused } from "../../src/service/job-watch-limit.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { parseCodingCheckpoint } from "../../src/service/pi-coding-state.ts";
import { runCodingPiSegment } from "../../src/service/pi-coding.ts";
import type { JobExecution } from "../../src/service/job-executions.ts";

type Fixture=Awaited<ReturnType<typeof modelFixture>>;
export type NativeFixtureScope=Pick<JobExecution,"ownerId"|"jobId"|"generation"|"workerId">;

/** Actual Native SDK and SQL, with the source fixture's controlled termination
 * witness. A watched invocation always charges its actual input before dispatch. */
export async function advanceNativeFixture(input:{f:Fixture;scope:NativeFixtureScope}){
  const {f,scope}=input,key={ownerId:scope.ownerId,jobId:scope.jobId};
  const execution=await f.store.transaction(db=>f.executions.get(db,key));
  assert.equal(execution?.generation,scope.generation);assert.equal(execution?.workerId,scope.workerId);assert.equal(execution?.state.kind,"active");
  const episodeId=(await f.store.transaction(db=>f.jobs.get(db,key.ownerId,key.jobId))).activeEpisode;
  await f.store.transaction(db=>new JobEpisodes().pinProfile(db,key,f.profile));
  const segment=await f.store.transaction(db=>f.models.reserve(db,{...scope,episodeId})),target={...scope,segmentId:segment.segmentId};
  assert.equal((await f.store.transaction(db=>f.models.claimStart(db,target))).kind,"start");
  const {rows:[episode]}=await f.pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,episodeId]);
  const termination={...f.proof,workerId:scope.workerId};
  try{
    const next=await runCodingPiSegment({checkpoint:parseCodingCheckpoint(codingJson.read(episode.checkpoint)),segmentId:segment.segmentId,
      signal:AbortSignal.timeout(10000),onCodingInput:budget=>f.store.transaction(db=>new JobWatch().requireModelInput(db,{...scope,segmentId:segment.segmentId,budget}))},f.profile);
    await f.store.transaction(db=>f.models.complete(db,{...target,checkpoint:next.checkpoint,text:next.text,usage:next.usage,termination}));
    return {next,episodeId};
  }catch(error){
    if(error instanceof WatchModelRefused)await f.store.transaction(db=>f.models.refuseWatchInput(db,{...target,...error.refusal,termination}));
    throw error;
  }
}
