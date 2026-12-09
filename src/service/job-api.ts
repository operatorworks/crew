import type { PoolClient } from "pg";
import { z } from "zod";
import { NativeApiError, type DeviceActor } from "./device-auth.ts";
import { JobStore } from "./job-store.ts";
import { JobObservation } from "./job-observation.ts";

const jobs=new JobStore(),observation=new JobObservation();
export function nativeQuery(url:URL,names:readonly string[]) {
  const keys=[...url.searchParams.keys()];
  if(new Set(keys).size!==keys.length || keys.some(key=>!names.includes(key)))throw new NativeApiError(400,"invalid_input");
  const values:Record<string,string|number>={};
  for(const [key,value] of url.searchParams)values[key]=key==="limit" || (key==="after" && url.pathname.endsWith("/history"))
    ? Number(z.string().regex(/^(0|[1-9][0-9]*)$/).parse(value)) : value;
  return values;
}
export async function routeJob(db:PoolClient,actor:DeviceActor,request:{method:string|undefined;url:URL;input:unknown}) {
  const {method,url,input}=request,path=url.pathname;
  if(path==="/v1/jobs" && method==="GET")return {status:200,body:await jobs.list(db,actor.ownerId,nativeQuery(url,["limit","after"]))};
  const create=/^\/v1\/members\/([0-9A-Fa-f-]{36})\/jobs$/.exec(path);
  if(create && method==="POST") {nativeQuery(url,[]);return {status:202,body:await jobs.create(db,actor,create[1],input)};}
  const route=/^\/v1\/jobs\/([0-9A-Fa-f-]{36})(?:\/(commands|history|artifacts)(?:\/([0-9A-Fa-f-]{36}))?)?$/.exec(path);
  if(!route)return null;
  const jobId=z.uuid().overwrite(value=>value.toLowerCase()).parse(route[1]),key={ownerId:actor.ownerId,jobId},resource=route[2],id=route[3];
  if(resource==="history" && !id && method==="GET")return {status:200,body:await jobs.history(db,actor.ownerId,jobId,nativeQuery(url,["limit","after"]))};
  nativeQuery(url,[]);
  if(!resource && method==="GET")return {status:200,body:await observation.snapshot(db,key)};
  if(resource==="commands" && !id && method==="POST")return {status:202,body:await jobs.admit(db,actor,jobId,input)};
  if(resource==="commands" && id && method==="GET")return {status:200,body:await jobs.receipt(db,actor.ownerId,jobId,id)};
  if(resource==="artifacts" && id && method==="GET")return {status:200,body:await observation.artifact(db,{...key,artifactId:id})};
  throw new NativeApiError(404,"not_found");
}
