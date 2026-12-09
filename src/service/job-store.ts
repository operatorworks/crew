import { randomUUID } from "node:crypto";
import { uuid, createJobSchema, jobCommandSchema, jobSchema, commandReceiptSchema, jobEventSchema,
  jobPageQuerySchema, historyQuerySchema, jobIdSchema, commandIdSchema, githubRepositorySchema, type JobEvent } from "@birbcrew/client/contract";
import type { PoolClient } from "pg";
import { canonicalDigest, hasProtoKey } from "./canonical-json.ts";
import { NativeApiError, type DeviceActor } from "./device-auth.ts";
import { memberFixedContext } from "./instructions.ts";
import { jobWakeRevision } from "./job-workflow-protocol.ts";
import { enqueueJobNotification } from "./job-notifications.ts";
import { maintenanceAdmissionOpen } from "./installation-maintenance.ts";

/** Core persistence only. Callers authenticate/lock their device in the same transaction.
 * No workflow, slot acquisition or effect dispatch is implemented here. */
export class JobStore {
  async create(db: PoolClient, actor: DeviceActor, memberId: string, input: unknown) {
    const member = uuid.parse(memberId);
    if (hasProtoKey(input)) throw new NativeApiError(400,"invalid_input");
    const value = createJobSchema.parse(input);
    const payload = {kind:"create",memberId:member,...value};
    await this.lockCommand(db,actor.ownerId,value.commandId);
    const previous = await this.replay(db,actor.ownerId,value.jobId,value.commandId,payload);
    if (previous) return previous;
    if (!await maintenanceAdmissionOpen(db)) throw new NativeApiError(503,"installation_maintenance");
    const {rows:[agent]} = await db.query<{profile:string}>(`SELECT profile FROM birbcrew_ts.members
      WHERE owner_id=$1 AND member_id=$2 AND engine='pi' FOR SHARE`,[actor.ownerId,member]);
    if (!agent) throw new NativeApiError(404,"not_found");
    const instructions = await memberFixedContext(db,{ownerId:actor.ownerId,memberId:member});
    const {rows:memories} = await db.query<{memory_id:string;body:string}>(`SELECT memory_id,body FROM birbcrew_ts.member_memories
      WHERE owner_id=$1 AND member_id=$2 AND state='active' ORDER BY created_at,memory_id FOR SHARE`,[actor.ownerId,member]);
    const episodeId = randomUUID();
    const state = jobSchema.parse({jobId:value.jobId,memberId:member,title:value.title,revision:0,desired:"running",
      execution:{kind:"idle"},work:"blocked",activeEpisode:episodeId,latestEventSequence:0,repository:null,branch:null,pullRequest:null});
    const inserted = await db.query(`INSERT INTO birbcrew_ts.coding_jobs(owner_id,job_id,member_id,state,instructions,memory_snapshot,profile)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(job_id) DO NOTHING`,[actor.ownerId,value.jobId,member,JSON.stringify(state),instructions ?? null,JSON.stringify(memories),agent.profile]);
    if (!inserted.rowCount) throw new NativeApiError(409,"command_conflict");
    await db.query(`INSERT INTO birbcrew_ts.job_episodes(owner_id,job_id,episode_id,manifest)
      VALUES($1,$2,$3,$4)`,[actor.ownerId,value.jobId,episodeId,JSON.stringify({version:1,sourceStart:0,sourceEnd:0,runtime:"unqualified"})]);
    const receipt = await this.insertCommand(db,actor,value.jobId,value.commandId,payload);
    await this.append(db,actor.ownerId,value.jobId,"owner",{kind:"message",messageId:value.commandId,commandId:value.commandId,text:value.text});
    return receipt;
  }

  async admit(db: PoolClient, actor: DeviceActor, jobId: string, input: unknown) {
    const id = jobIdSchema.parse(jobId);
    if (hasProtoKey(input)) throw new NativeApiError(400,"invalid_input");
    const command = jobCommandSchema.parse(input);
    await this.lockCommand(db,actor.ownerId,command.commandId);
    const previous = await this.replay(db,actor.ownerId,id,command.commandId,command.action);
    if (previous) return previous;
    const job = await this.get(db,actor.ownerId,id,true);
    const resolveRecovery = command.action.kind === "resolveRecovery" && job.execution.kind === "recovery_required";
    const resolveRecoveryStop = command.action.kind === "resolveRecovery" && job.execution.kind === "recovery_required" && command.action.disposition === "retain_uncertainty_and_stop";
    if ((job.desired === "stopped" && !resolveRecovery) || (!resolveRecoveryStop && (job.work === "merged" || job.work === "closed_unmerged"))) throw new NativeApiError(409,"job_terminal");
    const {rows:[count]} = await db.query<{count:number}>(`SELECT count(*)::int AS count FROM birbcrew_ts.job_commands
      WHERE job_id=$1 AND receipt->'outcome'->>'kind'='admitted'`,[id]);
    const recoveryStop = command.action.kind === "resolveRecovery" && command.action.disposition === "retain_uncertainty_and_stop" && job.execution.kind === "recovery_required";
    if (count.count >= 256 && command.action.kind !== "stop" && command.action.kind !== "interrupt" && !recoveryStop) throw new NativeApiError(429,"job_queue_full");
    const receipt = await this.insertCommand(db,actor,id,command.commandId,command.action);
    if (command.action.kind === "message" || command.action.kind === "answer") await this.append(db,actor.ownerId,id,"owner",{kind:"message",messageId:command.commandId,commandId:command.commandId,text:command.action.text});
    if (["pause", "resume", "stop"].includes(command.action.kind)) {
      const desired = command.action.kind === "pause" ? "paused" : command.action.kind === "stop" ? "stopped" : "running";
      await this.transition(db, actor.ownerId, id, { desired, work: job.work, execution: job.execution });
    }
    return receipt;
  }
  private async lockCommand(db: PoolClient, ownerId: string, commandId: string) {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["job-command:"+ownerId+":"+commandId]);
  }
  private async replay(db: PoolClient, ownerId: string, jobId: string, commandId: string, payload: unknown) {
    const {rows:[row]} = await db.query<{receipt:unknown}>(`SELECT receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND command_id=$2`,[ownerId,commandId]);
    if (!row) return undefined;
    const receipt = commandReceiptSchema.parse(row.receipt);
    if (receipt.jobId !== jobId || receipt.payloadDigest !== canonicalDigest(payload)) throw new NativeApiError(409,"command_conflict");
    return receipt;
  }
  private async insertCommand(db: PoolClient, actor: DeviceActor, jobId: string, commandId: string, payload: unknown) {
    const sequence = await this.wake(db, actor.ownerId, jobId);
    const receipt = commandReceiptSchema.parse({jobId,commandId,deviceId:actor.deviceId,admissionSequence:sequence,payloadDigest:canonicalDigest(payload),outcome:{kind:"admitted"}});
    await db.query(`INSERT INTO birbcrew_ts.job_commands(owner_id,command_id,job_id,device_id,admission_sequence,payload,receipt)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[actor.ownerId,commandId,jobId,actor.deviceId,receipt.admissionSequence,JSON.stringify(payload),JSON.stringify(receipt)]);
    return receipt;
  }
  /** The caller commits its intent and this monotonic wake in one transaction.
   * Automatic findings share the clock, leaving harmless gaps in command order. */
  async wake(db: PoolClient, ownerId: string, jobId: string) {
    const {rows:[row]} = await db.query<{sequence:string}>(`UPDATE birbcrew_ts.coding_jobs SET last_admission=last_admission+1
      WHERE owner_id=$1 AND job_id=$2 RETURNING last_admission AS sequence`,[ownerId,jobIdSchema.parse(jobId)]);
    if (!row) throw new NativeApiError(404,"not_found");
    const sequence = jobWakeRevision.parse(Number(row.sequence));
    await db.query(`INSERT INTO birbcrew_ts.job_wakeups(owner_id,job_id,revision) VALUES($1,$2,$3)
      ON CONFLICT(job_id) DO UPDATE SET revision=excluded.revision`,[ownerId,jobId,sequence]);
    return sequence;
  }
  async get(db: PoolClient, ownerId: string, jobId: string, lock = false) {
    const {rows:[row]} = await db.query<{state:unknown}>(`SELECT state FROM birbcrew_ts.coding_jobs
      WHERE owner_id=$1 AND job_id=$2 ${lock ? "FOR UPDATE" : ""}`,[ownerId,jobIdSchema.parse(jobId)]);
    if (!row) throw new NativeApiError(404,"not_found");
    return jobSchema.parse(row.state);
  }
  /** SQL requires a matching durable binding before changing this display field. */
  async recordRepository(db: PoolClient, ownerId: string, jobId: string, input: unknown) {
    const repository = githubRepositorySchema.parse(input), job = await this.get(db, ownerId, jobId, true);
    const name = `${repository.owner}/${repository.name}`;
    if (job.repository === name) return job;
    await db.query("UPDATE birbcrew_ts.coding_jobs SET state=$3 WHERE owner_id=$1 AND job_id=$2",
      [ownerId,jobId,JSON.stringify({ ...job, repository: name })]);
    return this.transition(db, ownerId, jobId, { desired: job.desired, execution: job.execution, work: job.work });
  }
  async recordPushedBranch(db: PoolClient, ownerId: string, jobId: string, operationId: string) {
    const job = await this.get(db, ownerId, jobId, true);
    const { rowCount } = await db.query(`SELECT 1 FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND job_id=$2
      AND operation_id=$3 AND kind='push_commit' AND prepared_json::jsonb->'version'='3'::jsonb
      AND birbcrew_ts.job_confirmed_push_facts(operation) IS NOT NULL`,[ownerId,jobId,uuid.parse(operationId)]);
    if (rowCount !== 1) throw new NativeApiError(409,"operation_conflict");
    const next = jobSchema.parse({...job,branch:`codex/crew-${job.jobId}`});
    if (next.branch === job.branch) return job;
    await db.query("UPDATE birbcrew_ts.coding_jobs SET state=$3 WHERE owner_id=$1 AND job_id=$2",[ownerId,jobId,JSON.stringify(next)]);
    return this.transition(db, ownerId, jobId, { desired: job.desired, execution: job.execution, work: job.work });
  }
  async recordPublishedPullRequest(db: PoolClient, ownerId: string, jobId: string, operationId: string) {
    const job = await this.get(db,ownerId,jobId,true);
    const { rows: [row] } = await db.query(`SELECT birbcrew_ts.job_confirmed_publication_draft_facts(operation)->'pull'->>'html_url' AS url
      FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3 AND kind='create_draft_pr'`,
      [ownerId,jobId,uuid.parse(operationId)]);
    if (!row?.url) throw new NativeApiError(409,"operation_conflict");
    const next = jobSchema.parse({ ...job, pullRequest: row.url });
    if (next.pullRequest === job.pullRequest) return job;
    await db.query("UPDATE birbcrew_ts.coding_jobs SET state=$3 WHERE owner_id=$1 AND job_id=$2",[ownerId,jobId,JSON.stringify(next)]);
    const published=await this.transition(db,ownerId,jobId,{ desired: job.desired, execution: job.execution, work: job.work });
    const {rows:[saved]}=await db.query<{event:unknown}>("SELECT event FROM birbcrew_ts.job_events WHERE job_id=$1 AND sequence=$2",[jobId,published.latestEventSequence]);
    await enqueueJobNotification(db,ownerId,jobEventSchema.parse(saved.event),"pr_opened");
    return published;
  }
  async receipt(db: PoolClient, ownerId: string, jobId: string, commandId: string) {
    const {rows:[row]} = await db.query<{receipt:unknown}>(`SELECT receipt FROM birbcrew_ts.job_commands WHERE owner_id=$1 AND job_id=$2 AND command_id=$3`,
      [ownerId,jobIdSchema.parse(jobId),commandIdSchema.parse(commandId)]);
    if (!row) throw new NativeApiError(404,"not_found");
    return commandReceiptSchema.parse(row.receipt);
  }
  async list(db: PoolClient, ownerId: string, query: unknown) {
    const {limit=100,after} = jobPageQuerySchema.parse(query);
    const {rows} = await db.query<{state:unknown}>(`SELECT state FROM birbcrew_ts.coding_jobs
      WHERE owner_id=$1 AND ($2::uuid IS NULL OR job_id>$2) ORDER BY job_id LIMIT $3`,[ownerId,after ?? null,limit+1]);
    const jobs = rows.slice(0,limit).map(row => jobSchema.parse(row.state));
    return {jobs,next:rows.length>limit ? jobs.at(-1)?.jobId ?? null : null};
  }
  async append(db: PoolClient, ownerId: string, jobId: string, provenance: JobEvent["provenance"], payload: JobEvent["payload"]) {
    const state = await this.get(db,ownerId,jobId,true);
    const event = jobEventSchema.parse({jobId,sequence:state.latestEventSequence+1,at:new Date().toISOString(),provenance,payload});
    await db.query(`INSERT INTO birbcrew_ts.job_events VALUES($1,$2,$3,$4)`,[ownerId,jobId,event.sequence,JSON.stringify(event)]);
    const next = jobSchema.parse({...state,latestEventSequence:event.sequence,revision:state.revision+1});
    await db.query(`UPDATE birbcrew_ts.coding_jobs SET state=$3 WHERE owner_id=$1 AND job_id=$2`,[ownerId,jobId,JSON.stringify(next)]);
    if(payload.kind==="card" && (payload.card.kind==="question" || payload.card.kind==="approval"))await enqueueJobNotification(db,ownerId,event,payload.card.kind);
    return event;
  }
  async history(db: PoolClient, ownerId: string, jobId: string, query: unknown) {
    const {limit=100,after=0} = historyQuerySchema.parse(query);
    await this.get(db,ownerId,jobId);
    const {rows} = await db.query<{event:unknown}>(`SELECT event FROM birbcrew_ts.job_events WHERE owner_id=$1 AND job_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4`,[ownerId,jobId,after,limit+1]);
    const events = rows.slice(0,limit).map(row => jobEventSchema.parse(row.event));
    return {events,next:rows.length>limit ? events.at(-1)?.sequence ?? null : null};
  }
  async transition(db: PoolClient, ownerId: string, jobId: string,
    change: Pick<ReturnType<typeof jobSchema.parse>, "desired" | "execution" | "work">) {
    const current = await this.get(db, ownerId, jobId, true);
    const next = jobSchema.parse({ ...current, ...change, revision: current.revision + 1, latestEventSequence: current.latestEventSequence + 1 });
    const event = jobEventSchema.parse({ jobId, sequence: next.latestEventSequence, at: new Date().toISOString(), provenance: "system", payload: { kind: "state", job: next } });
    await db.query("INSERT INTO birbcrew_ts.job_events VALUES($1,$2,$3,$4)", [ownerId, jobId, event.sequence, JSON.stringify(event)]);
    await db.query("UPDATE birbcrew_ts.coding_jobs SET state=$3 WHERE owner_id=$1 AND job_id=$2", [ownerId, jobId, JSON.stringify(next)]);
    if(next.execution.kind==="recovery_required" && (current.execution.kind!=="recovery_required" || current.execution.operationId!==next.execution.operationId))
      await enqueueJobNotification(db,ownerId,event,"recovery_required");
    else if((next.work==="merged" || next.work==="closed_unmerged" || next.desired==="stopped") &&
      current.work!=="merged" && current.work!=="closed_unmerged" && current.desired!=="stopped")await enqueueJobNotification(db,ownerId,event,"terminal");
    else if(next.work==="blocked" && current.work!=="blocked")await enqueueJobNotification(db,ownerId,event,"blocked");
    return next;
  }
  /** Display-only progress advances the cursor without invalidating owner decisions. */
  async observe(db: PoolClient, ownerId: string, jobId: string) {
    const current = await this.get(db, ownerId, jobId, true);
    const next = jobSchema.parse({ ...current, latestEventSequence: current.latestEventSequence + 1 });
    const event = jobEventSchema.parse({ jobId, sequence: next.latestEventSequence, at: new Date().toISOString(), provenance: "system", payload: { kind: "state", job: next } });
    await db.query("INSERT INTO birbcrew_ts.job_events VALUES($1,$2,$3,$4)", [ownerId, jobId, event.sequence, JSON.stringify(event)]);
    await db.query("UPDATE birbcrew_ts.coding_jobs SET state=$3 WHERE owner_id=$1 AND job_id=$2", [ownerId, jobId, JSON.stringify(next)]);
    return next;
  }
}

export async function jobRestoreQuarantined(db: PoolClient, jobId: string): Promise<boolean> {
  const { rows: [row] } = await db.query<{ q: boolean }>("SELECT birbcrew_ts.job_restore_quarantined($1) AS q", [jobId]);
  return row?.q === true;
}
