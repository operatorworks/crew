import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { jobObserverInput, observeJob } from "./job-observer.ts";
import {currentPolicyDigests} from "./provider-bindings.ts";
import { NativeAgents, phoneProfilesSql } from "./native-agents.ts";
import { routeJob, nativeQuery } from "./job-api.ts";
import { z } from "zod";
import type { MemberClient } from "./client.ts";
import { IntegrationApi } from "./integration-api.ts";
import { ConversationContentOutput } from "./content-output.ts";
import { isTextEngine, MemberStoreError, TextAdmissionError } from "./domain.ts";
import { effectiveRequestTextBytes } from "./text-profile-validation.ts";
import { modelRoutes } from "@birbcrew/client/contract";
import { DeviceAuth, NativeApiError } from "./device-auth.ts";
import { hasProtoKey } from "./canonical-json.ts";
import { readModelCatalog } from "./model-catalog.ts";
import { JobNotifications } from "./job-notifications.ts";
import { Pool } from "pg";
import { MemberStore } from "./store.ts";

import {uploadImage,imageRoute,content} from "./member-images.ts";

import {providerSettings} from "./provider-settings.ts";

const empty = z.strictObject({});
async function readBody(request: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size=0;
  const deadline = setTimeout(() => request.destroy(),5000);
  try {
    for await (const chunk of request.iterator({destroyOnReturn:false})) {
      size+=chunk.length;
      if (size>maxBytes) { request.resume(); throw new NativeApiError(413,"request_too_large"); }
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
export function createDeviceGateway(store: MemberStore, hosted?: MemberClient) {
  const auth = new DeviceAuth(store),agents=new NativeAgents(store),shutdown=new AbortController(),observers=new Set<Promise<void>>();

  // Hold the device authorization lock through hosted admission. Those calls use
  // the member store themselves, so their device locks need a separate pool.
  const hostedPool = hosted && new Pool({...store.pool.options, password:store.pool.options.password,max:2,connectionTimeoutMillis:2000});
  hostedPool?.on("error", () => console.error("Hosted authorization database connection failed"));
  const hostedAuth = hostedPool && new DeviceAuth(new MemberStore(hostedPool));
  const integration = hosted && new IntegrationApi(store, hosted);
  const output = new ConversationContentOutput(store.pool);
  async function route(request: IncomingMessage, response: ServerResponse) {
    // Only an exact canonical path is unauthenticated; URL normalization cannot create another pairing route.
    if (request.method === "POST" && request.url === "/v1/devices/pair") {
      return json(response,201,await auth.redeem(await readBody(request),request.socket.remoteAddress ?? "unknown"));
    }
    await auth.within(request.headers.authorization,async () => undefined);
    const raw=request.url ?? "/",rawPath=raw.split("?",1)[0];
    if(!raw.startsWith("/") || raw.startsWith("//") || rawPath.includes("%") || rawPath.includes("..") || raw.includes("#"))throw new NativeApiError(404,"not_found");
    const url=new URL(raw,"http://device-gateway.invalid"),path=url.pathname;
    if (path === "/v1/provider-settings" || path.startsWith("/v1/provider-settings/")) {
      if (raw !== path) throw new NativeApiError(404,"not_found");
      if (!(request.method === "PUT" || request.method === "POST") && (request.headers["transfer-encoding"] || Number(request.headers["content-length"] ?? 0) !== 0))
        throw new NativeApiError(400,"invalid_input");
      const input = request.method === "PUT" || request.method === "POST" ? await readBody(request,98304) : undefined;
      const result = await auth.within(request.headers.authorization,(db,actor) =>
        providerSettings(db,actor.ownerId,request,path,input));
      return json(response,result.status,result.body);
    }
    if((path.startsWith("/v1/image-") || path.includes("/images")) && raw!==path)throw new NativeApiError(404,"not_found");
    if(path==="/v1/image-inputs" && request.method==="POST")return json(response,201,await uploadImage(request,auth));
    const imageContent=/^\/v1\/members\/([0-9a-f-]{36})\/images\/([0-9a-f-]{36})\/content$/.exec(path);
    if(imageContent && request.method==="GET"){
      const png=await auth.withinSnapshot(request.headers.authorization,(db,actor)=>content(db,actor.ownerId,imageContent[1],imageContent[2]));
      response.setTimeout(10000,()=>response.destroy());
      response.writeHead(200,{"Content-Type":"image/png","Content-Length":png.length,"Cache-Control":"private, no-store"});
      response.end(png);return;
    }
    const input = request.method === "POST" || request.method === "PUT" ? await readBody(request) : undefined;
    const turn = /^\/v1\/members\/([0-9a-f-]{36})\/conversations\/([0-9a-f-]{36})\/requests\/([0-9a-f-]{36})$/.exec(path);
    if (turn && (request.method === "GET" || request.method === "PUT")) {
      nativeQuery(url, []);
      if (!hosted || !integration || !hostedAuth) throw new NativeApiError(503,"hosted_worker_unavailable");
      const [memberId,conversationId,requestId] = turn.slice(1).map(id=>z.uuid().parse(id)) as [string,string,string];
      const sending = request.method === "PUT";
      const text = sending ? modelRoutes.sendHostedTurn.body.parse(input).text : undefined;
      return hostedAuth.within(request.headers.authorization, async (db,actor) => {
        const {rows:[member]} = await db.query(`SELECT m.engine,p.request_text_bytes FROM birbcrew_ts.members m
          ${sending ? "JOIN" : "LEFT JOIN"} (${phoneProfilesSql(3)}) p ON p.engine=m.engine AND p.name=m.profile
          WHERE m.owner_id=$1 AND m.member_id=$2`,[actor.ownerId,memberId,await currentPolicyDigests()]);
        if (!member) throw new NativeApiError(404,"not_found");
        if (text !== undefined && Buffer.byteLength(text) > effectiveRequestTextBytes(member)) throw new NativeApiError(400,"invalid_input");
        const key = {ownerId:actor.ownerId,conversationId,requestId};
        if (sending) await hosted.open({ownerId:actor.ownerId,memberId,conversationId},Date.now()+10000);
        else if ((await store.getConversation({ownerId:actor.ownerId,conversationId})).memberId !== memberId) throw new NativeApiError(404,"not_found");
        const receipt = sending ? await integration.submit({...key,text},Date.now()+20000) : await integration.status(key);
        const send = () => {
          json(response,sending ? 202 : 200,{conversationId,requestId,status:receipt.status,...(receipt.result ? {reply:receipt.result.text} : {})});
          return {backpressure:false};
        };
        if (!isTextEngine(member.engine)) { send(); return; }
        const result = await output.enqueue(key,send,shutdown.signal);
        if (result.kind === "erasing" && !sending) throw new MemberStoreError("content_erasure_pending");
        if (result.kind === "erased" && !sending) {
          const erased = await integration.status(key);
          return json(response,200,{conversationId,requestId,status:erased.status});
        }
        if (result.kind !== "retained") throw new NativeApiError(410,"conversation_erased");
      });
    }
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
      if (path === "/v1/models" && request.method === "GET") {
        return {status:200,body:await readModelCatalog(db)};
      }
      if (path === "/v1/hosted-profiles" && request.method === "GET") {
        const { rows: registeredProfiles } = await db.query(`SELECT p.engine,p.name AS profile,b.provider,b.model
          FROM (${phoneProfilesSql(2)}) p LEFT JOIN birbcrew_ts.provider_models b ON b.owner_id=$1 AND b.profile=p.name
          ORDER BY p.engine,p.name`,[actor.ownerId,await currentPolicyDigests()]);
        return {status:200,body:{registeredProfiles:registeredProfiles.map(({engine,profile,provider,model}) =>
          ({engine,profile,...(provider && {provider,model})}))}};
      }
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
      if (error instanceof TextAdmissionError && error.failureType === "prompt_rejected") return json(response,400,{error:"invalid_input"});
      if (error instanceof MemberStoreError) return json(response,error.httpStatus,{error:error.code});
      if (error instanceof z.ZodError) return json(response,400,{error:"invalid_input"});
      return json(response,503,{error:"retry_same_request"});
    });
  });
  server.requestTimeout=10_000;
  server.headersTimeout=10_000;
  let stopping: Promise<void> | undefined;
  function stopped() {
    shutdown.abort();
    return stopping ??= Promise.allSettled(observers).then(async () => {
      await output.stop();
      await hostedPool?.end();
    });
  }
  server.once("close",()=>{ void stopped().catch(()=>{}); });
  return Object.assign(server,{stopped,observerStats:()=>({hubs:0,observers:observers.size,fallbacks:0})});
}
