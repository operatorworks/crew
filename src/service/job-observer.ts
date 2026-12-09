import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { ServerResponse } from "node:http";
import { EventType as E, PROTOCOL_VERSION, type Event } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { EventEncoder } from "@ag-ui/encoder";
import { z } from "zod";
import { jobIdSchema, sequenceSchema, type JobSnapshot } from "@birbcrew/client/contract";
import { DeviceAuth, NativeApiError, watchDeviceAuthorization } from "./device-auth.ts";
import { JobStore } from "./job-store.ts";
import { JobObservation } from "./job-observation.ts";

const encoder=new EventEncoder(),jobs=new JobStore(),observation=new JobObservation();
const empty=(value:unknown)=>value==null || (typeof value==="object" && !Array.isArray(value) && Object.keys(value).length===0);
export function jobObserverInput(input:unknown,jobId:string) {
  const run=RunAgentInputSchema.parse(input);
  if(run.threadId!==jobId || run.tools.length || run.messages.length || run.context.length || run.resume?.length || !empty(run.state) || !empty(run.forwardedProps))throw new NativeApiError(400,"observation_only");
  return run;
}
export async function observeJob(input:{auth:DeviceAuth;authorization:string|undefined;jobId:string;runId:string;after:string|null;response:ServerResponse;signal:AbortSignal}) {
  const jobId=jobIdSchema.parse(input.jobId),{response}=input;
  const read=async(cursor?:number)=>input.auth.withinSnapshot(input.authorization,async(db,actor)=>{
    const key={ownerId:actor.ownerId,jobId},job=await jobs.get(db,actor.ownerId,jobId);
    if(cursor!==undefined && job.latestEventSequence===cursor)return null;
    return observation.snapshot(db,key);
  });
  const after=input.after===null ? null : sequenceSchema.parse(Number(z.string().regex(/^(0|[1-9][0-9]*)$/).parse(input.after)));
  const snapshot=await read();if(!snapshot)throw new NativeApiError(503,"observation_unavailable");
  if(after!==null && after!==snapshot.cursor)throw new NativeApiError(410,"CURSOR_EXPIRED");
  if(response.destroyed)return;
  let cursor=snapshot.cursor;
  const closed=new AbortController(),signal=AbortSignal.any([input.signal,closed.signal]);
  const close=()=>{closed.abort();response.destroy();};
  response.once("close",close);input.signal.addEventListener("abort",close,{once:true});
  const stopAuthorization=watchDeviceAuthorization(input.auth,input.authorization,close);
  response.writeHead(200,{"Content-Type":encoder.getContentType(),"Cache-Control":"no-store","X-Accel-Buffering":"no"});
  async function send(event:Event,id?:number) {
    signal.throwIfAborted();
    if(response.write((id===undefined ? "" : `id: ${id}\n`)+encoder.encode(event)))return;
    if(!response.writableNeedDrain)return;
    const deadline=setTimeout(close,10_000);
    try {await once(response,"drain",{signal});} finally {clearTimeout(deadline);}
  }
  async function publish(value:JobSnapshot) {
    await send({type:E.MESSAGES_SNAPSHOT,messages:value.messages.map(message=>({id:message.messageId,
      role:message.role==="owner" ? "user" : message.role==="model" ? "assistant" : "system",content:message.text}))});
    await send({type:E.STATE_SNAPSHOT,snapshot:value},value.cursor);cursor=value.cursor;
    if(value.job.execution.kind==="stopped" || value.job.work==="closed_unmerged") {
      await send({type:E.RUN_FINISHED,threadId:jobId,runId:input.runId,outcome:{type:"cancelled"}});return true;
    }
    if(value.job.work==="merged") {await send({type:E.RUN_FINISHED,threadId:jobId,runId:input.runId});return true;}
    return false;
  }
  try {
    await send({type:E.RUN_STARTED,threadId:jobId,runId:input.runId,protocolVersion:PROTOCOL_VERSION});
    if(await publish(snapshot))return;
    let keepalive=Date.now();
    while(!signal.aborted) {
      const next=await read(cursor);
      if(next) {
        if(next.cursor-cursor>256) {await send({type:E.RUN_ERROR,code:"CURSOR_EXPIRED",message:"Reconnect for the current job snapshot"});return;}
        if(next.cursor<=cursor)throw new NativeApiError(503,"observation_unavailable");
        if(await publish(next))return;
        keepalive=Date.now();
      } else if(Date.now()-keepalive>=15_000) {
        signal.throwIfAborted();
        if(!response.write(": keepalive\n\n")) {await once(response,"drain",{signal:AbortSignal.any([signal,AbortSignal.timeout(10_000)])});}
        keepalive=Date.now();
      }
      await delay(500,undefined,{signal});
    }
  } catch {
    if(!signal.aborted && !response.destroyed) {
      // Never put a database, credential or transport diagnostic on the wire.
      response.end(encoder.encode({type:E.RUN_ERROR,code:"OBSERVATION_FAILED",message:"Reconnect for the current job snapshot"}));
    }
  } finally {
    stopAuthorization();input.signal.removeEventListener("abort",close);response.removeListener("close",close);closed.abort();response.end();
  }
}
