import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { jobObserverInput, observeJob } from "./job-observer.ts";
import { NativeAgents } from "./native-agents.ts";
import { routeJob, nativeQuery } from "./job-api.ts";
import { z } from "zod";
import { DeviceAuth, NativeApiError } from "./device-auth.ts";
import { hasProtoKey } from "./canonical-json.ts";
import { readModelCatalog } from "./model-catalog.ts";
import { JobNotifications } from "./job-notifications.ts";
import type { MemberStore } from "./store.ts";

import {codeRoute} from "./spark-chats.ts";
import {uploadImage,imageRoute,content} from "./spark-images.ts";

const empty = z.strictObject({});
async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size=0;
  const deadline = setTimeout(() => request.destroy(),5000);
  try {
    for await (const chunk of request.iterator({destroyOnReturn:false})) {
      size+=chunk.length;
      if (size>1_048_576) { request.resume(); throw new NativeApiError(413,"request_too_large"); }
      chunks.push(chunk);
    }
    try {
      const value: unknown = JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks)));
      if (hasProtoKey(value)) throw new Error();
      return value;
    } catch { throw new NativeApiError(400,"invalid_json"); }
  } finally { clearTimeout(deadline); }
}
function json(response: ServerResponse,status: number,value: unknown) {
  response.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});
  response.end(JSON.stringify(value));
}

/** Device-authenticated public surface. Commands admit durable owner intent;
 * the job controller alone acquires execution and dispatches effects. */
export function createDeviceGateway(store: MemberStore) {
  const auth = new DeviceAuth(store),agents=new NativeAgents(store),shutdown=new AbortController(),observers=new Set<Promise<void>>();

  async function route(request: IncomingMessage, response: ServerResponse) {
    // Only an exact canonical path is unauthenticated; URL normalization cannot create another pairing route.
    if (request.method === "POST" && request.url === "/v1/devices/pair") {
      return json(response,201,await auth.redeem(await readBody(request),request.socket.remoteAddress ?? "unknown"));
    }
    await auth.within(request.headers.authorization,async () => undefined);
    const raw=request.url ?? "/",rawPath=raw.split("?",1)[0];
    if(!raw.startsWith("/") || raw.startsWith("//") || rawPath.includes("%") || rawPath.includes("..") || raw.includes("#"))throw new NativeApiError(404,"not_found");
    const url=new URL(raw,"http://device-gateway.invalid"),path=url.pathname;
    if((path.startsWith("/v1/image-") || path.startsWith("/v1/code-conversations")) && raw!==path)throw new NativeApiError(404,"not_found");
    if(path==="/v1/image-inputs" && request.method==="POST")return json(response,201,await uploadImage(request,auth));
    const imageContent=/^\/v1\/image-generations\/([0-9a-f-]{36})\/content$/.exec(path);
    if(imageContent && request.method==="GET"){
      const png=await auth.withinSnapshot(request.headers.authorization,(db,actor)=>content(db,actor.ownerId,imageContent[1]));
      response.setTimeout(10000,()=>response.destroy());
      response.writeHead(200,{"Content-Type":"image/png","Content-Length":png.length,"Cache-Control":"private, no-store"});
      response.end(png);return;
    }
    const input = request.method === "POST" || request.method === "PUT" ? await readBody(request) : undefined;
    const stream=/^\/v1\/jobs\/([0-9A-Fa-f-]{36})\/events$/.exec(path);
    if(stream && request.method==="POST") {
      nativeQuery(url,["after"]);const jobId=z.uuid().overwrite(value=>value.toLowerCase()).parse(stream[1]),run=jobObserverInput(input,jobId);
      const queryCursor=url.searchParams.get("after"),headerCursor=request.headers["last-event-id"];
      if(Array.isArray(headerCursor) || (queryCursor!==null && headerCursor!==undefined && queryCursor!==headerCursor))throw new NativeApiError(400,"conflicting_cursor");
      const work=observeJob({auth,authorization:request.headers.authorization,jobId,runId:run.runId,after:queryCursor??headerCursor??null,response,signal:shutdown.signal});
      observers.add(work);try {await work;} finally {observers.delete(work);}return;
    }
    const authorized=request.method==="GET" ? auth.withinSnapshot.bind(auth) : auth.within.bind(auth);
    const result = await authorized(request.headers.authorization,async (db,actor) => {
      const code=await codeRoute(db,actor.ownerId,request.method,path,input);if(code)return code;
      const image=await imageRoute(db,actor.ownerId,request.method,path,input);if(image)return image;
      const job=await routeJob(db,actor,{method:request.method,url,input});if(job)return job;
      if(path==="/v1/notifications" && request.method==="GET")return {status:200,body:await new JobNotifications().inbox(db,actor,nativeQuery(url,["before","limit"]))};
      if(path==="/v1/members" && request.method==="GET")return {status:200,body:await agents.list(db,actor,nativeQuery(url,["limit","after"]))};
      nativeQuery(url,[]);
      if(path==="/v1/notifications/read" && request.method==="PUT")return {status:200,body:await new JobNotifications().markRead(db,actor,input)};
      if(path==="/v1/members" && request.method==="POST")return {status:201,body:await agents.create(db,actor,input)};
      if (path === "/v1/devices/pairings" && request.method === "POST") {
        empty.parse(input);
        return {status:201,body:await auth.invitation(db,actor.ownerId)};
      }
      if (path === "/v1/devices" && request.method === "GET") return {status:200,body:await auth.list(db,actor.ownerId)};
      if(path==="/v1/devices/current/push" && request.method==="PUT")return {status:200,body:await auth.registerPush(db,actor,input)};
      if(path==="/v1/devices/current/push" && request.method==="DELETE")return {status:200,body:await auth.unregisterPush(db,actor)};
      if (path === "/v1/models" && request.method === "GET") return {status:200,body:await readModelCatalog(db)};
      const revoke = /^\/v1\/devices\/([0-9A-Fa-f-]{36})\/revoke$/.exec(path);
      if (revoke && request.method === "POST") {
        empty.parse(input);
        return {status:200,body:await auth.revoke(db,actor.ownerId,z.uuid().overwrite(value => value.toLowerCase()).parse(revoke[1]))};
      }
      throw new NativeApiError(404,"not_found");
    });
    json(response,result.status,result.body);
  }
  const server = createServer((request,response) => {
    void route(request,response).catch(error => {
      if (response.destroyed) return;
      if(response.headersSent){response.end();return;}
      if (error instanceof NativeApiError && error.status===429) response.setHeader("Retry-After","5");
      if (error instanceof NativeApiError) return json(response,error.status,{error:error.code});
      if (error instanceof z.ZodError) return json(response,400,{error:"invalid_input"});
      return json(response,503,{error:"retry_same_request"});
    });
  });
  server.requestTimeout=10_000;
  server.headersTimeout=10_000;
  server.once("close",()=>shutdown.abort());
  return Object.assign(server,{stopped:async () => {shutdown.abort();await Promise.allSettled(observers);},observerStats:()=>({hubs:0,observers:observers.size,fallbacks:0})});
}
