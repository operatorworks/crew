import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Pool } from "pg";
import { qualifiedModelSchema } from "@birbcrew/client/contract";
import { nativeDatabase, enrolled } from "./native-fixtures.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { JobCommands } from "../../src/service/job-commands.ts";
import { JobPublication } from "../../src/service/job-publication.ts";
import { JobWatch } from "../../src/service/job-watch.ts";
import { jobWatchRegistration } from "../../src/service/job-watch-contract.ts";
import { jobWatchCollection } from "../../src/service/job-github-watch-contract.ts";
import { goProfileIdentity, qualifiedGoDescriptor } from "../../src/service/go-models.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";

const watchDueColumns = { coalesce: "coalesce_due_at", retry: "retry_due_at", budget_reset: "budget_reset_at", poll: "next_poll_at" } as const;
export type WatchDueKind = keyof typeof watchDueColumns;
export async function markWatchDue(pool: Pick<Pool, "query">, watchId: string, kind: WatchDueKind = "coalesce") {
  await pool.query(`UPDATE birbcrew_ts.job_watches SET ${watchDueColumns[kind]}=clock_timestamp()-interval '1 second' WHERE watch_id=$1`, [watchId]);
}

/** Seed an open PR watch with one applied repair_dispatch read and one queued
 * repair cycle for a job that already has a durable repository binding. */
export async function seedOpenWatchWithQueuedCycle(
  pool: Pick<Pool, "query">,
  opts: {
    ownerId: string;
    jobId: string;
    repository: { host: "github.com"; owner: string; name: string };
    authorizationDigest: string;
    repositoryId?: number;
    pullId?: number;
    pullNumber?: number;
    nodeId?: string;
    headSha?: string;
  },
) {
  const watchId = randomUUID(), readId = randomUUID(), cycleId = randomUUID();
  const repositoryId = opts.repositoryId ?? 2, pullId = opts.pullId ?? 4321, pullNumber = opts.pullNumber ?? 17;
  const nodeId = opts.nodeId ?? "PR_prior", headSha = opts.headSha ?? "a".repeat(40);
  const registration = jobWatchRegistration.parse({
    ownerId: opts.ownerId, jobId: opts.jobId, bindingRevision: 1, authorizationDigest: opts.authorizationDigest,
    binding: { repository: opts.repository, jobId: opts.jobId, head: `codex/crew-${opts.jobId}`, base: "main", registration: { id: pullId, number: pullNumber, nodeId, repositoryId } },
    publication: {
      producer: { ownerId: opts.ownerId, jobId: opts.jobId, generation: 1, backend: "broker", operationId: randomUUID(), attemptId: randomUUID(), inputDigest: "1".repeat(64), preparedDigest: "2".repeat(64) },
      completionDigest: "3".repeat(64), retirementDigest: "4".repeat(64), planDigest: "5".repeat(64),
      identity: { id: pullId, number: pullNumber, nodeId, repositoryId },
    },
  });
  await pool.query(`INSERT INTO birbcrew_ts.job_watches(owner_id,job_id,watch_id,binding_revision,registration,registration_digest,head_sha)
    VALUES($1,$2,$3,1,$4,$5,$6)`,
    [opts.ownerId, opts.jobId, watchId, codingJson.stringify(registration), canonicalDigest(registration), headSha]);
  const req = { binding: registration.binding, cacheDigest: canonicalDigest({ bindingDigest: canonicalDigest(registration.binding), updatedThrough: null, pages: [] }) };
  await pool.query(`INSERT INTO birbcrew_ts.job_watch_reads(watch_id,read_id,sequence,purpose,state,request,request_digest,completed_at,head_sha,remote_lifecycle)
    VALUES($1,$2,1,'repair_dispatch','applied',$3,$4,clock_timestamp(),$5,'open')`,
    [watchId, readId, codingJson.stringify(req), canonicalDigest(req), headSha]);
  await pool.query(`INSERT INTO birbcrew_ts.job_watch_cycles(watch_id,cycle_id,cause_kind,cause_key,read_id,head_sha,state)
    VALUES($1,$2,'observation',$3,$4,$5,'queued')`,
    [watchId, cycleId, `observation:${readId}`, readId, headSha]);
  await pool.query("UPDATE birbcrew_ts.job_watches SET active_cycle_id=$2 WHERE watch_id=$1", [watchId, cycleId]);
  return { watchId, readId, cycleId, registration };
}

/** Real SQL/control transitions, controlled acknowledged-publication reference
 * and read results. This fixture does not prove physical read authority. The
 * metadata journey separately exercises production registration provenance. */
export async function watchFixture(t:TestContext) {
  const f=await nativeDatabase(t),actor=await enrolled(f.auth),jobs=new JobStore(),commands=new JobCommands(),watch=new JobWatch();
  const profile=goProfileIdentity("watch-fixture","glm-5.3"),member=await f.store.spawn({ownerId:actor.ownerId,requestId:randomUUID(),engine:"pi",profile});
  const key={ownerId:actor.ownerId,jobId:randomUUID()},commandId=randomUUID(),repository={host:"github.com",owner:"crew-fixture",name:"repository"};
  await f.auth.within(actor.header,(db,device)=>jobs.create(db,device,member.memberId,{jobId:key.jobId,commandId,title:"Watch fixture",text:"Work on crew-fixture/repository"}));
  await f.store.transaction(async db=>{
    await commands.initialize(db,key,{api:"fixture",provider:"fixture",id:"fixture"});
    await commands.applyMessage(db,{...key,commandId});
  });
  const bound=await f.store.transaction(db=>new JobPublication().prepareRepository(db,{...key,repository,transport:"ssh"}));
  assert.equal(bound.kind,"bound");if(bound.kind!=="bound")assert.fail();
  const watchId=randomUUID(),target={...key,generation:1,backend:"broker",operationId:randomUUID(),attemptId:randomUUID(),inputDigest:"1".repeat(64),preparedDigest:"2".repeat(64)};
  const registration=jobWatchRegistration.parse({...key,bindingRevision:1,authorizationDigest:bound.binding.scopeDigest,
    binding:{repository,jobId:key.jobId,head:`codex/crew-${key.jobId}`,base:"main",registration:{id:4321,number:17,nodeId:"PR_sql_watch",repositoryId:99}},
    publication:{producer:target,completionDigest:"3".repeat(64),retirementDigest:"4".repeat(64),planDigest:"5".repeat(64),identity:{id:4321,number:17,nodeId:"PR_sql_watch",repositoryId:99}}});
  const model=qualifiedModelSchema.parse({profileId:profile,engine:"pi",provider:"opencode-go",modelId:"glm-5.3",descriptorDigest:qualifiedGoDescriptor("glm-5.3").digest,
    protocol:"openai-completions",checkedAt:new Date().toISOString(),readiness:"ready"});
  await f.store.transaction(async db=>{
    await db.query("INSERT INTO birbcrew_ts.model_readiness(profile_id,descriptor) VALUES($1,$2)",[profile,JSON.stringify(model)]);
    await db.query(`INSERT INTO birbcrew_ts.job_watches(owner_id,job_id,watch_id,binding_revision,registration,registration_digest)
      VALUES($1,$2,$3,1,$4,$5)`,[key.ownerId,key.jobId,watchId,codingJson.stringify(registration),canonicalDigest(registration)]);
    const job=await jobs.get(db,key.ownerId,key.jobId);await jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,execution:job.execution,work:"watching_pr"});
  });
  const watchKey={...key,watchId},head="a".repeat(40),timestamp="2026-12-03T00:00:00Z",name="crew-fixture/repository",repo={id:99,full_name:name};
  const collection=jobWatchCollection.parse({cache:{bindingDigest:canonicalDigest(registration.binding),updatedThrough:null,pages:[]},pollIntervalMs:0,
    feeds:{pull:{id:4321,number:17,node_id:"PR_sql_watch",state:"open",draft:true,title:"Exact title",body:"Untrusted PR description",user:{id:1,login:"agent"},
      head:{ref:registration.binding.head,sha:head,repo},base:{ref:"main",sha:"b".repeat(40),repo},html_url:`https://github.com/${name}/pull/17`,created_at:timestamp,updated_at:timestamp,merged_at:null},
    reviews:[{id:10,user:{id:2,login:"owner"},body:"Untrusted owner-authored review\u0001",state:"CHANGES_REQUESTED",submitted_at:timestamp,commit_id:head,
      html_url:`https://github.com/${name}/pull/17#pullrequestreview-10`,pull_request_url:`https://api.github.com/repos/${name}/pulls/17`}],inline:[],conversation:[],
    checks:[{id:20,name:"CI",head_sha:head,url:`https://api.github.com/repos/${name}/check-runs/20`,html_url:`https://github.com/${name}/actions/runs/20`,app:{id:3},status:"completed",conclusion:"failure",
      started_at:timestamp,completed_at:timestamp,output:{title:"Failed",summary:"Untrusted CI reference",text:null}}],statuses:[]}});
  async function record(value=collection,purpose:"poll"|"repair_dispatch"="repair_dispatch") {
    const result=await f.store.transaction(db=>watch.reserveRead(db,{...watchKey,purpose}));assert.equal(result.kind,"reserved");if(result.kind!=="reserved")assert.fail();
    await f.store.transaction(db=>watch.recordRead(db,{...watchKey,readId:result.read.readId,collection:value}));return result.read;
  }
  async function due(kind: WatchDueKind = "coalesce") {
    await markWatchDue(f.pool, watchId, kind);
  }
  async function control(kind:"pause"|"resume"|"stop") {
    const commandId=randomUUID();await f.auth.within(actor.header,(db,device)=>jobs.admit(db,device,key.jobId,{commandId,action:{kind}}));
    await f.store.transaction(db=>commands.applyControl(db,{...key,commandId}));
  }
  return {...f,actor,jobs,commands,watch,key:watchKey,registration,collection,profile,record,due,control};
}
