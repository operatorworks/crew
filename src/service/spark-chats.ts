import {z} from "zod";
import {createChat,createTurn} from "@birbcrew/client/contract";
import type {PoolClient} from "pg";
import {canonicalDigest} from "./canonical-json.ts";
import {NativeApiError} from "./device-auth.ts";
import {admission} from "./spark-images.ts";

const chatCols='id,profile,version,expires_at AS "expiresAt"';
const selectTurns=`SELECT t.id,t.version,t.user_text AS "user",t.assistant_text AS assistant,
  CASE WHEN t.cancelled AND o.state='failed' THEN 'cancelled' ELSE o.state END AS status
  FROM birbcrew_ts.spark_turns t JOIN birbcrew_ts.spark_operations o ON (t.owner_id,t.id)=(o.owner_id,o.id)
  WHERE t.owner_id=$1 AND t.chat_id=$2`;
const missing=()=>new NativeApiError(404,"not_found");
async function ready(db:PoolClient){
  const r=await db.query("SELECT 1 FROM birbcrew_ts.model_readiness WHERE provider='spark-local' AND profile_id='spark-qwen4-code' AND descriptor->>'readiness'='ready' AND checked_at>now()-interval '15 minutes'");
  if(!r.rowCount)throw new NativeApiError(503,"model_unavailable");
}
export async function codeRoute(db:PoolClient,owner:string,method:string|undefined,path:string,input:unknown){
  const base="/v1/code-conversations";
  if(path===base && method==="GET"){
    const {rows}=await db.query(`SELECT ${chatCols} FROM birbcrew_ts.spark_chats WHERE owner_id=$1 AND expires_at>now() ORDER BY expires_at DESC LIMIT 16`,[owner]);
    return {status:200,body:{conversations:rows}};
  }
  if(path===base && method==="POST"){
    const v=createChat.parse(input);await admission(db,owner);
    const prior=(await db.query(`SELECT ${chatCols} FROM birbcrew_ts.spark_chats WHERE owner_id=$1 AND id=$2`,[owner,v.id])).rows[0];
    if(prior)return {status:201,body:prior};
    await ready(db);
    const counts=(await db.query("SELECT count(*)::int AS n,count(*) FILTER(WHERE owner_id=$1)::int owned FROM birbcrew_ts.spark_chats",[owner])).rows[0];
    if(counts.n>=256 || counts.owned>=16)throw new NativeApiError(429,"capacity");
    const r=await db.query(`INSERT INTO birbcrew_ts.spark_chats(owner_id,id,profile) VALUES($1,$2,$3) RETURNING ${chatCols}`,[owner,v.id,v.profile]);
    return {status:201,body:r.rows[0]};
  }
  const m=/^\/v1\/code-conversations\/([a-f0-9-]{36})(?:\/(turns)(?:\/([a-f0-9-]{36})(\/cancel)?)?)?$/.exec(path);
  if(!m)return;
  const id=z.uuid().parse(m[1]);
  if(method==="POST")await admission(db,owner);
  const chat=(await db.query(`SELECT ${chatCols} FROM birbcrew_ts.spark_chats WHERE owner_id=$1 AND id=$2 AND expires_at>now() ${method==="POST"?"FOR UPDATE":""}`,[owner,id])).rows[0];
  if(!chat)throw missing();
  if(method==="GET" && !m[2])return {status:200,body:{conversation:chat,turns:(await db.query(selectTurns+" ORDER BY t.version",[owner,id])).rows}};
  if(m[3]){
    const args=[owner,id,z.uuid().parse(m[3])];
    if(method==="POST" && m[4]){
      z.strictObject({}).parse(input);
      await db.query(`UPDATE birbcrew_ts.spark_turns SET cancelled=true WHERE owner_id=$1 AND chat_id=$2 AND id=$3
        AND EXISTS(SELECT 1 FROM birbcrew_ts.spark_operations WHERE owner_id=$1 AND id=$3 AND state IN ('queued','running') FOR UPDATE)`,args);
      await db.query("UPDATE birbcrew_ts.spark_operations SET state='failed',reserved=0 WHERE owner_id=$1 AND id=$3 AND state='queued' AND EXISTS(SELECT 1 FROM birbcrew_ts.spark_turns WHERE owner_id=$1 AND chat_id=$2 AND id=$3 AND cancelled)",args);
    }else if(method!=="GET" || m[4])throw missing();
    const body=(await db.query(selectTurns+" AND t.id=$3",args)).rows[0];
    if(!body)throw missing();
    return {status:200,body};
  }
  if(method!=="POST" || !m[2])throw missing();
  const v=createTurn.parse(input),args=[owner,id,v.id],digest=canonicalDigest({chatId:id,...v});
  if(Buffer.byteLength(v.text)>8192)throw new NativeApiError(400,"text_too_large");
  const prior=(await db.query(selectTurns+" AND t.id=$3",args)).rows[0];
  if(prior){
    if(prior.user!==v.text || prior.version!==v.version+1)throw new NativeApiError(409,"turn_conflict");
    return {status:202,body:prior};
  }
  if(chat.version!==v.version)throw new NativeApiError(409,"version_conflict");
  await ready(db);
  const {rows:[q]}=await db.query(`SELECT count(*) FILTER(WHERE state IN ('queued','running'))::int AS waiting,
    count(*) FILTER(WHERE state IN ('queued','running') AND owner_id=$1)::int owned FROM birbcrew_ts.spark_operations`,[owner]);
  if(q.waiting>=4 || q.owned)throw new NativeApiError(429,"capacity");
  const turns=(await db.query(selectTurns+" ORDER BY t.version",[owner,id])).rows;
  let retained=Buffer.byteLength(v.text)+8192;
  const messages=[];
  for(const turn of turns){
    retained+=Buffer.byteLength(turn.user)+Buffer.byteLength(turn.assistant??"");
    if(turn.status==="succeeded")messages.push({role:"user",content:turn.user},{role:"assistant",content:turn.assistant});
  }
  if(retained>65536 || turns.length>=16)throw new NativeApiError(409,"context_limit");
  messages.push({role:"user",content:v.text});
  const insert=await db.query(`INSERT INTO birbcrew_ts.spark_operations(owner_id,id,model,request,request_hash,state,seed,size,steps,reserved)
    VALUES($1,$2,'qwen4-code',$3,$4,'queued',0,0,0,0) ON CONFLICT(owner_id,id) DO NOTHING`,[owner,v.id,{messages},digest]);
  if(!insert.rowCount)throw new NativeApiError(409,"turn_conflict");
  await db.query("INSERT INTO birbcrew_ts.spark_turns(owner_id,chat_id,id,version,user_text) VALUES($1,$2,$3,$4,$5)",[...args,v.version+1,v.text]);
  await db.query("UPDATE birbcrew_ts.spark_chats SET version=version+1 WHERE owner_id=$1 AND id=$2",[owner,id]);
  return {status:202,body:(await db.query(selectTurns+" AND t.id=$3",args)).rows[0]};
}
