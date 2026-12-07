import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { utf8Text } from "@birbcrew/client/contract";
import { codingJobKey } from "./job-workflow-protocol.ts";
import { JobStore } from "./job-store.ts";
import { JobExecutions } from "./job-executions.ts";
import { JobOperations,OperationRefused,type JobOperation } from "./job-operations.ts";
import { JobWatch } from "./job-watch.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { codingCalls,parseCodingCheckpoint,settleCodingTool } from "./pi-coding-state.ts";
import { parseCodingProposal } from "./job-tool-catalog.ts";
import { watchResolutionRequest,watchResolutionSource,type WatchResolutionPublication } from "./job-watch-resolution-contract.ts";
import { effectCompletion } from "./job-effect-contract.ts";
import { qualificationStatus } from "./job-qualification-report.ts";
import { jobWatchKey } from "./job-watch-contract.ts";
import { JobCodingCapacity } from "./job-coding-capacity.ts";
import { codingCapacityCancellation } from "./pi-coding-capacity.ts";

const invocation=codingJobKey.extend({generation:z.int().positive(),episodeId:z.uuid(),nativeCallId:utf8Text(256).min(1),action:z.enum(["record","cancel"])});
const outcome=z.discriminatedUnion("kind",[z.strictObject({kind:z.literal("recorded")}),z.strictObject({kind:z.literal("rejected"),reason:z.string().min(1).max(256)})]);
const conflict=()=>new OperationRefused("operation_conflict");

async function completed(db:PoolClient,operations:JobOperations,key:z.infer<typeof codingJobKey>,operationId:string,watchId:string,acknowledged:boolean){
  const {rows:[row]}=await db.query(`SELECT operation.operation_id FROM birbcrew_ts.job_operations operation
    JOIN birbcrew_ts.job_watch_cycles cycle ON cycle.cycle_id=operation.watch_cycle_id
    WHERE operation.owner_id=$1 AND operation.job_id=$2 AND operation.operation_id=$3 AND cycle.watch_id=$4
      AND operation.state->>'kind'='completed' AND operation.state->'result'->>'isError'='false' AND operation.delivered_at IS NOT NULL
      AND (NOT $5 OR birbcrew_ts.job_result_acknowledged(operation.runtime_result_receipt,operation.effect_result_receipt))`,
    [key.ownerId,key.jobId,operationId,watchId,acknowledged]);
  if(!row)return null;
  const operation=await operations.get(db,{ownerId:key.ownerId,operationId});
  operations.validateCompletionEvidence(operation,effectCompletion.parse(operation.state));
  return operation;
}

/** Claims are private Native interactions, not repository operations. Only
 * independently acknowledged publication can turn one into finding evidence. */
export class JobWatchResolutions{
  private readonly jobs=new JobStore();
  private readonly operations=new JobOperations();
  async record(db:PoolClient,input:unknown){
    const value=invocation.parse(input),key=codingJobKey.parse({ownerId:value.ownerId,jobId:value.jobId});
    const job=await this.jobs.get(db,key.ownerId,key.jobId,true),execution=await new JobExecutions().get(db,key);
    if(!execution || execution.generation!==value.generation || job.activeEpisode!==value.episodeId)throw new OperationRefused("stale_generation");
    const {rows:[episode]}=await db.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,value.episodeId]);
    let checkpoint=parseCodingCheckpoint(codingJson.read(episode?.checkpoint));
    const slot=checkpoint.pending?.slots.find(slot=>slot.nativeCallId===value.nativeCallId);
    if(slot?.kind==="settled")return checkpoint;
    if(execution.state.kind!=="active")throw new OperationRefused("stale_generation");
    const call=checkpoint.pending && codingCalls(checkpoint.pending.proposal).find(call=>call.id===value.nativeCallId);
    if(slot?.kind!=="proposed" || !call || call.name!=="record_feedback_resolution")throw conflict();
    const request=watchResolutionRequest.parse(parseCodingProposal({name:call.name,arguments:call.arguments}));
    const deliver=async(result:z.infer<typeof outcome>,text?:string)=>{
      checkpoint=settleCodingTool(checkpoint,{role:"toolResult",toolName:call.name,toolCallId:call.id,timestamp:Date.now(),isError:result.kind==="rejected",
        content:[{type:"text",text:text??(result.kind==="recorded"?"Finding evidence recorded. Findings remain pending until the matching publication is confirmed and its changed paths are validated.":`Finding evidence not recorded: ${result.reason}.`)}]});
      await db.query("UPDATE birbcrew_ts.job_episodes SET checkpoint=$4 WHERE owner_id=$1 AND job_id=$2 AND episode_id=$3",[key.ownerId,key.jobId,value.episodeId,codingJson.stringify(checkpoint)]);
      return checkpoint;
    };
    const capacity=await new JobCodingCapacity().plan(db,key,checkpoint);
    if(capacity.kind==="reject")throw new OperationRefused("operation_busy");
    if(capacity.kind==="cancel")return deliver({kind:"rejected",reason:"the proposed batch cannot fit its results"},codingCapacityCancellation);
    if(value.action==="cancel")return deliver({kind:"rejected",reason:"the batch yielded or owner controls ended this work"});
    if(execution.origin.kind!=="watch_repair")return deliver({kind:"rejected",reason:"this tool requires an active PR repair cycle"});
    const watches=new JobWatch(),boundary=await watches.interactionBoundary(db,{...key,episodeId:value.episodeId,nativeCallId:value.nativeCallId});
    if(boundary.kind!=="active")return deliver({kind:"rejected",reason:"the repair cycle ended"});
    const target={...key,watchId:execution.origin.watchId,cycleId:execution.origin.cycleId};
    if(boundary.cycleId!==target.cycleId)throw conflict();
    if((await db.query("SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)",[key.jobId])).rowCount)throw new OperationRefused("operation_busy");
    if(!(await db.query(`SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 AND generation=$3
      AND worker_id=$4 AND segment_id=$5 AND state->>'kind'='completed'`,[key.ownerId,key.jobId,value.generation,execution.workerId,checkpoint.segmentIds.at(-1)])).rowCount)throw conflict();
    const requestId=randomUUID(),budget=await watches.reserveBudget(db,{...target,reservationId:requestId,kind:"tool",amount:1});
    let result:z.infer<typeof outcome>;
    if(budget.kind!=="reserved"){
      const reason=budget.kind==="exhausted" && (budget.reason==="tool_limit" || budget.reason==="timed_out")?budget.reason:"cancelled";
      await watches.cycleBoundary(db,{...target,kind:"stop",reason});
      result={kind:"rejected",reason:"the repair allowance or authority ended"};
    }else{
      const {rows:findings}=await db.query<{key_digest:string}>(`SELECT f.key_digest FROM birbcrew_ts.job_watch_cycle_findings membership
        JOIN birbcrew_ts.job_watch_findings f USING(watch_id,key_digest) WHERE membership.cycle_id=$1 AND membership.watch_id=$2
          AND f.active_cycle_id=$1 AND f.resolution='pending' AND f.classification='feedback'`,[target.cycleId,target.watchId]);
      const keys=new Set(findings.map(finding=>finding.key_digest));
      const publication=request.publication;
      if(!publication.findings.every(finding=>keys.has(finding.keyDigest)))result={kind:"rejected",reason:"each key must name a pending review or comment admitted to this cycle; CI is observed remotely"};
      else{
        const operation=await completed(db,this.operations,key,publication.kind==="commit"?publication.commitId:publication.replyOperationId,target.watchId,false);
        const watch=await watches.get(db,{...key,watchId:target.watchId});
        const prepared=operation?.prepared;
        const valid=operation && prepared &&
          (publication.kind==="commit"?operation.kind==="commit_candidate" && prepared.kind==="commit_candidate" && prepared.version===2 &&
            prepared.bindingRevision===watch.registration.bindingRevision && prepared.authorizationDigest===watch.registration.authorizationDigest:
            operation.kind==="reply_to_pr" && prepared.kind==="reply_to_pr" && prepared.bindingRevision===watch.registration.bindingRevision &&
            prepared.authorizationDigest===watch.registration.authorizationDigest && canonicalDigest(prepared.registration)===canonicalDigest(watch.registration.publication));
        result=valid?{kind:"recorded"}:{kind:"rejected",reason:"the named publication lacks matching verified repair source evidence"};
      }
    }
    await db.query(`INSERT INTO birbcrew_ts.job_watch_resolution_requests(request_id,owner_id,job_id,watch_id,cycle_id,episode_id,generation,native_call_id,request_digest,request,outcome)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[requestId,key.ownerId,key.jobId,target.watchId,target.cycleId,value.episodeId,value.generation,value.nativeCallId,
      canonicalDigest(request),codingJson.stringify(request),codingJson.stringify(result)]);
    if(result.kind==="recorded"){
      await this.finalize(db,target);
      const {rows:findings}=await db.query<{keyDigest:string;resolution:string}>(`SELECT key_digest AS "keyDigest",resolution
        FROM birbcrew_ts.job_watch_findings WHERE watch_id=$1 AND key_digest=ANY($2::text[]) ORDER BY key_digest`,
        [target.watchId,request.publication.findings.map(finding=>finding.keyDigest)]);
      await deliver(result,JSON.stringify({kind:"feedback_resolution",requestId,findings}));
    }else await deliver(result);
    return checkpoint;
  }
  async finalize(db:PoolClient,input:unknown){
    const value=jobWatchKey.extend({cycleId:z.uuid()}).parse(input),key=codingJobKey.parse({ownerId:value.ownerId,jobId:value.jobId});
    await this.jobs.get(db,key.ownerId,key.jobId,true);
    if((await db.query(`SELECT 1 WHERE birbcrew_ts.job_has_holding_operation($1)
      UNION ALL SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=$1 AND state->>'kind' IN ('reserved','started') LIMIT 1`,[key.jobId])).rowCount)return;
    const watch=await new JobWatch().get(db,{...key,watchId:value.watchId});
    const {rows}=await db.query("SELECT request_id,request FROM birbcrew_ts.job_watch_resolution_requests WHERE owner_id=$1 AND job_id=$2 AND watch_id=$3 AND cycle_id=$4 AND outcome->>'kind'='recorded' ORDER BY recorded_at DESC,request_id",
      [key.ownerId,key.jobId,value.watchId,value.cycleId]);
    for(const row of rows){
      const request=watchResolutionRequest.parse(codingJson.read(row.request));
      const publication=request.publication;
      let operation:JobOperation|null=null;
      if(publication.kind==="reply")operation=await completed(db,this.operations,key,publication.replyOperationId,value.watchId,true);
      else{
        const {rows:pushes}=await db.query(`SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND kind='push_commit'
          AND prepared_json::jsonb#>>'{source,commit,producer,operationId}'=$3 ORDER BY created_at DESC`,[key.ownerId,key.jobId,publication.commitId]);
        for(const push of pushes){const candidate=await completed(db,this.operations,key,z.uuid().parse(push.operation_id),value.watchId,true);
          if(candidate){operation=candidate;break;}}
      }
      if(!operation)continue;
      if(publication.kind==="commit"){
        if(operation.prepared?.kind!=="push_commit" || operation.prepared.version!==3)continue;
        if(operation.prepared.bindingRevision!==watch.registration.bindingRevision || operation.prepared.authorizationDigest!==watch.registration.authorizationDigest)continue;
        const source=operation.prepared.source;
        const {rows:[retained]}=await db.query("SELECT source,source_digest FROM birbcrew_ts.job_watch_resolution_sources WHERE operation_id=$1",[operation.operationId]);
        if(!retained)continue;
        const paths=watchResolutionSource.parse(codingJson.read(retained.source));
        if(canonicalDigest(paths)!==retained.source_digest || paths.baseManifestDigest!==source.baseline.tree.sourceTree.manifestDigest ||
          paths.targetManifestDigest!==source.commit.facts.sourceTree.manifestDigest)throw conflict();
        const changed=new Set(paths.changedPaths);
        const statuses=source.commit.qualification.reports.map(report=>qualificationStatus(report.report));
        if(!statuses.includes("passed") || statuses.some(status=>!["passed","not_run"].includes(status)))continue;
        for(const finding of publication.findings)if(finding.paths.every(path=>changed.has(path)))await this.address(db,value,row.request_id,operation,publication,finding);
      }else if(operation.prepared?.kind==="reply_to_pr"){
        if(operation.prepared.bindingRevision!==watch.registration.bindingRevision || operation.prepared.authorizationDigest!==watch.registration.authorizationDigest ||
          canonicalDigest(operation.prepared.registration)!==canonicalDigest(watch.registration.publication))continue;
        for(const finding of publication.findings)await this.address(db,value,row.request_id,operation,publication,finding);
      }
    }
  }
  private async address(db:PoolClient,key:z.infer<typeof jobWatchKey>&{cycleId:string},requestId:unknown,operation:JobOperation,publication:WatchResolutionPublication,finding:{keyDigest:string;explanation:string}){
    const evidence={version:1,kind:publication.kind,requestId:z.uuid().parse(requestId),publicationOperationId:operation.operationId,
      completionDigest:canonicalDigest(operation.state),claim:publication,explanation:finding.explanation};
    await db.query(`UPDATE birbcrew_ts.job_watch_findings f SET resolution='addressed',evidence=$4 WHERE f.watch_id=$1 AND f.key_digest=$2
      AND f.active_cycle_id=$3 AND f.resolution='pending' AND f.classification='feedback' AND EXISTS(
        SELECT 1 FROM birbcrew_ts.job_operations publication JOIN birbcrew_ts.job_watch_cycles published ON published.cycle_id=publication.watch_cycle_id
          JOIN birbcrew_ts.job_watch_cycles current ON current.cycle_id=$3 WHERE publication.operation_id=$5 AND published.watch_id=f.watch_id
          AND (publication.created_at>=f.first_seen_at OR EXISTS(
            SELECT 1 FROM birbcrew_ts.job_watch_cycle_findings admitted
              JOIN birbcrew_ts.job_watch_findings original USING(watch_id,key_digest)
            WHERE admitted.watch_id=f.watch_id AND admitted.cycle_id=published.cycle_id
              AND original.feed=f.feed AND original.external_id=f.external_id AND original.content_digest=f.content_digest
              AND original.classification='feedback' AND original.first_seen_at<=publication.created_at))
          AND publication.delivered_at<=published.deadline
          AND (publication.watch_cycle_id=$3 OR $6='reply' OR publication.prepared_json::jsonb#>>'{source,commit,facts,commit,hex}'=current.head_sha))`,
      [key.watchId,finding.keyDigest,key.cycleId,codingJson.stringify(evidence),operation.operationId,publication.kind]);
  }
}
