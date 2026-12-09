import { z } from "zod";
import type { PoolClient } from "pg";
import { jobSnapshotSchema, jobMessageSchema, jobToolSchema, jobCardSchema, jobEventSchema, jobArtifactSchema, codingToolRequest, type JobMessage } from "@birbcrew/client/contract";
import { codingJson } from "./coding-json.ts";
import { NativeApiError } from "./device-auth.ts";
import { JobStore } from "./job-store.ts";
import { JobRecoveryScopes } from "./job-recovery-scopes.ts";
import { JobLinkedResults } from "./job-linked-results.ts";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { readJobWatchStatus } from "./job-watch-status.ts";
import { commandProgressFrame } from "./job-tool-progress-protocol.ts";
import { toolProgressText } from "./job-tool-text.ts";

const projectionLimit=1_048_576;
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
const display=(text:string)=>text.includes("\u0000") ? "Text shown as a JSON string to preserve null characters:\n"+JSON.stringify(text) : text;

function requestText(input:unknown) {
  const request=codingToolRequest.parse(input);
  switch(request.kind) {
    case "read_github_issue":return `Read GitHub issue: ${request.repository.owner}/${request.repository.name}#${request.number}`;
    case "checkout_repository":return `Checkout source from fetch ${request.fetchOperationId}`;
    case "freeze_candidate":return `Freeze tracked source and ${request.newPaths.length} selected new file paths`;
    case "commit_candidate":return `Commit candidate ${request.candidateId} with ${request.reportIds.length} selected qualification reports`;
    case "push_commit":return `Push saved commit ${request.commitId} to the job branch`;
    case "read_publication_state":return "Read this job's publication and pull request state";
    case "create_draft_pr":return `Create draft PR from publication observation ${request.observationId}: ${request.title}`;
    case "reply_to_pr":return `Reply to the registered PR from publication observation ${request.observationId}`;
    case "qualify_candidate":return `Qualify candidate ${request.candidateId}: ${request.check.name}`;
    case "fetch_repository":return `Fetch repository: ${request.repository.owner}/${request.repository.name} at ${request.branch} over ${request.transport}`;
    case "command":return "Command:\n"+request.command;
    case "read":return "Read file: "+request.path;
    case "list":return "List directory: "+(request.path ?? ".");
    case "search":return "Search in "+(request.path ?? ".")+":\n"+request.text;
    case "write":return "Write file: "+request.path;
    case "patch":return "Edit file: "+request.path;
    default:{const exhaustive:never=request;return exhaustive;}
  }
}

/** A canonical window from one repeatable-read view of the committed ledger and
 * current journal. Reading never applies a command or starts execution. */
export class JobObservation {
  private readonly jobs=new JobStore();
  async snapshot(db:PoolClient,input:unknown) {
    const key=codingJobKey.parse(input);
    const isolation=(await db.query("SHOW transaction_isolation")).rows[0].transaction_isolation;
    if(isolation!=="repeatable read" && isolation!=="serializable")throw new NativeApiError(503,"consistent_snapshot_required");
    const job=await this.jobs.get(db,key.ownerId,key.jobId);
    const cards=(await db.query(`SELECT body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL ORDER BY card_id LIMIT 33`,
      [key.ownerId,key.jobId])).rows.map(row=>jobCardSchema.parse(codingJson.read(row.body)));
    if(cards.length>32)throw new NativeApiError(503,"snapshot_capacity");
    const operations=(await db.query(`SELECT o.operation_id,o.generation::float8 AS generation,o.kind,o.input,o.state,p.progress,p.phase AS progress_phase FROM birbcrew_ts.job_operations o
      LEFT JOIN birbcrew_ts.job_tool_streams p ON p.owner_id=o.owner_id AND p.job_id=o.job_id AND p.operation_id=o.operation_id
        AND p.attempt_id=o.attempt_id AND p.generation=o.generation AND p.input_digest=o.input_digest
      WHERE o.owner_id=$1 AND o.job_id=$2 AND o.generation IS NOT NULL AND
        (o.state->>'kind'='dispatched' OR (o.state->>'kind'='uncertain' AND o.delivered_at IS NULL)) ORDER BY o.operation_id LIMIT 25`,[key.ownerId,key.jobId])).rows;
    if(operations.length>24)throw new NativeApiError(503,"snapshot_capacity");
    const frames=operations.map(row=>row.progress ? commandProgressFrame.parse(codingJson.read(row.progress)) : null);
    const sources=operations.map((row,index)=>{
      const request=display(requestText(codingJson.read(row.input))),frame=frames[index];
      return frame ? toolProgressText(frame,row.progress_phase==="abandoned")+"\n\nRequest:\n"+request : request;
    });
    const activeTools=operations.map((row,index)=>jobToolSchema.parse({operationId:row.operation_id,generation:row.generation,name:row.kind,
      phase:row.state.kind==="uncertain" || row.progress_phase==="abandoned" || job.execution.kind==="recovery_required" ? "recovery_required" : job.desired==="stopped" ? "stopping" : "running",
      text:"",originalBytes:frames[index] ? frames[index].stdout.totalBytes+frames[index].stderr.totalBytes : Buffer.byteLength(sources[index]),truncated:sources[index].length>0}));
    const messages:JobMessage[]=[];
    const size=()=>bytes([messages,activeTools,cards]);
    if(size()>projectionLimit)throw new NativeApiError(503,"snapshot_capacity");
    // Tools and cards remain present even when older chat messages must be paged.
    // Budget encoded JSON, since control characters may expand during encoding.
    for(const [index,tool] of activeTools.entries()) {
      const points=Array.from(sources[index]);let low=0,high=Math.min(points.length,32_768);
      const budget=Math.floor((projectionLimit-size())/(activeTools.length-index));
      while(low<high) {
        const count=Math.ceil((low+high)/2),candidate=points.slice(0,count).join("");
        if(Buffer.byteLength(candidate)<=32_768 && bytes(candidate)-bytes("")<=budget)low=count;else high=count-1;
      }
      tool.text=points.slice(0,low).join("");const frame=frames[index];tool.truncated=tool.text!==sources[index] || Boolean(frame && (frame.stdout.truncated || frame.stderr.truncated));
    }
    const {rows:[count]}=await db.query(`SELECT count(*)::float8 AS total FROM birbcrew_ts.job_events
      WHERE owner_id=$1 AND job_id=$2 AND event->'payload'->>'kind' IN ('message','message_abandoned')`,[key.ownerId,key.jobId]);
    const partials=await db.query<{segment_id:string;text:string;sequence:number}>(`SELECT p.segment_id,p.text,p.sequence::float8 AS sequence
      FROM birbcrew_ts.job_model_streams p JOIN birbcrew_ts.job_model_segments m ON m.segment_id=p.segment_id
      JOIN birbcrew_ts.job_executions e ON e.job_id=m.job_id AND e.generation=m.generation AND e.worker_id=m.worker_id
      JOIN birbcrew_ts.job_execution_authority a ON a.job_id=e.job_id AND a.generation=e.generation AND a.phase='active'
      JOIN birbcrew_ts.job_execution_slots s ON s.job_id=e.job_id AND s.generation=e.generation AND s.worker_id=e.worker_id AND NOT s.termination_proven
      WHERE p.owner_id=$1 AND p.job_id=$2 AND m.state->>'kind'='started' AND e.state->>'kind'='active' AND e.owner_operation_id IS NULL`,[key.ownerId,key.jobId]);
    const total=z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(count.total+partials.rows.length);
    const recent=await db.query(`SELECT event FROM birbcrew_ts.job_events WHERE owner_id=$1 AND job_id=$2
      AND event->'payload'->>'kind' IN ('message','message_abandoned') ORDER BY sequence DESC LIMIT 100`,[key.ownerId,key.jobId]);
    const candidates=recent.rows.map(row=>{
      const event=jobEventSchema.parse(row.event);
      if(event.payload.kind!=="message" && event.payload.kind!=="message_abandoned")throw new NativeApiError(503,"observation_unavailable");
      const message=jobMessageSchema.parse({messageId:event.payload.messageId,role:event.provenance==="owner" ? "owner" : event.provenance==="model" ? "model" : "system",
        text:event.payload.text,phase:event.payload.kind==="message" ? "committed" : "abandoned",truncated:false});
      return {sequence:event.sequence,message};
    });
    for(const partial of partials.rows)candidates.push({sequence:partial.sequence,message:jobMessageSchema.parse({
      messageId:`model:${partial.segment_id}`,role:"model",text:partial.text,phase:"partial",truncated:false})});
    candidates.sort((a,b)=>b.sequence-a.sequence);
    for(const {message} of candidates.slice(0,100)) {
      messages.unshift(message);
      if(size()>projectionLimit){messages.shift();break;}
    }
    const watch=await readJobWatchStatus(db,key);
    return jobSnapshotSchema.parse({job,cursor:job.latestEventSequence,observedAt:new Date().toISOString(),...(watch?{watch}:{}),messages,activeTools,cards,omittedMessages:total-messages.length});
  }
  async artifact(db:PoolClient,input:unknown) {
    const value=codingJobKey.extend({artifactId:z.uuid()}).parse(input);
    await this.jobs.get(db,value.ownerId,value.jobId);
    const {rows:[row]}=await db.query("SELECT body FROM birbcrew_ts.job_artifacts WHERE owner_id=$1 AND job_id=$2 AND artifact_id=$3",[value.ownerId,value.jobId,value.artifactId]);
    if(!row)throw new NativeApiError(404,"not_found");
    const body=codingJson.read(row.body),kind=z.looseObject({kind:z.string()}).parse(body).kind;
    if(kind==="linked_operation_scope")return (await new JobRecoveryScopes().get(db,value)).artifact;
    if(kind==="linked_operation_outcome")return (await new JobLinkedResults().get(db,value)).artifact;
    if(!["diff","test","log","summary"].includes(kind))throw new NativeApiError(404,"not_found");
    const artifact=jobArtifactSchema.parse(body);
    if(artifact.jobId!==value.jobId || artifact.artifactId!==value.artifactId)throw new NativeApiError(503,"observation_unavailable");
    return artifact;
  }
}
