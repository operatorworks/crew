import { jobWatchBudgetResult } from "./job-watch-budget-contract.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { githubRepositorySchema,jobCardSchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { JobStore, jobRestoreQuarantined } from "./job-store.ts";
import { enqueueJobNotification } from "./job-notifications.ts";
import { OperationRefused } from "./job-operations.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { githubPullBinding, githubRepositoryName } from "./job-github-contract.ts";
import { watchFeedback,jobWatchFeedbackSource, type JobWatchFeedback } from "./job-watch-feedback.ts";
import { JobWatchResolutions } from "./job-watch-resolutions.ts";
import { jobWatchCollection, jobWatchReadFailure } from "./job-github-watch-contract.ts";
import { jobWatchKey, jobWatchRegistration, jobWatchRecord, jobWatchRead, jobWatchReadDescriptor, jobWatchCycle, jobWatchCycleCompletion,
  jobWatchPolicy, type JobWatchRecord } from "./job-watch-contract.ts";
import { brokerWatchTarget } from "./job-watch-broker-contract.ts";
import { codingContextEvidence } from "./pi-coding-context.ts";
import { WatchModelRefused,watchModelRefusal } from "./job-watch-limit.ts";
import { appendCodingWatchReference,parseCodingCheckpoint,settleCodingTool,CodingCapacityError } from "./pi-coding-state.ts";
import { createCodingWatchReference,CodingWatchReferenceTooLarge } from "./pi-coding-watch-reference.ts";
import { repositoryApprovalWaits } from "./job-approval-waits.ts";

const watchColumns = `owner_id AS "ownerId",job_id AS "jobId",watch_id AS "watchId",registration,lifecycle,mode,
  revision::float8 AS revision,read_sequence::float8 AS "readSequence",active_read_id AS "activeReadId",active_cycle_id AS "activeCycleId",owner_batch_command_id AS "ownerBatchCommandId",
  head_sha AS "headSha",cache,observation_digest AS "observationDigest",next_poll_at AS "nextPollAt",last_success_at AS "lastSuccessAt",
  unchanged_count AS "unchangedCount",error_count AS "errorCount",last_error AS "lastError",last_error_at AS "lastErrorAt",
  coalesce_due_at AS "coalesceDueAt",retry_due_at AS "retryDueAt",budget_reset_at AS "budgetResetAt"`;
const readColumns = `watch_id AS "watchId",read_id AS "readId",sequence::float8 AS sequence,purpose,request,request_digest AS "requestDigest",
  state,observation_digest AS "observationDigest",head_sha AS "headSha",remote_lifecycle AS "remoteLifecycle",completed_at AS "completedAt"`;
const cycleColumns = `watch_id AS "watchId",cycle_id AS "cycleId",cause_kind AS "causeKind",cause_key AS "causeKey",read_id AS "readId",
  head_sha AS "headSha",state,stop_reason AS "stopReason",consumed_at AS "consumedAt",deadline,max_tokens AS "maxTokens",max_tools AS "maxTools",
  reserved_tokens AS "reservedTokens",reserved_tools AS "reservedTools",push_operation_id AS "pushOperationId",finished_at AS "finishedAt"`;
const conflict = () => new OperationRefused("operation_conflict");
const iso = (value: unknown) => value === null ? null : z.date().parse(value).toISOString();
function watchRow(row: Record<string, unknown>) {
  return jobWatchRecord.parse({ ...row, registration: codingJson.read(row.registration), cache: codingJson.read(row.cache),
    nextPollAt: iso(row.nextPollAt), lastSuccessAt: iso(row.lastSuccessAt), lastErrorAt:iso(row.lastErrorAt),coalesceDueAt: iso(row.coalesceDueAt),
    retryDueAt: iso(row.retryDueAt), budgetResetAt: iso(row.budgetResetAt) });
}
function family(finding: JobWatchFeedback) {
  const source = finding.source;
  return canonicalDigest(source.feed === "check" ? { feed: source.feed, app: source.value.app.id, name: source.value.name } :
    source.feed === "status" ? { feed: source.feed, context: source.value.context } : { feed: source.feed, id: source.value.id });
}

/** SQL owns watch scheduling and repair admission. These methods run in the
 * caller's transaction; no method loads credentials, acquires execution, or
 * calls a model. The supervised read boundary supplies completed collections. */
export class JobWatch {
  private readonly jobs = new JobStore();
  private async lock(db: PoolClient, input: unknown) {
    const key = jobWatchKey.parse(input), job = await this.jobs.get(db, key.ownerId, key.jobId, true);
    const { rows: [row] } = await db.query<Record<string, unknown>>(`SELECT ${watchColumns} FROM birbcrew_ts.job_watches
      WHERE owner_id=$1 AND job_id=$2 AND watch_id=$3 FOR UPDATE`, [key.ownerId, key.jobId, key.watchId]);
    if (!row) throw conflict();
    const { rows: [clock] } = await db.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    return { key, job, watch: watchRow(row), now: clock.now };
  }
  private async wake(db: PoolClient, watch: Pick<JobWatchRecord, "ownerId" | "jobId" | "watchId">) {
    await db.query(`WITH changed AS (UPDATE birbcrew_ts.job_watches SET revision=revision+1 WHERE watch_id=$3 RETURNING revision)
      INSERT INTO birbcrew_ts.job_watch_wakeups(owner_id,job_id,watch_id,revision) SELECT $1,$2,$3,revision FROM changed
      ON CONFLICT(watch_id) DO UPDATE SET revision=excluded.revision`, [watch.ownerId, watch.jobId, watch.watchId]);
    await this.jobs.observe(db,watch.ownerId,watch.jobId);
  }
  async get(db: PoolClient, input: unknown) { return (await this.lock(db, input)).watch; }
  async queueOwnerBatch(db:PoolClient,input:unknown){
    const {commandId,...key}=codingJobKey.extend({commandId:z.uuid()}).parse(input);
    await this.jobs.get(db,key.ownerId,key.jobId,true);
    const {rows:[row]}=await db.query<{watchId:string}>(`SELECT watch_id AS "watchId" FROM birbcrew_ts.job_watches
      WHERE owner_id=$1 AND job_id=$2 AND lifecycle='open' FOR UPDATE`,[key.ownerId,key.jobId]);
    if(!row)return;
    const watch=await this.get(db,{...key,watchId:row.watchId});if(!await this.currentBinding(db,watch))return;
    await db.query("UPDATE birbcrew_ts.job_watches SET owner_batch_command_id=$2 WHERE watch_id=$1",[watch.watchId,commandId]);
    await this.wake(db,watch);
  }
  async pendingOwnerBatch(db:PoolClient,input:unknown){
    const key=codingJobKey.parse(input);await this.jobs.get(db,key.ownerId,key.jobId,true);
    const {rows:[row]}=await db.query<{watchId:string}>(`SELECT watch_id AS "watchId" FROM birbcrew_ts.job_watches
      WHERE owner_id=$1 AND job_id=$2 AND lifecycle='open' AND owner_batch_command_id IS NOT NULL AND active_cycle_id IS NULL`,[key.ownerId,key.jobId]);
    return row!==undefined && this.currentBinding(db,await this.get(db,{...key,watchId:row.watchId}));
  }
  private async ownerBatch(db:PoolClient,watch:JobWatchRecord){
    if(watch.ownerBatchCommandId===null)return null;
    const {rows:[row]}=await db.query<{at:string}>(`SELECT event.event->>'at' AS at FROM birbcrew_ts.job_commands command
      JOIN birbcrew_ts.job_events event ON event.owner_id=command.owner_id AND event.job_id=command.job_id
        AND event.sequence=(command.receipt->'outcome'->>'eventSequence')::bigint
      WHERE command.owner_id=$1 AND command.job_id=$2 AND command.command_id=$3 AND command.payload->>'kind'='message'
        AND command.receipt->'outcome'->>'kind'='applied'`,[watch.ownerId,watch.jobId,watch.ownerBatchCommandId]);
    if(!row)throw conflict();
    return {commandId:watch.ownerBatchCommandId,at:z.iso.datetime().parse(row.at)};
  }
  async currentCycle(db:PoolClient,input:unknown){
    const key=codingJobKey.parse(input);await this.jobs.get(db,key.ownerId,key.jobId,true);
    const {rows:[row]}=await db.query<{watchId:string;cycleId:string}>(`SELECT watch_id AS "watchId",active_cycle_id AS "cycleId"
      FROM birbcrew_ts.job_watches WHERE owner_id=$1 AND job_id=$2 AND active_cycle_id IS NOT NULL ORDER BY created_at,watch_id LIMIT 1 FOR UPDATE`,[key.ownerId,key.jobId]);
    if(!row)return null;
    const watchKey={...key,watchId:row.watchId};
    return {watch:await this.get(db,watchKey),cycle:await this.cycle(db,{...watchKey,cycleId:row.cycleId})};
  }
  async beginCycle(db:PoolClient,input:unknown){
    const key=codingJobKey.parse(input),current=await this.currentCycle(db,key);if(!current)return {kind:"absent" as const};
    const {watch,cycle}=current,watchKey={...key,watchId:watch.watchId};
    if(watch.lifecycle!=="open" || !["queued","running"].includes(cycle.state) || cycle.headSha!==watch.headSha ||
      !await this.currentBinding(db,watch) || !await this.eligible(db,watchKey,false) ||
      (await db.query("SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind'<>'released' LIMIT 1",[key.jobId])).rowCount)return {kind:"held" as const};
    const {rows:[fresh]}=await db.query<{fresh:boolean;expired:boolean;readDue:boolean}>(`SELECT $2::timestamptz<=clock_timestamp() AS expired,
      ($4::int=0 OR $5::timestamptz<=clock_timestamp()) AS "readDue",EXISTS(
      SELECT 1 FROM birbcrew_ts.job_watch_reads r JOIN birbcrew_ts.job_watch_read_claims claim ON claim.read_id=r.read_id
      WHERE r.watch_id=$1 AND r.purpose='repair_dispatch' AND r.state='applied' AND r.head_sha=$3
        AND r.completed_at>=clock_timestamp()-interval '60 seconds' AND claim.retired_at IS NOT NULL
        AND claim.instance_id=(SELECT instance_id FROM birbcrew_ts.recovery_control WHERE singleton)) AS fresh`,
      [watch.watchId,cycle.deadline,cycle.headSha,watch.errorCount,watch.nextPollAt]);
    if(fresh.expired)return {kind:"expired" as const};
    if(!fresh.fresh){
      if(fresh.readDue){await this.reserveRead(db,{...watchKey,purpose:"repair_dispatch"});await this.wake(db,watch);}
      return {kind:"fresh_read_required" as const};
    }
    const job=await this.jobs.get(db,key.ownerId,key.jobId,true);
    const {rows:[episode]}=await db.query("SELECT checkpoint,rollover->>'kind' AS phase FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode]);
    const checkpoint=parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    if(checkpoint.pending?.slots.some(slot=>slot.kind==="proposed"))return {kind:"held" as const};
    if(episode.phase!=="open"){
      // Summary sources seal this checkpoint. The current cycle's feedback is
      // appended in the successor only after accepted summary activation.
      await db.query("UPDATE birbcrew_ts.job_watch_cycles SET state='running' WHERE cycle_id=$1",[cycle.cycleId]);
      if(job.work!=="implementing")await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,execution:job.execution,work:"implementing"});
      return {kind:"cycle" as const,watchId:watch.watchId,cycle:await this.cycle(db,{...watchKey,cycleId:cycle.cycleId})};
    }
    const {rows:findings}=await db.query<{keyDigest:string;source:unknown}>(`SELECT f.key_digest AS "keyDigest",f.source FROM birbcrew_ts.job_watch_cycle_findings membership
      JOIN birbcrew_ts.job_watch_findings f ON f.watch_id=membership.watch_id AND f.key_digest=membership.key_digest
      WHERE membership.watch_id=$1 AND membership.cycle_id=$2 ORDER BY f.first_seen_at,f.key_digest LIMIT $3`,[watch.watchId,cycle.cycleId,jobWatchPolicy.findingsPerCycle]);
    let next:ReturnType<typeof parseCodingCheckpoint>;
    try{
      const reference=createCodingWatchReference({jobId:key.jobId,episodeId:job.activeEpisode,watchId:watch.watchId,cycleId:cycle.cycleId,headSha:cycle.headSha,
        deadline:cycle.deadline,timestamp:Date.parse(cycle.consumedAt),findings:findings.map(finding=>({keyDigest:finding.keyDigest,source:jobWatchFeedbackSource.parse(codingJson.read(finding.source))}))});
      next=appendCodingWatchReference(checkpoint,reference);
    }catch(error){
      if(!(error instanceof CodingWatchReferenceTooLarge) && !(error instanceof CodingCapacityError))throw error;
      await this.finish(db,{...watchKey,cycleId:cycle.cycleId,completion:{outcome:"token_limit"}});
      await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,execution:job.execution,work:"watching_pr"});
      return {kind:"input_limited" as const};
    }
    await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode,codingJson.stringify(next)]);
    await db.query("UPDATE birbcrew_ts.job_watch_cycles SET state='running' WHERE cycle_id=$1",[cycle.cycleId]);
    if(job.work!=="implementing")await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,execution:job.execution,work:"implementing"});
    return {kind:"cycle" as const,watchId:watch.watchId,cycle:await this.cycle(db,{...watchKey,cycleId:cycle.cycleId})};
  }
  private target(watch:JobWatchRecord,read:Pick<z.infer<typeof jobWatchRead>,"readId"|"sequence"|"requestDigest">){
    return brokerWatchTarget.parse({ownerId:watch.ownerId,jobId:watch.jobId,watchId:watch.watchId,
      readId:read.readId,sequence:read.sequence,requestDigest:read.requestDigest,registrationDigest:canonicalDigest(watch.registration)});
  }
  async retirementTargets(db:PoolClient,input:unknown){
    const {watch}=await this.lock(db,input);
    const {rows}=await db.query<{readId:string;sequence:number;requestDigest:string}>(`SELECT read_id AS "readId",sequence::float8 AS sequence,request_digest AS "requestDigest"
      FROM birbcrew_ts.job_watch_reads WHERE watch_id=$1 AND state<>'reserved' AND retirement_digest IS NULL ORDER BY sequence LIMIT 4`,[watch.watchId]);
    return rows.map(row=>this.target(watch,row));
  }
  /** Private maintenance control. A claimed read retains its existing timeout;
   * an unclaimed reservation cannot gain launch authority after this commit. */
  async interruptUnclaimedForMaintenance(db:PoolClient,input:unknown){
    const {target,holdId}=z.strictObject({target:brokerWatchTarget,holdId:z.uuid()}).parse(input);
    const key={ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId},{watch}=await this.lock(db,key);
    if(!(await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' AND hold_id=$1 FOR SHARE",[holdId])).rowCount)throw conflict();
    const read=await this.read(db,{...key,readId:target.readId});
    if(canonicalDigest(this.target(watch,read))!==canonicalDigest(target))throw conflict();
    if(read.state==="discarded")return {kind:"discarded" as const,target};
    if(read.state!=="reserved")return {kind:"settled" as const,target};
    if((await db.query("SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE read_id=$1",[read.readId])).rowCount)
      return {kind:"claimed" as const,target};
    if(watch.activeReadId!==read.readId)throw conflict();
    await db.query("UPDATE birbcrew_ts.job_watch_reads SET state='discarded',completed_at=clock_timestamp(),maintenance_hold_id=$2 WHERE read_id=$1",[read.readId,holdId]);
    await db.query("UPDATE birbcrew_ts.job_watches SET active_read_id=NULL WHERE watch_id=$1",[watch.watchId]);
    await this.wake(db,watch);
    return {kind:"interrupted" as const,target};
  }
  async acknowledgeRetirement(db:PoolClient,input:unknown){
    const {target,certificateDigest}=z.strictObject({target:brokerWatchTarget,certificateDigest:z.string().regex(/^[a-f0-9]{64}$/)}).parse(input);
    const key={ownerId:target.ownerId,jobId:target.jobId,watchId:target.watchId}, {watch}=await this.lock(db,key);
    const read=await this.read(db,{...key,readId:target.readId});
    if(read.state==="reserved" || canonicalDigest(this.target(watch,read))!==canonicalDigest(target))throw conflict();
    const result=await db.query(`UPDATE birbcrew_ts.job_watch_reads SET retirement_digest=$2
      WHERE read_id=$1 AND (retirement_digest IS NULL OR retirement_digest=$2)`,[target.readId,certificateDigest]);
    if(result.rowCount!==1)throw conflict();
  }
  async schedule(db:PoolClient,input:unknown){
    const {key,watch,job,now}=await this.lock(db,input);
    if(job.desired==="stopped" || watch.lifecycle!=="open"){
      await this.cancelCycles(db,watch);
      await db.query(`UPDATE birbcrew_ts.job_watch_reads SET state='discarded',completed_at=clock_timestamp()
        WHERE watch_id=$1 AND state='reserved'`,[watch.watchId]);
      await db.query(`UPDATE birbcrew_ts.job_watches SET lifecycle=CASE WHEN lifecycle='open' THEN 'stopped' ELSE lifecycle END,active_read_id=NULL,
        coalesce_due_at=NULL,retry_due_at=NULL,budget_reset_at=NULL WHERE watch_id=$1`,[watch.watchId]);
      if(watch.lifecycle==="open" || watch.activeReadId!==null || watch.coalesceDueAt!==null || watch.retryDueAt!==null || watch.budgetResetAt!==null)await this.wake(db,watch);
      return {watch:await this.get(db,key),purpose:"poll" as const,at:now.toISOString(),terminal:true};
    }
    const owner=await this.ownerBatch(db,watch);
    const eligible=watch.lifecycle==="open" && watch.activeCycleId===null && await this.currentBinding(db,watch) && await this.eligible(db,key,owner===null);
    const causes=eligible?[owner?.at??null,watch.coalesceDueAt,watch.retryDueAt,watch.budgetResetAt].filter(value=>value!==null):[];
    const repair=causes.some(value=>Date.parse(value)<=now.getTime());
    const at=new Date(Math.min(Date.parse(watch.nextPollAt),...causes.map(value=>Date.parse(value)))).toISOString();
    return {watch,purpose:repair?"repair_dispatch" as const:"poll" as const,at,terminal:watch.lifecycle!=="open"};
  }
  async admitLatestRead(db:PoolClient,input:unknown){
    const {key}=await this.lock(db,input);
    const {rows:[row]}=await db.query<{readId:string}>(`SELECT r.read_id AS "readId" FROM birbcrew_ts.job_watch_reads r
      WHERE r.watch_id=$1 AND r.purpose='repair_dispatch' AND r.state='applied' AND r.retirement_digest IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_read_claims claim WHERE claim.read_id=r.read_id
          AND claim.instance_id<>(SELECT instance_id FROM birbcrew_ts.recovery_control WHERE singleton))
        AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.recovery_runs rr, jsonb_object_keys(rr.accepted_restores) AS k
          WHERE r.retirement_digest = encode(sha256(convert_to('restore-fenced-watch-read:' || k || ':' || r.read_id::text, 'UTF8')), 'hex'))
        AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_cycles c WHERE c.watch_id=r.watch_id AND c.read_id=r.read_id)
      ORDER BY r.sequence DESC LIMIT 1`,[key.watchId]);
    return row?this.admit(db,{...key,readId:row.readId}):{kind:"fresh_read_required" as const};
  }
  private async currentBinding(db: PoolClient, watch: JobWatchRecord) {
    const {rows:[row]}=await db.query<{revision:string;record:unknown}>(`SELECT revision,record FROM birbcrew_ts.job_repository_bindings
      WHERE owner_id=$1 AND job_id=$2 ORDER BY revision DESC LIMIT 1`,[watch.ownerId,watch.jobId]);
    const record=z.object({scopeDigest:z.string(),repository:githubRepositorySchema}).safeParse(row?.record);
    return row!==undefined && Number(row.revision)===watch.registration.bindingRevision && record.success &&
      record.data.scopeDigest===watch.registration.authorizationDigest && canonicalDigest(record.data.repository)===canonicalDigest(watch.registration.binding.repository);
  }
  async register(db: PoolClient, input: unknown) {
    const key = codingJobKey.parse(input);
    if (await jobRestoreQuarantined(db, key.jobId)) return null;
    const { rows: [row] } = await db.query<{ registration: unknown }>("SELECT birbcrew_ts.job_watch_registration($1,$2) AS registration", [key.ownerId, key.jobId]);
    if (row.registration === null) return null;
    const registration = jobWatchRegistration.parse(row.registration), registrationDigest = canonicalDigest(registration);
    const { rows: [prior] } = await db.query<{ watch_id: string; registration_digest: string }>(`SELECT watch_id,registration_digest FROM birbcrew_ts.job_watches
      WHERE owner_id=$1 AND job_id=$2 AND binding_revision=$3 FOR UPDATE`, [key.ownerId, key.jobId, registration.bindingRevision]);
    if (prior) {
      if (prior.registration_digest !== registrationDigest) throw conflict();
      return this.get(db, { ...key, watchId: prior.watch_id });
    }
    // A replaced watch keeps its journal, but cannot dispatch another read or repair.
    await db.query("UPDATE birbcrew_ts.job_watches SET lifecycle='replaced' WHERE owner_id=$1 AND job_id=$2 AND lifecycle='open'", [key.ownerId,key.jobId]);
    const watchId = randomUUID();
    await db.query(`INSERT INTO birbcrew_ts.job_watches(owner_id,job_id,watch_id,binding_revision,registration,registration_digest)
      VALUES($1,$2,$3,$4,$5,$6)`, [key.ownerId,key.jobId,watchId,registration.bindingRevision,codingJson.stringify(registration),registrationDigest]);
    await this.wake(db, { ...key, watchId });
    return this.get(db, { ...key, watchId });
  }
  async read(db: PoolClient, input: unknown) {
    const key = jobWatchKey.extend({ readId: z.uuid() }).parse(input);
    const { rows: [row] } = await db.query<Record<string, unknown>>(`SELECT ${readColumns},
      (SELECT cache FROM birbcrew_ts.job_watches w WHERE w.watch_id=r.watch_id) AS "currentCache" FROM birbcrew_ts.job_watch_reads r
      WHERE watch_id=$1 AND read_id=$2 AND EXISTS(SELECT 1 FROM birbcrew_ts.job_watches w WHERE w.watch_id=r.watch_id AND w.owner_id=$3 AND w.job_id=$4)`,
    [key.watchId,key.readId,key.ownerId,key.jobId]);
    if (!row) throw conflict();
    const {currentCache,...record}=row,descriptor=jobWatchReadDescriptor.parse(codingJson.read(record.request));
    const request=record.state==="reserved" ? {binding:descriptor.binding,cache:codingJson.read(currentCache)} : null;
    if(request && (canonicalDigest(request.cache)!==descriptor.cacheDigest || canonicalDigest(request)!==record.requestDigest))throw conflict();
    return jobWatchRead.parse({ ...record, request, completedAt: iso(record.completedAt) });
  }
  async reserveRead(db: PoolClient, input: unknown) {
    const value = z.union([
      jobWatchKey.extend({ purpose: z.enum(["poll","repair_dispatch"]).default("poll") }),
      jobWatchKey.extend({ purpose: z.literal("publication"), operationId: z.uuid() }),
    ]).parse(input), key = jobWatchKey.strip().parse(value), purpose = value.purpose;
    const { watch, job, now } = await this.lock(db, key);
    if (watch.lifecycle !== "open" || job.desired === "stopped") return { kind: "ended" } as const;
    if (watch.activeReadId) return { kind: "reserved", read: await this.read(db, { ...key, readId: watch.activeReadId }) } as const;
    if(!(await this.currentBinding(db,watch)))return {kind:"held"} as const;
    if (purpose === "poll" && Date.parse(watch.nextPollAt) > now.getTime()) return { kind: "not_due", at: watch.nextPollAt } as const;
    const request = { binding: watch.registration.binding, cache: watch.cache }, readId = randomUUID();
    await db.query(`INSERT INTO birbcrew_ts.job_watch_reads(watch_id,read_id,sequence,purpose,request,request_digest,publication_operation_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [watch.watchId,readId,watch.readSequence+1,purpose,
      codingJson.stringify({binding:request.binding,cacheDigest:canonicalDigest(request.cache)}),canonicalDigest(request),
      value.purpose === "publication" ? value.operationId : null]);
    await db.query("UPDATE birbcrew_ts.job_watches SET read_sequence=read_sequence+1,active_read_id=$2 WHERE watch_id=$1", [watch.watchId,readId]);
    return { kind: "reserved", read: await this.read(db, { ...key, readId }) } as const;
  }
  async publicationBoundary(db:PoolClient,input:unknown){
    const value=codingJobKey.extend({generation:z.int().positive(),operationId:z.uuid()}).parse(input);
    await this.jobs.get(db,value.ownerId,value.jobId,true);
    const {rows:[row]}=await db.query(`SELECT operation.watch_cycle_id AS "cycleId",operation.kind,operation.state->>'kind' AS state,
      cycle.watch_id AS "watchId" FROM birbcrew_ts.job_operations operation LEFT JOIN birbcrew_ts.job_watch_cycles cycle
        ON cycle.cycle_id=operation.watch_cycle_id
      WHERE operation.owner_id=$1 AND operation.job_id=$2 AND operation.generation=$3 AND operation.operation_id=$4`,
      [value.ownerId,value.jobId,value.generation,value.operationId]);
    const operation=z.strictObject({cycleId:z.uuid().nullable(),watchId:z.uuid().nullable(),kind:z.string(),state:z.string()}).parse(row);
    if(operation.cycleId===null || operation.state!=="reserved" || !["push_commit","reply_to_pr"].includes(operation.kind))return {kind:"ready" as const};
    const key=jobWatchKey.parse({ownerId:value.ownerId,jobId:value.jobId,watchId:operation.watchId});
    const {watch,now}=await this.lock(db,key),cycle=await this.cycle(db,{...key,cycleId:operation.cycleId});
    // Ended authority is settled by claimStart's budget check. A read cannot
    // extend the cycle or turn a cancelled reservation into launch permission.
    if(cycle.state!=="running" || watch.lifecycle!=="open" || watch.activeCycleId!==cycle.cycleId || Date.parse(cycle.deadline)<=now.getTime())return {kind:"ready" as const};
    const {rows:[observation]}=await db.query<{fresh:boolean}>(`SELECT EXISTS(
      SELECT 1 FROM birbcrew_ts.job_watch_reads r JOIN birbcrew_ts.job_watch_read_claims claim ON claim.read_id=r.read_id
      JOIN birbcrew_ts.job_operations operation ON operation.operation_id=r.publication_operation_id
      WHERE r.watch_id=$1 AND r.publication_operation_id=$2 AND r.purpose='publication' AND r.state='applied'
        AND r.remote_lifecycle='open' AND r.head_sha=$3 AND r.completed_at>=operation.created_at
        AND r.completed_at>=clock_timestamp()-interval '60 seconds' AND claim.retired_at IS NOT NULL
        AND claim.instance_id=(SELECT instance_id FROM birbcrew_ts.recovery_control WHERE singleton)) AS fresh`,
      [watch.watchId,value.operationId,cycle.headSha]);
    if(observation.fresh)return {kind:"ready" as const};
    if(watch.activeReadId===null && watch.errorCount>0 && Date.parse(watch.nextPollAt)>now.getTime())return {kind:"waiting_read" as const};
    const reserved=await this.reserveRead(db,{...key,purpose:"publication",operationId:value.operationId});
    if(reserved.kind!=="reserved")return {kind:"ready" as const};
    await this.wake(db,watch);
    return {kind:"waiting_read" as const};
  }
  /** Pre-activation restore quarantine teardown: requires Source workers to be
   * externally fenced before activation, so running cycles settle directly to
   * cancelled without waiting for a Source worker cancellation round-trip. */
  async stopFencedForRestore(db: PoolClient, input: unknown) {
    const key = codingJobKey.parse(input);
    await db.query(`UPDATE birbcrew_ts.job_watch_findings SET active_cycle_id=NULL WHERE watch_id IN
      (SELECT watch_id FROM birbcrew_ts.job_watches WHERE owner_id=$1 AND job_id=$2) AND active_cycle_id IS NOT NULL`, [key.ownerId, key.jobId]);
    await db.query(`UPDATE birbcrew_ts.job_watch_cycles SET state='cancelled',finished_at=COALESCE(finished_at,clock_timestamp())
      WHERE watch_id IN (SELECT watch_id FROM birbcrew_ts.job_watches WHERE owner_id=$1 AND job_id=$2) AND state IN ('queued','running','cancel_requested')`, [key.ownerId, key.jobId]);
    await db.query(`UPDATE birbcrew_ts.job_watches SET lifecycle=CASE WHEN lifecycle='open' THEN 'stopped' ELSE lifecycle END,
      active_read_id=NULL,active_cycle_id=NULL,coalesce_due_at=NULL,retry_due_at=NULL,budget_reset_at=NULL,owner_batch_command_id=NULL
      WHERE owner_id=$1 AND job_id=$2`, [key.ownerId, key.jobId]);
  }
  private async cancelCycles(db: PoolClient, watch: JobWatchRecord) {
    await db.query(`UPDATE birbcrew_ts.job_watch_cycles SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'cancel_requested' END,
      finished_at=CASE WHEN state='queued' THEN clock_timestamp() ELSE NULL END
      WHERE watch_id=$1 AND state IN ('queued','running')`, [watch.watchId]);
    await db.query(`UPDATE birbcrew_ts.job_watch_findings f SET active_cycle_id=NULL FROM birbcrew_ts.job_watch_cycles c
      WHERE c.watch_id=$1 AND f.watch_id=c.watch_id AND f.active_cycle_id=c.cycle_id AND c.state='cancelled'`, [watch.watchId]);
    await db.query(`UPDATE birbcrew_ts.job_watches w SET active_cycle_id=NULL WHERE watch_id=$1 AND
      EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_cycles c WHERE c.cycle_id=w.active_cycle_id AND c.state='cancelled')`, [watch.watchId]);
  }
  async recordRead(db: PoolClient, input: unknown) {
    const { readId, collection, ...key } = jobWatchKey.extend({ readId: z.uuid(), collection: jobWatchCollection }).parse(input);
    const { watch, job, now } = await this.lock(db, key), read = await this.read(db, { ...key, readId });
    const observationDigest = canonicalDigest(collection);
    if (read.state === "applied") {
      if (read.observationDigest !== observationDigest) throw conflict();
      return watch;
    }
    if (read.state === "discarded") return watch;
    if (read.state !== "reserved" || watch.activeReadId !== readId) throw conflict();
    if (watch.lifecycle !== "open" || job.desired === "stopped" || !(await this.currentBinding(db,watch))) {
      await this.cancelCycles(db,watch);
      await db.query("UPDATE birbcrew_ts.job_watch_reads SET state='discarded',completed_at=clock_timestamp() WHERE read_id=$1",[readId]);
      await db.query("UPDATE birbcrew_ts.job_watches SET active_read_id=NULL,lifecycle=CASE WHEN lifecycle='open' THEN $2 ELSE lifecycle END WHERE watch_id=$1",[watch.watchId,job.desired==="stopped" ? "stopped" : "replaced"]);
      return this.get(db,key);
    }
    const binding = watch.registration.binding, pull = collection.feeds.pull, expected = binding.registration;
    if (collection.cache.bindingDigest !== canonicalDigest(binding) || !githubPullBinding(pull,binding.repository) ||
        pull.id !== expected.id || pull.node_id !== expected.nodeId || pull.number !== expected.number ||
        pull.base.repo?.id !== expected.repositoryId || pull.head.repo?.id !== expected.repositoryId ||
        pull.head.repo.full_name.toLowerCase() !== githubRepositoryName(binding.repository) || pull.head.ref !== binding.head || pull.base.ref !== binding.base) throw conflict();
    const lifecycle = pull.merged_at !== null ? "merged" : pull.state === "closed" ? "closed_unmerged" : "open";
    if (lifecycle !== "open" || watch.headSha !== null && watch.headSha !== pull.head.sha) {
      await this.cancelCycles(db,watch);
      await this.jobs.wake(db,key.ownerId,key.jobId);
    }
    let added = 0;
    for (const finding of watchFeedback(binding,collection.feeds)) {
      const familyDigest = family(finding), source = finding.source;
      const { rows: [addressed] } = source.feed === "check" || source.feed === "status" ? { rows: [] } : await db.query<{ evidence: unknown }>(`SELECT evidence
        FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1 AND feed=$2 AND external_id=$3 AND content_digest=$4 AND resolution='addressed' LIMIT 1`,
      [watch.watchId,source.feed,finding.externalId,finding.contentDigest]);
      const result = await db.query(`INSERT INTO birbcrew_ts.job_watch_findings(watch_id,key_digest,feed,external_id,content_digest,family_digest,head_sha,
        classification,source,updated_at,resolution,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT(watch_id,key_digest) DO NOTHING`, [watch.watchId,finding.keyDigest,source.feed,finding.externalId,finding.contentDigest,
        familyDigest,finding.headSha,finding.classification,codingJson.stringify(source),finding.updatedAt,addressed ? "addressed" : "pending",addressed?.evidence ?? null]);
      if (result.rowCount && !addressed && ["feedback","failed_ci"].includes(finding.classification)) added++;
      if(!result.rowCount)await db.query("UPDATE birbcrew_ts.job_watch_findings SET updated_at=$3 WHERE watch_id=$1 AND key_digest=$2",[watch.watchId,finding.keyDigest,finding.updatedAt]);
      await db.query(`UPDATE birbcrew_ts.job_watch_findings SET resolution='superseded',evidence=$4
        WHERE watch_id=$1 AND family_digest=$2 AND key_digest<>$3 AND resolution='pending'`,
      [watch.watchId,familyDigest,finding.keyDigest,codingJson.stringify({byKey:finding.keyDigest})]);
    }
    await db.query(`UPDATE birbcrew_ts.job_watch_findings SET resolution='superseded',evidence=$3
      WHERE watch_id=$1 AND feed IN ('check','status') AND head_sha<>$2 AND resolution='pending'`,
    [watch.watchId,pull.head.sha,codingJson.stringify({head:pull.head.sha})]);
    const feedsDigest = canonicalDigest(collection.feeds), unchanged = watch.observationDigest === feedsDigest ? Math.min(watch.unchangedCount+1,16) : 0;
    const jitter = Number.parseInt(canonicalDigest({watch:watch.watchId,sequence:read.sequence}).slice(0,8),16)%6000;
    const delay = Math.max(collection.pollIntervalMs, Math.min(jobWatchPolicy.maximumPollMs,jobWatchPolicy.initialPollMs*2**Math.min(unchanged,6)))+jitter;
    await db.query(`UPDATE birbcrew_ts.job_watch_reads SET state='applied',observation_digest=$2,head_sha=$3,remote_lifecycle=$4,
      completed_at=clock_timestamp() WHERE read_id=$1`,[readId,observationDigest,pull.head.sha,lifecycle]);
    await db.query(`UPDATE birbcrew_ts.job_watches SET lifecycle=$2,head_sha=$3,cache=$4,observation_digest=$5,active_read_id=NULL,
      last_success_at=clock_timestamp(),next_poll_at=$6,unchanged_count=$7,error_count=0,last_error=NULL,
      coalesce_due_at=CASE WHEN $2<>'open' THEN NULL WHEN $8>0 THEN COALESCE(coalesce_due_at,clock_timestamp()+interval '30 seconds') ELSE coalesce_due_at END,
      retry_due_at=CASE WHEN $2<>'open' THEN NULL ELSE retry_due_at END,budget_reset_at=CASE WHEN $2<>'open' THEN NULL ELSE budget_reset_at END
      WHERE watch_id=$1`, [watch.watchId,lifecycle,pull.head.sha,codingJson.stringify(collection.cache),feedsDigest,new Date(now.getTime()+delay),unchanged,added]);
    if (lifecycle !== "open") {
      await this.jobs.transition(db,key.ownerId,key.jobId,{desired:job.desired,execution:job.execution,work:lifecycle});
      await db.query(`INSERT INTO birbcrew_ts.job_watch_notifications(watch_id,kind,episode) VALUES($1,$2,'terminal') ON CONFLICT DO NOTHING`,[watch.watchId,lifecycle]);
    }
    await this.wake(db,watch);
    return this.get(db,key);
  }
  /** Only a settled supervised read failure belongs here. Losing contact with
   * Root leaves the original reservation pending for reconciliation. */
  async recordReadFailure(db:PoolClient,input:unknown) {
    const {readId,reason,retryAfterMs,...key}=jobWatchKey.extend({readId:z.uuid(),reason:jobWatchReadFailure,
      retryAfterMs:z.int().nonnegative().max(7*24*60*60_000).default(0)}).parse(input);
    const {watch,job,now}=await this.lock(db,key),read=await this.read(db,{...key,readId}),failureDigest=canonicalDigest({reason,retryAfterMs});
    if(read.state==="discarded"){
      if(read.observationDigest!==null && read.observationDigest!==failureDigest)throw conflict();
      return watch;
    }
    if(read.state!=="reserved" || watch.activeReadId!==readId)throw conflict();
    await db.query("UPDATE birbcrew_ts.job_watch_reads SET state='discarded',observation_digest=$2,completed_at=clock_timestamp() WHERE read_id=$1",[readId,failureDigest]);
    const count=Math.min(watch.errorCount+1,1000),delay=Math.max(retryAfterMs,Math.min(jobWatchPolicy.maximumPollMs,jobWatchPolicy.initialPollMs*2**Math.min(count,6)));
    await db.query(`UPDATE birbcrew_ts.job_watches SET active_read_id=NULL,error_count=$2,last_error=$3,last_error_at=clock_timestamp(),next_poll_at=$4
      WHERE watch_id=$1`,[watch.watchId,count,reason,new Date(now.getTime()+delay)]);
    if(count===3 && watch.lifecycle==="open" && job.desired!=="stopped"){
      const notice=await db.query(`INSERT INTO birbcrew_ts.job_watch_notifications(watch_id,kind,episode) VALUES($1,'github_unavailable',$2) ON CONFLICT DO NOTHING`,
        [watch.watchId,watch.lastSuccessAt??watch.watchId]);
      if(notice.rowCount){
        const event=await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"message",messageId:randomUUID(),commandId:null,
          text:"GitHub checks are temporarily unavailable. PR observation will continue with a longer interval; no repair has been started from the failed reads."});
        await enqueueJobNotification(db,key.ownerId,event,"github_unavailable");
      }
    }
    await this.wake(db,watch);return this.get(db,key);
  }
  async cycle(db: PoolClient, input: unknown) {
    const { cycleId, ...key } = jobWatchKey.extend({cycleId:z.uuid()}).parse(input);
    await this.lock(db,key);
    const {rows:[row]} = await db.query<Record<string,unknown>>(`SELECT ${cycleColumns} FROM birbcrew_ts.job_watch_cycles WHERE watch_id=$1 AND cycle_id=$2`,[key.watchId,cycleId]);
    if(!row)throw conflict();
    return jobWatchCycle.parse({...row,consumedAt:iso(row.consumedAt),deadline:iso(row.deadline),finishedAt:iso(row.finishedAt)});
  }
  private async eligible(db: PoolClient, key: z.infer<typeof jobWatchKey>, requireWatching: boolean) {
    const {rows:[row]} = await db.query<{eligible:boolean}>(`SELECT COALESCE(
      j.state->>'desired'='running' AND j.state->'execution'->>'kind' NOT IN ('paused','interrupted','stopped','recovery_required')
      AND (NOT $3 OR j.state->>'work'='watching_pr') AND j.state->>'work' NOT IN ('merged','closed_unmerged','waiting_owner')
      AND NOT birbcrew_ts.job_has_holding_operation(j.job_id)
      AND NOT birbcrew_ts.job_restore_quarantined(j.job_id)
      AND EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active')
      AND EXISTS(SELECT 1 FROM birbcrew_ts.model_readiness m WHERE m.profile_id=j.profile AND m.checked_at>=clock_timestamp()-interval '15 minutes' AND m.descriptor->>'readiness'='ready')
      AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands c WHERE c.job_id=j.job_id AND c.receipt->'outcome'->>'kind'='admitted')
      AND (NOT $3 OR NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e WHERE e.job_id=j.job_id AND e.state->>'kind'<>'released')),false) AS eligible
      FROM birbcrew_ts.coding_jobs j WHERE owner_id=$1 AND job_id=$2`,[key.ownerId,key.jobId,requireWatching]);
    return row?.eligible===true;
  }
  async admit(db: PoolClient, input: unknown) {
    const {readId,...key} = jobWatchKey.extend({readId:z.uuid()}).parse(input), {watch,now} = await this.lock(db,key);
    const {rows:[prior]} = await db.query<{cycle_id:string}>("SELECT cycle_id FROM birbcrew_ts.job_watch_cycles WHERE watch_id=$1 AND read_id=$2",[watch.watchId,readId]);
    if(prior)return {kind:"cycle",cycle:await this.cycle(db,{...key,cycleId:prior.cycle_id})} as const;
    if(watch.activeCycleId)return {kind:"cycle",cycle:await this.cycle(db,{...key,cycleId:watch.activeCycleId})} as const;
    const owner=await this.ownerBatch(db,watch);
    if(watch.lifecycle!=="open" || !(await this.currentBinding(db,watch)) || !(await this.eligible(db,key,owner===null)))return {kind:"held"} as const;
    const cause = owner?{kind:"owner_batch",at:owner.at} as const:watch.coalesceDueAt!==null && Date.parse(watch.coalesceDueAt)<=now.getTime() ? {kind:"observation",at:watch.coalesceDueAt} as const :
      watch.retryDueAt!==null && Date.parse(watch.retryDueAt)<=now.getTime() ? {kind:"retry",at:watch.retryDueAt} as const :
      watch.budgetResetAt!==null && Date.parse(watch.budgetResetAt)<=now.getTime() ? {kind:"budget_reset",at:watch.budgetResetAt} as const : null;
    if(!cause)return {kind:"not_due"} as const;
    const read = await this.read(db,{...key,readId});
    if(read.state!=="applied" || read.purpose!=="repair_dispatch" || read.completedAt===null || Date.parse(read.completedAt)<Date.parse(cause.at) ||
      read.headSha!==watch.headSha || read.remoteLifecycle!=="open" || read.sequence!==watch.readSequence || watch.activeReadId!==null)return {kind:"fresh_read_required"} as const;
    const { rowCount: preRestoreRead } = await db.query(
      `SELECT 1 FROM birbcrew_ts.job_watch_read_claims claim
       WHERE claim.read_id=$1 AND claim.instance_id<>(SELECT instance_id FROM birbcrew_ts.recovery_control WHERE singleton)
       UNION ALL
       SELECT 1 FROM birbcrew_ts.job_watch_reads r, birbcrew_ts.recovery_runs rr, jsonb_object_keys(rr.accepted_restores) AS k
       WHERE r.read_id=$1 AND r.retirement_digest = encode(sha256(convert_to('restore-fenced-watch-read:' || k || ':' || r.read_id::text, 'UTF8')), 'hex')
       LIMIT 1`, [readId]);
    if (preRestoreRead) return { kind: "fresh_read_required" } as const;
    const {rows:findings} = await db.query<{key_digest:string}>(`SELECT key_digest FROM birbcrew_ts.job_watch_findings
      WHERE watch_id=$1 AND resolution='pending' AND active_cycle_id IS NULL AND classification IN ('feedback','failed_ci') LIMIT 1`,[watch.watchId]);
    if(!findings.length && !owner){
      await db.query("UPDATE birbcrew_ts.job_watches SET coalesce_due_at=NULL,retry_due_at=NULL,budget_reset_at=NULL,mode='watching' WHERE watch_id=$1",[watch.watchId]);
      return {kind:"no_findings"} as const;
    }
    const {rows:[budget]} = await db.query<{count:number;reset:Date|null}>(`SELECT count(*)::int AS count,min(consumed_at)+interval '24 hours' AS reset
      FROM birbcrew_ts.job_watch_cycles WHERE watch_id=$1 AND cause_kind<>'owner_batch' AND consumed_at>clock_timestamp()-interval '24 hours'`,[watch.watchId]);
    if(!owner && budget.count>=jobWatchPolicy.automaticCycles){
      if(!budget.reset)throw conflict();
      await db.query("UPDATE birbcrew_ts.job_watches SET mode='budget_wait',coalesce_due_at=NULL,retry_due_at=NULL,budget_reset_at=$2 WHERE watch_id=$1",[watch.watchId,budget.reset]);
      const notice=await db.query(`INSERT INTO birbcrew_ts.job_watch_notifications(watch_id,kind,episode) VALUES($1,'budget_wait',$2) ON CONFLICT DO NOTHING`,[watch.watchId,budget.reset.toISOString()]);
      if(notice.rowCount){
        const event=await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"message",messageId:randomUUID(),commandId:null,text:"Waiting for repair budget. PR observation continues; automatic repair can resume after the rolling budget resets."});
        await enqueueJobNotification(db,key.ownerId,event,"repair_budget");
      }
      await this.wake(db,watch);
      return {kind:"budget_wait",at:budget.reset.toISOString()} as const;
    }
    if(watch.headSha===null)throw conflict();
    const cycleId=randomUUID();
    await db.query(`INSERT INTO birbcrew_ts.job_watch_cycles(watch_id,cycle_id,cause_kind,cause_key,read_id,head_sha) VALUES($1,$2,$3,$4,$5,$6)`,
    [watch.watchId,cycleId,cause.kind,owner?`owner:${owner.commandId}`:`${cause.kind}:${readId}`,readId,watch.headSha]);
    await db.query(`INSERT INTO birbcrew_ts.job_watch_cycle_findings(watch_id,cycle_id,key_digest) SELECT watch_id,$2,key_digest FROM birbcrew_ts.job_watch_findings
      WHERE watch_id=$1 AND resolution='pending' AND active_cycle_id IS NULL AND classification IN ('feedback','failed_ci') ORDER BY first_seen_at,key_digest LIMIT $3`,[watch.watchId,cycleId,jobWatchPolicy.findingsPerCycle]);
    await db.query(`UPDATE birbcrew_ts.job_watch_findings SET active_cycle_id=$2 WHERE watch_id=$1 AND key_digest IN
      (SELECT key_digest FROM birbcrew_ts.job_watch_cycle_findings WHERE cycle_id=$2)`,[watch.watchId,cycleId]);
    await db.query("UPDATE birbcrew_ts.job_watches SET active_cycle_id=$2,owner_batch_command_id=NULL,coalesce_due_at=NULL,retry_due_at=NULL,budget_reset_at=NULL,mode='watching' WHERE watch_id=$1",[watch.watchId,cycleId]);
    await this.jobs.wake(db,key.ownerId,key.jobId);
    await this.wake(db,watch);
    return {kind:"cycle",cycle:await this.cycle(db,{...key,cycleId})} as const;
  }
  async reserveBudget(db: PoolClient, input: unknown) {
    const {cycleId,reservationId,kind,amount,...key}=jobWatchKey.extend({cycleId:z.uuid(),reservationId:z.uuid(),
      kind:z.enum(["model","model_payload","tool","push"]),amount:z.int().positive().max(Number.MAX_SAFE_INTEGER)}).parse(input);
    const {rows:[row]}=await db.query("SELECT birbcrew_ts.reserve_job_watch_budget($1,$2,$3,$4,$5,$6,$7) AS result",
      [key.ownerId,key.jobId,key.watchId,cycleId,reservationId,kind,amount]);
    return jobWatchBudgetResult.parse(codingJson.read(row?.result));
  }
  async executionBoundary(db:PoolClient,input:unknown){
    const scope=codingJobKey.extend({generation:z.int().positive(),workerId:z.uuid()});
    const value=z.discriminatedUnion("kind",[
      scope.extend({kind:z.literal("inspect")}),
      scope.extend({kind:z.literal("stop"),reason:jobWatchCycle.shape.stopReason.unwrap()}),
    ]).parse(input);
    await this.jobs.get(db,value.ownerId,value.jobId,true);
    const {rows:[row]}=await db.query(`SELECT e.watch_cycle_id AS "cycleId",c.watch_id AS "watchId"
      FROM birbcrew_ts.job_executions e LEFT JOIN birbcrew_ts.job_watch_cycles c ON c.cycle_id=e.watch_cycle_id
      WHERE e.owner_id=$1 AND e.job_id=$2 AND e.generation=$3 AND e.worker_id=$4`,[value.ownerId,value.jobId,value.generation,value.workerId]);
    const origin=z.strictObject({cycleId:z.uuid().nullable(),watchId:z.uuid().nullable()}).parse(row);
    if(origin.cycleId===null)return {kind:"ordinary" as const};
    return this.cycleBoundary(db,{ownerId:value.ownerId,jobId:value.jobId,watchId:origin.watchId,cycleId:origin.cycleId,
      ...(value.kind==="stop"?{kind:"stop",reason:value.reason}:{kind:"inspect"})});
  }
  async interactionBoundary(db:PoolClient,input:unknown){
    const value=codingJobKey.extend({episodeId:z.uuid(),nativeCallId:z.string().min(1).max(256)}).parse(input);
    const job=await this.jobs.get(db,value.ownerId,value.jobId,true);
    const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[value.ownerId,value.jobId,value.episodeId]);
    const checkpoint=parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    if(job.activeEpisode!==value.episodeId || !checkpoint.pending?.slots.some(slot=>slot.kind==="proposed" && slot.nativeCallId===value.nativeCallId))throw conflict();
    const {rows:[row]}=await db.query(`SELECT e.watch_cycle_id AS "cycleId",c.watch_id AS "watchId",m.state->>'kind'='completed' AS completed
      FROM birbcrew_ts.job_model_segments m JOIN birbcrew_ts.job_executions e ON e.job_id=m.job_id AND e.generation=m.generation AND e.worker_id=m.worker_id
      LEFT JOIN birbcrew_ts.job_watch_cycles c ON c.cycle_id=e.watch_cycle_id
      WHERE m.owner_id=$1 AND m.job_id=$2 AND m.episode_id=$3 AND m.segment_id=$4`,[value.ownerId,value.jobId,value.episodeId,checkpoint.segmentIds.at(-1)]);
    if(!row || row.cycleId===null)return {kind:"ordinary" as const};
    const origin=z.strictObject({cycleId:z.uuid(),watchId:z.uuid(),completed:z.boolean()}).parse(row);
    if(!origin.completed)throw new OperationRefused("operation_busy");
    const {rows:[owner]}=await db.query<{pending:boolean}>("SELECT pending FROM birbcrew_ts.job_watch_owner_boundary($1)",[origin.cycleId]);
    const cancelled=owner.pending || job.desired!=="running" || ["paused","interrupted","stopped"].includes(job.execution.kind);
    return this.cycleBoundary(db,{ownerId:value.ownerId,jobId:value.jobId,watchId:origin.watchId,cycleId:origin.cycleId,
      ...(cancelled?{kind:"stop",reason:"cancelled"}:{kind:"inspect"})});
  }
  async cycleBoundary(db:PoolClient,input:unknown){
    const target=jobWatchKey.extend({cycleId:z.uuid()}),value=z.discriminatedUnion("kind",[
      target.extend({kind:z.literal("inspect")}),target.extend({kind:z.literal("stop"),reason:jobWatchCycle.shape.stopReason.unwrap()}),
    ]).parse(input);
    const key=jobWatchKey.strip().parse(value),{watch,now}=await this.lock(db,key),cycle=await this.cycle(db,{...key,cycleId:value.cycleId});
    if(cycle.state==="recovery_required")throw new OperationRefused("recovery_required");
    const {rows:[owner]}=await db.query<{bounded:boolean;steered:boolean}>(`SELECT admission_through IS NOT NULL AS bounded,steered
      FROM birbcrew_ts.job_watch_owner_boundary($1)`,[cycle.cycleId]);
    const terminal=cycle.state==="timed_out" || cycle.state==="token_limit" || cycle.state==="tool_limit" ? cycle.state : null;
    const reason=cycle.stopReason??terminal??(value.kind==="stop"?value.reason:
      cycle.state==="cancel_requested" || cycle.finishedAt!==null || watch.lifecycle!=="open" || watch.activeCycleId!==cycle.cycleId ||
      watch.headSha!==cycle.headSha || !owner.bounded || owner.steered || !await this.currentBinding(db,watch)?"cancelled":Date.parse(cycle.deadline)<=now.getTime()?"timed_out":null);
    if(reason===null)return {kind:"active" as const,cycleId:cycle.cycleId};
    const changed=await db.query(`UPDATE birbcrew_ts.job_watch_cycles SET state='cancel_requested',stop_reason=COALESCE(stop_reason,$2)
      WHERE cycle_id=$1 AND (state IN ('queued','running') OR (state='cancel_requested' AND stop_reason IS NULL))`,[cycle.cycleId,reason]);
    if(changed.rowCount){await this.jobs.wake(db,key.ownerId,key.jobId);await this.wake(db,watch);}
    return {kind:"stopping" as const,cycleId:cycle.cycleId,reason};
  }
  async settleCycle(db:PoolClient,input:unknown){
    const key=codingJobKey.parse(input),current=await this.currentCycle(db,key);if(!current)return {kind:"absent" as const};
    const {watch,cycle}=current,watchKey={...key,watchId:watch.watchId};
    let boundary=await this.cycleBoundary(db,{...watchKey,cycleId:cycle.cycleId,kind:"inspect"});
    const job=await this.jobs.get(db,key.ownerId,key.jobId,true);
    if((await db.query("SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind'<>'released' LIMIT 1",[key.jobId])).rowCount)return {kind:"held" as const};
    const {rows:[unknown]}=await db.query<{operationId:string}>(`SELECT operation_id AS "operationId" FROM birbcrew_ts.job_operations
      WHERE job_id=$1 AND state->>'kind' IN ('dispatched','uncertain') AND linked_successor_id IS NULL ORDER BY created_at LIMIT 1`,[key.jobId]);
    if(unknown){
      const operationId=z.uuid().parse(unknown.operationId);
      await this.finish(db,{...watchKey,cycleId:cycle.cycleId,completion:{outcome:"recovery_required",operationId}});
      return {kind:"recovery_required" as const,operationId};
    }
    if(job.execution.kind==="recovery_required" || (await db.query("SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)",[key.jobId])).rowCount)return {kind:"held" as const};
    const {rows:[episode]}=await db.query("SELECT checkpoint,rollover->>'kind' AS phase FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode]);
    let checkpoint=parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    const {rows:[owner]}=await db.query<{steered:boolean;pending:boolean}>("SELECT steered,pending FROM birbcrew_ts.job_watch_owner_boundary($1)",[cycle.cycleId]);
    if(boundary.kind==="active" && (owner.pending || job.desired!=="running" || ["paused","interrupted","stopped"].includes(job.execution.kind)))
      boundary=await this.cycleBoundary(db,{...watchKey,cycleId:cycle.cycleId,kind:"stop",reason:"cancelled"});
    const {rows:[model]}=await db.query<{state:unknown;segmentId:string;summary:boolean}>(`SELECT m.state,m.segment_id AS "segmentId",m.purpose->>'kind'='episode_summary' AS summary FROM birbcrew_ts.job_model_segments m JOIN birbcrew_ts.job_executions e
      ON e.job_id=m.job_id AND e.generation=m.generation AND e.worker_id=m.worker_id WHERE e.watch_cycle_id=$1 ORDER BY e.generation DESC LIMIT 1`,[cycle.cycleId]);
    const rejection=model?watchModelRefusal.extend({kind:z.literal("watch_rejected")}).strip().safeParse(codingJson.read(model.state)):null;
    if(rejection?.success && rejection.data.cycleId!==cycle.cycleId)throw conflict();
    const refusal=rejection?.success?rejection.data.reason:null;
    const summaryFailed=model?.summary===true && z.object({kind:z.enum(["watch_rejected","input_rejected","summary_rejected","abandoned"])}).safeParse(codingJson.read(model.state)).success;
    const episodeBlocked=episode.phase==="source_blocked" || summaryFailed;
    const completed=model && checkpoint.segmentIds.at(-1)===model.segmentId && z.object({kind:z.literal("completed")}).safeParse(codingJson.read(model.state)).success;
    if(checkpoint.pending?.slots.some(slot=>slot.kind==="proposed")){
      // A released execution may retain questions and never-dispatched approval
      // waits. Its completed model must own this exact Native batch before a
      // cycle boundary can close it. Recovery cards are outside this batch.
      if(boundary.kind!=="stopping" || !completed)return {kind:"held" as const};
      const approvals=await repositoryApprovalWaits(db,key,checkpoint);
      const proposed=checkpoint.pending.slots.filter(slot=>slot.kind==="proposed");
      if(proposed.some(slot=>slot.toolName!=="ask_owner" && !approvals.some(card=>card.nativeCallId===slot.nativeCallId)))return {kind:"held" as const};
      for(const card of approvals){
        const delivered=await db.query(`UPDATE birbcrew_ts.job_operations SET delivered_at=clock_timestamp()
          WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3 AND watch_cycle_id=$4
            AND state->>'kind'='cancelled' AND state->>'reason'='owner_approval' AND delivered_at IS NULL`,[key.ownerId,key.jobId,card.operationId,cycle.cycleId]);
        if(delivered.rowCount!==1)throw conflict();
      }
      for(const slot of proposed)checkpoint=settleCodingTool(checkpoint,{role:"toolResult",toolCallId:slot.nativeCallId,toolName:slot.toolName,
        timestamp:Date.now(),content:[{type:"text",text:slot.toolName==="ask_owner"?
          `Repair ended (${boundary.reason}) before the owner answered.`:`Approval closed because this repair ended (${boundary.reason}). The original request did not run.`}],isError:true});
      const {rows:cards}=await db.query(`SELECT card_id,version,body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2
        AND episode_id=$3 AND native_call_id=ANY($4::text[]) AND closed_at IS NULL FOR UPDATE`,[key.ownerId,key.jobId,job.activeEpisode,proposed.map(slot=>slot.nativeCallId)]);
      for(const row of cards){
        const card=jobCardSchema.parse(codingJson.read(row.body));
        if(card.kind==="recovery" || card.cardId!==row.card_id || card.version!==row.version || !proposed.some(slot=>slot.nativeCallId===card.nativeCallId))throw conflict();
        await db.query("UPDATE birbcrew_ts.job_cards SET closed_at=clock_timestamp() WHERE owner_id=$1 AND job_id=$2 AND card_id=$3",[key.ownerId,key.jobId,card.cardId]);
        await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"card_closed",cardId:card.cardId,version:card.version,resolution:"expired"});
      }
      await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,job.activeEpisode,codingJson.stringify(checkpoint)]);
    }
    const {rows:[publication]}=await db.query<{pushed:boolean}>(`SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE watch_cycle_id=$1
      AND kind='push_commit' AND state->>'kind'='completed' AND state->'result'->>'isError'='false'
      AND birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt)) AS pushed`,[cycle.cycleId]);
    const last=checkpoint.messages.findLast(message=>message.role!=="system");
    const outcome=boundary.kind==="stopping"?boundary.reason:refusal??(episodeBlocked?"cancelled":
      (owner.steered || job.desired!=="running" || job.execution.kind==="interrupted"?"cancelled":
        (completed && last?.role==="assistant" && last.stopReason==="stop") || publication.pushed?"completed":null));
    if(outcome===null)return {kind:"active" as const};
    await this.finish(db,{...watchKey,cycleId:cycle.cycleId,completion:{outcome}});
    if(episodeBlocked){
      if(summaryFailed)await this.jobs.append(db,key.ownerId,key.jobId,"system",{kind:"message",commandId:null,messageId:`repair-summary:${cycle.cycleId}`,
        text:"This repair stopped while preparing its conversation summary. The previous conversation and workspace snapshot remain available. Automatic repair is blocked."});
      return {kind:"episode_blocked" as const,outcome,ownerSteered:owner.steered || owner.pending};
    }
    return {kind:"finished" as const,outcome,ownerSteered:owner.steered || owner.pending};
  }

  async settleRecovered(db:PoolClient,input:unknown){
    const {key,watch,job}=await this.lock(db,input);
    if(job.execution.kind==="recovery_required" || (await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind'<>'released' LIMIT 1`,[key.jobId])).rowCount)
      return {kind:"held" as const};
    const {rows:recovered}=await db.query<{cycleId:string;operationId:string;resultOperationId:string;ownerSteered:boolean}>(`WITH RECURSIVE descendants(root_operation_id,operation_id) AS (
      SELECT operation.operation_id,operation.operation_id FROM birbcrew_ts.job_operations operation
        JOIN birbcrew_ts.job_watch_cycles cycle ON cycle.cycle_id=operation.watch_cycle_id
        WHERE operation.owner_id=$2 AND operation.job_id=$3 AND cycle.watch_id=$1 AND cycle.state='recovery_required'
          AND cycle.recovered_result_operation_id IS NULL
      UNION SELECT path.root_operation_id,child.operation_id FROM descendants path
        JOIN birbcrew_ts.job_operations parent ON parent.operation_id=path.operation_id
        JOIN birbcrew_ts.job_operations child ON child.operation_id=parent.linked_successor_id AND child.parent_operation_id=parent.operation_id
          AND child.owner_id=$2 AND child.job_id=$3)
      SELECT DISTINCT c.cycle_id AS "cycleId",
      original.operation_id AS "operationId",result.operation_id AS "resultOperationId",owner.pending OR owner.steered AS "ownerSteered"
      FROM birbcrew_ts.job_watch_cycles c JOIN birbcrew_ts.job_operations original
        ON original.watch_cycle_id=c.cycle_id AND original.owner_id=$2 AND original.job_id=$3
      JOIN descendants path ON path.root_operation_id=original.operation_id
      JOIN birbcrew_ts.job_operations result ON result.owner_id=original.owner_id AND result.job_id=original.job_id
        AND result.operation_id=path.operation_id AND result.linked_successor_id IS NULL
      CROSS JOIN LATERAL birbcrew_ts.job_watch_owner_boundary(c.cycle_id) owner
      WHERE c.watch_id=$1 AND c.state='recovery_required' AND c.recovered_result_operation_id IS NULL
        AND result.state->>'kind'='completed' AND result.delivered_at IS NOT NULL
        AND birbcrew_ts.job_result_acknowledged(result.runtime_result_receipt,result.effect_result_receipt)
        AND EXISTS(SELECT 1 FROM birbcrew_ts.job_commands command WHERE command.owner_id=$2 AND command.job_id=$3
          AND command.payload->>'kind'='resolveRecovery' AND command.receipt->'outcome'->>'kind'='applied'
          AND ((command.payload->>'disposition'='adopt_verified_result' AND command.payload->>'operationId'=result.operation_id::text)
            OR (result.parent_operation_id IS NOT NULL AND result.owner_command_id=command.command_id
              AND command.payload->>'operationId'=result.parent_operation_id::text
              AND command.payload->>'disposition' IN ('authorize_linked_operation','authorize_new_publication'))))`,[watch.watchId,key.ownerId,key.jobId]);
    if(!recovered.length)return {kind:"absent" as const};
    for(const recovery of recovered){
      // Observation can advance during recovery. Old CI and replaced feedback
      // stay historical; accepting an operation never addresses a finding.
      await db.query(`WITH settled AS (SELECT f.key_digest,CASE WHEN
          (f.feed IN ('check','status') AND f.head_sha<>$4) OR EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_findings newer
            WHERE newer.watch_id=f.watch_id AND newer.family_digest=f.family_digest AND newer.key_digest<>f.key_digest
              AND newer.head_sha=$4 AND newer.first_seen_at>=f.first_seen_at) THEN 'superseded' ELSE 'pending' END AS resolution
        FROM birbcrew_ts.job_watch_findings f
        WHERE f.watch_id=$1 AND f.resolution='recovery_required' AND f.evidence->>'operationId'=$3
          AND EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_cycle_findings membership
            WHERE membership.cycle_id=$2 AND membership.watch_id=f.watch_id AND membership.key_digest=f.key_digest))
        UPDATE birbcrew_ts.job_watch_findings f SET resolution=settled.resolution,
          evidence=CASE WHEN settled.resolution='pending' THEN NULL ELSE $5::jsonb END,active_cycle_id=NULL
        FROM settled WHERE f.watch_id=$1 AND f.key_digest=settled.key_digest`,
      [watch.watchId,recovery.cycleId,recovery.operationId,watch.headSha,codingJson.stringify({recoveredOperationId:recovery.operationId})]);
      await db.query("UPDATE birbcrew_ts.job_watch_cycles SET recovered_result_operation_id=$2,recovered_at=clock_timestamp() WHERE cycle_id=$1",[recovery.cycleId,recovery.resultOperationId]);
    }
    await db.query(`UPDATE birbcrew_ts.job_watches SET retry_due_at=CASE WHEN lifecycle='open' AND $2<>'stopped'
      AND EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_findings f WHERE f.watch_id=$1 AND f.resolution='pending'
        AND f.classification IN ('feedback','failed_ci')) THEN clock_timestamp()+interval '60 seconds' ELSE NULL END WHERE watch_id=$1`,[watch.watchId,job.desired]);
    await this.wake(db,watch);
    return {kind:"resumed" as const,ownerSteered:recovered.some(recovery=>recovery.ownerSteered)};
  }

  async requireModelInput(db:PoolClient,input:unknown){
    const value=codingJobKey.extend({generation:z.int().positive(),workerId:z.uuid(),segmentId:z.uuid(),budget:codingContextEvidence}).parse(input);
    const {rows:[execution]}=await db.query<{cycleId:string|null;watchId:string|null;active:boolean}>(`SELECT e.watch_cycle_id AS "cycleId",c.watch_id AS "watchId",e.state->>'kind'='active' AS active
      FROM birbcrew_ts.job_executions e LEFT JOIN birbcrew_ts.job_watch_cycles c ON c.cycle_id=e.watch_cycle_id
      WHERE e.owner_id=$1 AND e.job_id=$2 AND e.generation=$3 AND e.worker_id=$4`,[value.ownerId,value.jobId,value.generation,value.workerId]);
    if(!execution)throw conflict();if(execution.cycleId===null)return;
    const key=jobWatchKey.extend({cycleId:z.uuid()}).parse({ownerId:value.ownerId,jobId:value.jobId,watchId:execution.watchId,cycleId:execution.cycleId});
    if(!execution.active)throw new WatchModelRefused({cycleId:key.cycleId,reason:"cancelled"});
    const reserve=async(kind:"model"|"model_payload",amount:number)=>{
      const result=await this.reserveBudget(db,{...key,reservationId:value.segmentId,kind,amount});
      if(result.kind==="held")throw new WatchModelRefused({cycleId:key.cycleId,reason:"cancelled"});
      if(result.kind==="exhausted"){
        if(result.reason!=="token_limit" && result.reason!=="timed_out")throw conflict();
        throw new WatchModelRefused({cycleId:key.cycleId,reason:result.reason});
      }
    };
    const amount=value.budget.inputBytes+value.budget.framingTokens+value.budget.responseTokens;
    if(value.budget.stage==="rendered"){await reserve("model",amount);return;}
    const {rows:[rendered]}=await db.query<{amount:number}>(`SELECT amount FROM birbcrew_ts.job_watch_budget_reservations
      WHERE cycle_id=$1 AND reservation_id=$2 AND kind='model'`,[key.cycleId,value.segmentId]);
    if(!rendered)throw conflict();
    await reserve("model",rendered.amount);
    if(amount>rendered.amount)await reserve("model_payload",amount-rendered.amount);
  }
  async finish(db: PoolClient,input:unknown) {
    const {cycleId,completion,...key}=jobWatchKey.extend({cycleId:z.uuid(),completion:jobWatchCycleCompletion}).parse(input),{outcome}=completion;
    const {watch}=await this.lock(db,key),cycle=await this.cycle(db,{...key,cycleId});
    if(cycle.finishedAt!==null){if(cycle.state!==outcome)throw conflict();return cycle;}
    if(watch.activeCycleId!==cycleId)throw conflict();
    if((await db.query("SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=$1 AND state->>'kind' IN ('active','releasing') LIMIT 1",[key.jobId])).rowCount)throw new OperationRefused("operation_busy");
    if(completion.outcome==="recovery_required") {
      const {rowCount}=await db.query(`SELECT 1 FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3
        AND state->>'kind' IN ('dispatched','uncertain')`,[key.ownerId,key.jobId,completion.operationId]);
      if(rowCount!==1)throw conflict();
      await db.query(`UPDATE birbcrew_ts.job_watch_findings SET resolution='recovery_required',evidence=$3
        WHERE watch_id=$1 AND active_cycle_id=$2 AND resolution='pending'`,[watch.watchId,cycleId,codingJson.stringify({operationId:completion.operationId})]);
    }
    if(outcome!=="recovery_required")await new JobWatchResolutions().finalize(db,{...key,cycleId});
    await db.query("UPDATE birbcrew_ts.job_watch_cycles SET state=$2,finished_at=clock_timestamp() WHERE cycle_id=$1",[cycleId,outcome]);
    await db.query("UPDATE birbcrew_ts.job_watch_findings SET active_cycle_id=NULL WHERE watch_id=$1 AND active_cycle_id=$2",[watch.watchId,cycleId]);
    await db.query(`UPDATE birbcrew_ts.job_watches SET active_cycle_id=NULL,
      retry_due_at=CASE WHEN lifecycle='open' AND $2<>'recovery_required' AND EXISTS(
        SELECT 1 FROM birbcrew_ts.coding_jobs j WHERE j.owner_id=job_watches.owner_id AND j.job_id=job_watches.job_id AND j.state->>'desired'<>'stopped') AND EXISTS(
        SELECT 1 FROM birbcrew_ts.job_watch_findings f WHERE f.watch_id=$1 AND f.resolution='pending' AND f.classification IN ('feedback','failed_ci'))
        THEN clock_timestamp()+interval '60 seconds' ELSE NULL END WHERE watch_id=$1`,[watch.watchId,outcome]);
    await this.wake(db,watch);
    return this.cycle(db,{...key,cycleId});
  }
}
