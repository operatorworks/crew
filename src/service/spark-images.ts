import {createHash,randomBytes} from "node:crypto";
import type {IncomingMessage} from "node:http";
import type {PoolClient} from "pg";
import sharp from "sharp";
import {z} from "zod";
import {imageRequest} from "@birbcrew/client/contract";
import {sparkModels} from "@operatorworks/switchboard/spark/registry";
import {DeviceAuth,NativeApiError} from "./device-auth.ts";
import {canonicalDigest} from "./canonical-json.ts";

const maxBytes=8*1024*1024;
const fields='id,model,state AS status,seed::float8,size,steps,digest,octet_length(content) AS bytes';
export const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const capacity=()=>new NativeApiError(429,"capacity");
const missing=()=>new NativeApiError(404,"not_found");
const uuid=z.uuid().refine(s=>s===s.toLowerCase());

export async function admission(db:PoolClient,owner:string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('spark-admission',0))");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["spark-owner:"+owner]);
}

export async function sanitize(bytes:Buffer,media:string,size?:number) {
  const format=media==="image/png"?"png":"jpeg";
  try {
    const decoder=sharp(bytes,{limitInputPixels:4*1024*1024,failOn:"warning"});
    const meta=await decoder.metadata();
    if(meta.format!==format || (meta.pages??1)!==1 || !meta.width || !meta.height ||
      (size && (meta.width!==size || meta.height!==size)))throw Error();
    const png=await decoder.rotate().toColourspace("srgb").png().toBuffer();
    if(png.length>maxBytes)throw Error();
    return png;
  } catch {throw new NativeApiError(400,"invalid_image");}
}

export async function uploadImage(req:IncomingMessage,auth:DeviceAuth) {
  const media=req.headers["content-type"],key=uuid.parse(req.headers["idempotency-key"]);
  if(media!=="image/png" && media!=="image/jpeg")throw new NativeApiError(415,"unsupported_media");
  if(Number(req.headers["content-length"])>maxBytes)throw new NativeApiError(413,"request_too_large");
  const authorization=req.headers.authorization;
  const reservation=await auth.within(authorization,async(db,actor)=>{
    const owner=actor.ownerId;
    await admission(db,owner);
    const prior=(await db.query("SELECT id,media,digest,original_hash,expires_at,content IS NOT NULL AS retained FROM birbcrew_ts.spark_inputs WHERE owner_id=$1 AND upload_key=$2",[owner,key])).rows[0];
    if(prior) {
      if(prior.media!==media)throw new NativeApiError(409,"key_conflict");
      if(!prior.original_hash)throw capacity();
      if(!prior.retained || prior.expires_at<=new Date())throw new NativeApiError(410,"expired");
      return {owner,id:prior.id as string,existing:true};
    }
    const counts=(await db.query(`SELECT count(*)::int receipts,count(*) FILTER(WHERE owner_id=$1)::int owned_receipts,
      count(*) FILTER(WHERE reserved>0)::int objects,count(*) FILTER(WHERE reserved>0 AND owner_id=$1)::int owned,
      count(*) FILTER(WHERE original_hash IS NULL)::int pending,
      count(*) FILTER(WHERE original_hash IS NULL AND owner_id=$1)::int owner_pending,
      coalesce(sum(reserved),0)::float8 bytes,coalesce(sum(reserved) FILTER(WHERE owner_id=$1),0)::float8 owner_bytes
      FROM birbcrew_ts.spark_inputs`,[owner])).rows[0];
    if(counts.receipts>=1024 || counts.owned_receipts>=128 || counts.objects>=256 || counts.owned>=32 ||
      counts.bytes+maxBytes>1024**3 || counts.owner_bytes+maxBytes>128*1024**2 || counts.pending>=2 || counts.owner_pending>0)throw capacity();
    const {rows:[row]}=await db.query("INSERT INTO birbcrew_ts.spark_inputs(owner_id,upload_key,media) VALUES($1,$2,$3) RETURNING id",[owner,key,media]);
    return {id:row.id as string,owner,existing:false};
  });
  try {
    const chunks:Buffer[]=[],hasher=createHash("sha256");let bytes=0;
    const timer=setTimeout(()=>req.destroy(),10000);
    try {
      for await(const chunk of req.iterator({destroyOnReturn:false})) {
        bytes+=chunk.length;
        if(bytes>maxBytes)throw new NativeApiError(413,"request_too_large");
        hasher.update(chunk);
        if(!reservation.existing)chunks.push(chunk);
      }
    } finally {clearTimeout(timer);}
    const original=Buffer.concat(chunks),originalHash=hasher.digest("hex");
    const png=reservation.existing?undefined:await sanitize(original,media);
    return await auth.within(authorization,async(db,actor)=>{
      const ids=[actor.ownerId,reservation.id];
      if(png)await db.query(`UPDATE birbcrew_ts.spark_inputs SET original_hash=$3,digest=$4,content=$5,reserved=$6,
        expires_at=now()+interval '1 hour' WHERE owner_id=$1 AND id=$2 AND original_hash IS NULL AND expires_at>now()`,
        [...ids,originalHash,hash(png),png,png.length]);
      const {rows:[r]}=await db.query("SELECT id,digest,original_hash,expires_at FROM birbcrew_ts.spark_inputs WHERE owner_id=$1 AND id=$2 AND expires_at>now() AND content IS NOT NULL",ids);
      if(!r)throw new NativeApiError(410,"expired");
      if(r.original_hash!==originalHash)throw new NativeApiError(409,"key_conflict");
      return {id:r.id,digest:r.digest,expiresAt:r.expires_at.toISOString()};
    });
  } catch(error) {
    if(!reservation.existing)await auth.store.transaction(db=>db.query("DELETE FROM birbcrew_ts.spark_inputs WHERE owner_id=$1 AND id=$2 AND original_hash IS NULL",[reservation.owner,reservation.id]));
    throw error;
  }
}

export async function imageRoute(db:PoolClient,owner:string,method:string|undefined,path:string,input:unknown) {
  if(method==="GET" && path==="/v1/image-models"){
    const {rows}=await db.query("SELECT model,sizes FROM birbcrew_ts.spark_profiles WHERE valid_until>now()");
    return {status:200,body:{models:sparkModels.filter(m=>m.id!=="qwen4-code").map(m=>{
      const profile=rows.find(r=>r.model===m.id);
      return {model:m.id,label:m.label,operations:m.operations,maxInputs:m.maxInputs,sizes:profile?.sizes??[],ready:!!profile};
    })}};
  }
  if(path==="/v1/image-generations" && method==="GET")return {status:200,body:{generations:(await db.query(`SELECT ${fields} FROM birbcrew_ts.spark_operations WHERE owner_id=$1 AND model<>'qwen4-code' ORDER BY created_at DESC LIMIT 32`,[owner])).rows}};
  if(path==="/v1/image-generations" && method==="POST") {
    const v=imageRequest.parse(input),digest=canonicalDigest(v);
    await admission(db,owner);
    const prior=(await db.query(`SELECT ${fields},request_hash FROM birbcrew_ts.spark_operations WHERE owner_id=$1 AND id=$2`,[owner,v.id])).rows[0];
    if(prior) {
      if(prior.request_hash!==digest)throw new NativeApiError(409,"key_conflict");
      const {request_hash:_,...body}=prior;
      return {status:202,body};
    }
    const inputs=v.inputIds??[],model=sparkModels.find(m=>m.id===v.model)!;
    if(inputs.length>model.maxInputs || (inputs.length>0)!==(v.operation==="edit") ||
      (v.model==="z-image-turbo" && (v.steps??8)>8))throw new NativeApiError(400,"invalid_input");
    const indices=v.model==="qwen-image-21"?[...v.prompt.matchAll(/Image\s+(\d+)/gi)].map(m=>Number(m[1])):[];
    if(indices.some(i=>i<1 || i>inputs.length))throw new NativeApiError(400,"invalid_image_index");
    const profile=(await db.query("SELECT * FROM birbcrew_ts.spark_profiles WHERE model=$1 AND valid_until>now()",[v.model])).rows[0];
    if(!profile)throw new NativeApiError(503,"model_unavailable");
    const size=v.size??512,steps=v.steps??profile.default_steps;
    if(!profile.sizes.includes(size) || steps>profile.max_steps)throw new NativeApiError(400,"invalid_settings");
    const q=(await db.query(`SELECT count(*)::int receipts,count(*) FILTER(WHERE owner_id=$1)::int owned_receipts,
      count(*) FILTER(WHERE state IN ('queued','running'))::int waiting,
      count(*) FILTER(WHERE owner_id=$1 AND state IN ('queued','running'))::int owner_pending,
      count(*) FILTER(WHERE reserved>0)::int objects,count(*) FILTER(WHERE owner_id=$1 AND reserved>0)::int owned,
      coalesce(sum(reserved),0)::float8 bytes,coalesce(sum(reserved) FILTER(WHERE owner_id=$1),0)::float8 owner_bytes
      FROM birbcrew_ts.spark_operations`,[owner])).rows[0];
    if(q.receipts>=512 || q.owned_receipts>=64 || q.waiting>=4 || q.owner_pending || q.objects>=128 || q.owned>=16 ||
      q.bytes+maxBytes>1024**3 || q.owner_bytes+maxBytes>128*1024**2)throw capacity();
    const {rows:[body]}=await db.query(`INSERT INTO birbcrew_ts.spark_operations(owner_id,id,request_hash,model,request,state,seed,size,steps)
      VALUES($1,$2,$3,$4,$5,'queued',$6,$7,$8) RETURNING ${fields}`,[owner,v.id,digest,v.model,v,v.seed??randomBytes(4).readUInt32BE(),size,steps]);
    let total=0;
    for(const [i,id] of inputs.entries()){
      const r=(await db.query("SELECT reserved FROM birbcrew_ts.spark_inputs WHERE owner_id=$1 AND id=$2 AND content IS NOT NULL AND expires_at>now() FOR UPDATE",[owner,id])).rows[0];
      if(!r)throw missing();
      total+=r.reserved;
      if(total>32*1024**2)throw new NativeApiError(413,"inputs_too_large");
      await db.query("INSERT INTO birbcrew_ts.spark_pins VALUES($1,$2,$3,$4)",[owner,v.id,i,id]);
      await db.query("UPDATE birbcrew_ts.spark_inputs SET expires_at=greatest(expires_at,now()+interval '24 hours') WHERE owner_id=$1 AND id=$2",[owner,id]);
    }
    return {status:202,body};
  }
  const match=/^\/v1\/image-generations\/([0-9a-f-]{36})$/.exec(path);
  if(method==="GET" && match){
    const {rows:[body]}=await db.query(`SELECT ${fields} FROM birbcrew_ts.spark_operations WHERE owner_id=$1 AND model<>'qwen4-code' AND id=$2`,[owner,uuid.parse(match[1])]);
    if(!body)throw missing();
    return {status:200,body};
  }
}

export async function content(db:PoolClient,owner:string,id:string):Promise<Buffer>{
  const {rows:[r]}=await db.query("SELECT state,content,expires_at FROM birbcrew_ts.spark_operations WHERE owner_id=$1 AND model<>'qwen4-code' AND id=$2",[owner,uuid.parse(id)]);
  if(!r)throw missing();
  if(r.state==="expired" || r.expires_at<=new Date())throw new NativeApiError(410,"expired");
  if(!r.content)throw new NativeApiError(409,"not_ready");
  return r.content;
}
